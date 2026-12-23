// Organize recovery in the browser (docs/SPEC.md §11.8, §10.8 (d)). Owner: P10.
//
// At leader start every batch still in 'applying' was interrupted (the tab closed or crashed mid-batch). An op in
// 'intent' is resolved by identity, never by existence alone: the (size, lastModified) of the file at result_path,
// temp_path and src is compared with pre_json:
//   - the file Sift planned is at result_path and src no longer holds it → 'done' (post_json captured);
//   - src still holds it → 'pending' (the move never happened);
//   - it sits at the two-step temp name (where temp_path says, or under that name in the source or destination
//     folder) → stays 'intent' with error 'at_temp' and temp_path set to where it is (finish moves temp → result,
//     undo moves temp → src, leave moves it back to src);
//   - none of these → 'failed' (E_FILE_CHANGED; listed for the user).
// A new folder that is there is done, one that is not is pending; the other way round for its undo.
// Done ops whose index update did not happen are fixed in the index (idempotent), incl. the dedupe tag/star union.
// Browser eviction (§11.8): `_Sift Trash/journal/*.json` of a root are imported into an empty journal, so the
// batches show in History and can be undone ("Restore from _Sift Trash").
import { ERR, SiftError, toSiftError } from '../../contract.js';
import { statAt, sameIdentity, movedIdentity, readJournalFiles, moveNoOverwrite, maybeDir, entryExists, splitRel, joinRel, journalRel, writeJson, TRASH_DIR } from './fsa-ops.js';
import { applyUnion } from './executor.js';
import { FOLDER_KINDS } from './planner.js';

async function granted(handle, mode) {
  if (!handle) return false;
  if (typeof handle.queryPermission !== 'function') return true;
  try { return (await handle.queryPermission({ mode })) === 'granted'; } catch { return false; }
}

/**
 * Resolve the 'intent' ops of an interrupted batch. Returns {resolved:false} when the root cannot be read now
 * (permission prompt after a reload; the caller retries when the root is reconnected).
 */
export async function resolveBatch(env, batchId) {
  const { journal } = env;
  const b = journal.batchRow(batchId);
  if (!b) throw new SiftError(ERR.NOT_FOUND, 'no such batch', { batchId });
  let handle = null;
  try { handle = b.root_id != null ? await env.roots.handle(b.root_id) : null; } catch { handle = null; }
  if (!(await granted(handle, 'read'))) return { resolved: false };
  const moved = { windows: env.windows, since: Number(b.created_at) * 1000 };
  for (const o of journal.ops(batchId)) {
    if (o.state !== 'intent') continue;
    let st;
    let tmpAt = null;
    if (FOLDER_KINDS.includes(o.kind)) {
      // the name was free (or the folder was there) when the intent was written, so what is there now tells what happened
      let dir;
      try { dir = await maybeDir(handle, o.resultPath); } catch { return { resolved: false }; }
      if (Boolean(dir) === (o.kind === 'newFolder')) journal.setDone(batchId, o.seq, o.resultPath, { folder: true });
      else journal.setOpState(batchId, o.seq, 'pending', null);
      continue;
    }
    try {
      st = {
        src: await statAt(handle, o.src),
        res: o.resultPath ? await statAt(handle, o.resultPath) : null,
      };
      // the op's temp name, where the journal says, else in the source or destination folder (a move between the
      // two folders under that temp name was interrupted: "Leave as is", or a finish from a temp name)
      for (const rel of tempCandidates(o)) {
        if (movedIdentity(await statAt(handle, rel), o.pre, moved)) { tmpAt = rel; break; }
      }
    } catch { return { resolved: false }; }
    const atRes = (sameIdentity(st.res, o.pre) || (!st.src && movedIdentity(st.res, o.pre, moved))) && o.resultPath !== o.src;
    const atSrc = sameIdentity(st.src, o.pre);
    if (atRes && !atSrc) journal.setDone(batchId, o.seq, o.resultPath, { size: st.res.size, lastModified: st.res.lastModified });
    else if (atSrc) journal.setOpState(batchId, o.seq, 'pending', null);
    else if (tmpAt) {
      if (tmpAt !== o.tempPath) journal.setIntent(batchId, o.seq, o.resultPath, tmpAt);
      journal.setOpState(batchId, o.seq, 'intent', 'at_temp');
    } else journal.setOpState(batchId, o.seq, 'failed', ERR.FILE_CHANGED);
  }
  await fixIndex(env, b);
  const c = journal.recount(batchId);
  return { resolved: true, done: c.done, total: c.total };
}

/** Done ops of an interrupted batch: make the index rows match what is on disk (crash between done and index). */
export async function fixIndex(env, b) {
  const root = (() => { try { return env.roots.row(b.root_id); } catch { return null; } })();
  if (!root) return;
  const ops = env.journal.ops(b.id).filter((o) => o.state === 'done' && o.fileId != null && o.resultPath);
  if (!ops.length) return;
  await env.writer.submit((d) => {
    for (const o of ops) {
      const row = d.get('SELECT id, root_id, rel_path, status FROM files WHERE id = ?', [o.fileId]);
      if (!row) continue;
      const status = o.kind === 'trash' ? 'trashed' : 'ok';
      if (row.root_id === b.root_id && row.rel_path === o.resultPath && row.status === status) continue;
      const stale = d.all('SELECT id FROM files WHERE root_id = ? AND rel_path = ? AND id <> ?', [b.root_id, o.resultPath, o.fileId]).map((r) => r.id);
      if (stale.length) env.repo.deleteFiles(d, stale);
      env.repo.moveFileRow(d, o.fileId, b.root_id, o.resultPath, `/${root.name}/${o.resultPath}`, status);
      // a dedupe copy trashed just before the crash: its group's tag/star union may not be written yet (idempotent)
      if (o.kind === 'trash' && o.pre && o.pre.keep) applyUnion(env, d, o.pre.keep);
    }
  }, { urgent: true });
}

