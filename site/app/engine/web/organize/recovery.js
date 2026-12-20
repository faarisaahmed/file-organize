// Organize recovery in the browser (docs/SPEC.md §11.8, §10.8 (d)). Owner: P10.
//
// At leader start every batch still in 'applying' was interrupted (the tab closed or crashed mid-batch). An op in
// 'intent' is resolved by identity, never by existence alone: the (size, lastModified) of the file at result_path,
// temp_path and src is compared with pre_json:
//   - the file Sift planned is at result_path and src no longer holds it → 'done' (post_json captured);
//   - src still holds it → 'pending' (the move never happened);
//   - it sits at the two-step temp name → stays 'intent' with error 'at_temp' (finish moves temp → result, undo moves
//     temp → src, leave moves it back to src);
//   - none of these → 'failed' (E_FILE_CHANGED; listed for the user).
// Done ops whose index update did not happen are fixed in the index (idempotent), incl. the dedupe tag/star union.
// Browser eviction (§11.8): `_Sift Trash/journal/*.json` of a root are imported into an empty journal, so the
// batches show in History and can be undone ("Restore from _Sift Trash").
import { ERR, SiftError } from '../../contract.js';
import { statAt, sameIdentity, readJournalFiles, moveNoOverwrite, splitRel, journalRel, writeJson } from './fsa-ops.js';
import { applyUnion } from './executor.js';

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
  for (const o of journal.ops(batchId)) {
    if (o.state !== 'intent') continue;
    let st;
    try {
      st = {
        src: await statAt(handle, o.src),
        res: o.resultPath ? await statAt(handle, o.resultPath) : null,
        tmp: o.tempPath ? await statAt(handle, o.tempPath) : null,
      };
    } catch { return { resolved: false }; }
    const atRes = sameIdentity(st.res, o.pre) && o.resultPath !== o.src;
    const atSrc = sameIdentity(st.src, o.pre);
    if (atRes && !atSrc) journal.setDone(batchId, o.seq, o.resultPath, { size: st.res.size, lastModified: st.res.lastModified });
    else if (atSrc) journal.setOpState(batchId, o.seq, 'pending', null);
    else if (sameIdentity(st.tmp, o.pre)) journal.setOpState(batchId, o.seq, 'intent', 'at_temp');
    else journal.setOpState(batchId, o.seq, 'failed', ERR.FILE_CHANGED);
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

/** recoverBatch(id, 'leave'): unfinished ops end as skipped; a file left at a temp name goes back to its source. */
export async function leaveBatch(env, batchId) {
  const { journal } = env;
  const b = journal.batchRow(batchId);
  let handle = null;
  try { handle = b && b.root_id != null ? await env.roots.handle(b.root_id) : null; } catch { handle = null; }
  for (const o of journal.ops(batchId)) {
    if (o.state === 'pending') { journal.setOpState(batchId, o.seq, 'skipped', 'left'); continue; }
    if (o.state !== 'intent') continue;
    if (o.error === 'at_temp' && handle && (await granted(handle, 'readwrite'))) {
      try {
        const [folder, name] = splitRel(o.src);
        // back to the source name only (no suffix): a taken source name leaves the op failed for the user
        await moveNoOverwrite(handle, o.tempPath, folder, name, { overwrites: (await env.overwrites(b.root_id)) !== false,
          onConflict: async () => null });
        journal.setOpState(batchId, o.seq, 'skipped', 'left');
      } catch (e) { journal.setOpState(batchId, o.seq, 'failed', (e && e.code) || ERR.IO); }
    } else journal.setOpState(batchId, o.seq, 'failed', o.error === 'at_temp' ? ERR.PERMISSION : ERR.FILE_CHANGED);
  }
  const c = journal.recount(batchId);
  journal.setBatchState(batchId, c.done > 0 ? 'partial' : 'abandoned', { finishedAt: env.now() });
  if (handle && (await granted(handle, 'readwrite'))) {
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