/** Where an op's temp name may hold its file: the journaled temp path, then the same name in the source and the
 *  destination folder (temp names carry the batch id and seq, and the identity is checked as well). */
function tempCandidates(o) {
  if (!o.tempPath) return [];
  const base = splitRel(o.tempPath)[1];
  const out = [o.tempPath, joinRel(splitRel(o.src)[0], base)];
  if (o.resultPath) out.push(joinRel(splitRel(o.resultPath)[0], base));
  return [...new Set(out)];
}

/**
 * Put a file at its temp name back to its source name. Every name it passes through is journaled first: in another
 * folder the file first moves to the same temp name in the source folder (journaled before the move; recovery also
 * looks there), then a rename in that folder to the source name, never over an entry. On failure the op stays
 * 'intent' / 'at_temp' at the path the file is at.
 */
async function moveBackFromTemp(env, b, handle, o) {
  const { journal } = env;
  const [folder, name] = splitRel(o.src);
  const [tFolder, tBase] = splitRel(o.tempPath);
  const overwrites = (await env.overwrites(b.root_id)) !== false;
  let at = o.tempPath;
  const keepAt = (rel) => { journal.setIntent(b.id, o.seq, o.resultPath, rel); journal.setOpState(b.id, o.seq, 'intent', 'at_temp'); };
  const srcDir = await maybeDir(handle, folder);
  if (srcDir && (await entryExists(srcDir, name))) {
    throw new SiftError(ERR.CONFLICT, `\u201c${name}\u201d is taken by another file`, { reason: 'name_exists' });
  }
  if (tFolder !== folder && tFolder !== TRASH_DIR) {
    const twin = joinRel(folder, tBase);
    keepAt(twin);
    try {
      await moveNoOverwrite(handle, o.tempPath, folder, tBase, { overwrites: false, onConflict: async () => null });
    } catch (e) { keepAt(o.tempPath); throw e; }
    at = twin;
  }
  try {
    // back to the source name only (no suffix); with the file already at the temp name in that folder, no
    // second temp name is made
    await moveNoOverwrite(handle, at, folder, name, { overwrites, temp: tBase, tempDir: at === o.tempPath ? tFolder : folder, onConflict: async () => null });
  } catch (e) { keepAt(at); throw e; }
}

/**
 * recoverBatch(id, 'leave'): unfinished ops end as skipped; a file left at a temp name goes back to its source.
 * A file that cannot go back (its source name is taken, no write permission, locked) is never marked failed while
 * it sits at a hidden temp name: its op stays 'intent' / 'at_temp', the batch stays interrupted and the error is
 * thrown, so the user can still choose Finish or Undo for it.
 */
export async function leaveBatch(env, batchId) {
  const { journal } = env;
  const b = journal.batchRow(batchId);
  let handle = null;
  try { handle = b && b.root_id != null ? await env.roots.handle(b.root_id) : null; } catch { handle = null; }
  const canWrite = Boolean(handle) && (await granted(handle, 'readwrite'));
  let stuck = null;
  let stuckN = 0;
  for (const o of journal.ops(batchId)) {
    if (o.state === 'pending') { journal.setOpState(batchId, o.seq, 'skipped', 'left'); continue; }
    if (o.state !== 'intent') continue;
    if (o.error !== 'at_temp' || !o.tempPath) { journal.setOpState(batchId, o.seq, 'failed', ERR.FILE_CHANGED); continue; }
    if (!canWrite) {
      stuckN++;
      stuck ??= new SiftError(ERR.PERMISSION, 'Sift needs permission to change files in this folder.', { reason: 'readwrite_denied' });
      continue;
    }
    try {
      await moveBackFromTemp(env, b, handle, o);
      journal.setOpState(batchId, o.seq, 'skipped', 'left');
    } catch (e) { stuckN++; stuck ??= toSiftError(e); }
  }
  const c = journal.recount(batchId);
  if (stuck) {
    if (canWrite) {
      try { await writeJson(handle, journalRel(batchId), journal.exportDoc(batchId, env.roots.row(b.root_id).name)); } catch { /* best effort */ }
    }
    const what = stuckN === 1 ? '1 file' : `${stuckN.toLocaleString('en-US')} files`;
    throw new SiftError(stuck.code, `${what} could not be put back (${stuck.message}). Choose Finish or Undo for ${stuckN === 1 ? 'it' : 'them'} instead.`,
      { ...stuck.details, reason: 'at_temp', batchId });
  }
  journal.setBatchState(batchId, c.done > 0 ? 'partial' : 'abandoned', { finishedAt: env.now() });
  if (canWrite) {
    try { await writeJson(handle, journalRel(batchId), journal.exportDoc(batchId, env.roots.row(b.root_id).name)); } catch { /* best effort */ }
  }
}

/** Import `_Sift Trash/journal/*.json` batches this journal does not know (≤ keepDays old). Returns new batch ids. */
export async function importRootJournals(env, rootId, { keepDays = 90 } = {}) {
  let handle = null;
  try { handle = await env.roots.handle(rootId); } catch { handle = null; }
  if (!(await granted(handle, 'read'))) return null;
  let docs;
  try { docs = await readJournalFiles(handle); } catch { return null; }
  const since = env.now() - keepDays * 86400;
  const out = [];
  for (const doc of docs.sort((a, b) => Number(a.batch.createdAt) - Number(b.batch.createdAt))) {
    if (Number(doc.batch.createdAt) < since) continue;
    try { if (env.journal.importDoc(doc, rootId)) out.push(doc.batch.id); } catch { /* damaged file: ignored */ }
  }
  return out;
}
