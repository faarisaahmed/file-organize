// Organize execution in the browser: applyPlan (docs/SPEC.md §11.4, §11.6 apply, §11.7). Owner: P10.
//
// Order of writes for one batch:
//   1. batches row (applying) + every op (pending) in one journal.db transaction, BEFORE any file is touched;
//      then `_Sift Trash/journal/<batchId>.json` (ops + planned paths) is written into the root;
//   2. per op, in seq order:
//      a. preflight: getFile() of the source; (size, lastModified) must equal `pre`, else the op is skipped
//         (E_FILE_CHANGED). Dedupe copies: full SHA-256 of the kept file and the copy must still match;
//      b. decide the exact final name now (destination name keys + exact probe → `dst` or the next ' (n)'), write
//         result_path (+ temp_path for two-step moves) with state 'intent' and commit;
//      c. move with no-overwrite semantics (fsa-ops.moveNoOverwrite, R2 two-step when move() overwrites);
//      d. post_json = {size, lastModified} of the file at result_path; state 'done';
//      e. index row: rename/move → moveFileRow; trash → row kept with status 'trashed' and
//         rel_path '_Sift Trash/<batchId>/<orig rel_path>'; restore → back to 'ok' with tags and text;
//         moves out of the indexed part of the root → user data copied to import.pending (origin 'organize'), row
//         deleted. Dedupe: the union of tags/star goes onto the kept file after the first copy of a group is trashed.
//      The kept file (id, path, content hash) and the union are part of each dedupe op's pre_json (`pre.keep`), so a
//      finish after a crash runs the same re-hash and union as the first run.
//   3. batch done / partial (an op skipped or failed during execution) / failed (nothing done, something failed).
// Test builds can pause at `fault(seq, phase)` (phases before_intent | after_intent | after_op | after_done, as on the
// Mac, §14.5, plus at_temp: inside a two-step move, with the file at its temp name) to close the page between steps.
import { ERR, SiftError, toSiftError } from '../../contract.js';
import { nameKey, resolveConflict, shortenName } from '../../core/naming.js';
import { freeFolderName } from '../../core/folders.js';
import { hashBlob } from '../stages/hash.js';
import { ulid } from './journal.js';
import { FOLDER_KINDS } from './planner.js';
import { splitRel, joinRel, statAt, fileAt, listKeysAt, sameIdentity, moveNoOverwrite, tempName, trashRel, journalRel,
  writeJson, isOpenElsewhere, missingDirs, removeEmptyDir, dirAt, maybeDir, isEmptyDir, entryExists, TRASH_DIR, FOLDER_SPARE } from './fsa-ops.js';

const MAX_SUFFIX = 99;
const EMIT_MS = 250;
const JSON_EVERY_MS = 2000;

/** Full SHA-256 of a File with bounded memory (stages/hash.js hashBlob: small files via crypto.subtle, larger ones
 *  streamed in 4 MiB slices through the incremental hash; a file is never read whole into memory). */
export async function fullHash(file, opts = {}) {
  return (await hashBlob(file, opts)).hex;
}

/**
 * Write the batch to the journal and to `_Sift Trash/journal/<id>.json`, then run its ops in the background.
 * @param {object} env {db, writer, repo, journal, roots:{row, handle}, emit, now, fault, overwrites(rootId),
 *   rescan(rootId), cancelFiles(ids)}
 * @param {object} plan PlanRec (planner.js)
 * @returns {Promise<{batchId:string, done:Promise<object>}>}
 */
export async function startBatch(env, plan) {
  const { journal } = env;
  const root = env.roots.row(plan.rootId);
  const handle = await env.roots.handle(plan.rootId);
  if (!handle) throw new SiftError(ERR.PERMISSION, 'Reconnect the folder first.', { reason: 'needs_permission', rootId: plan.rootId });
  const run = plan.ops.filter((o) => o.status !== 'skip').sort((a, b) => a.seq - b.seq);
  let batchId;
  if (plan.continueBatch) {
    batchId = plan.continueBatch;
    // the finish plan's own skips (changed since planning) end as skipped ops of the batch
    for (const o of plan.ops) if (o.status === 'skip' && o.journalSeq != null) journal.setOpState(batchId, o.journalSeq, 'skipped', ERR.FILE_CHANGED);
    journal.setBatchState(batchId, 'applying');
    journal.recount(batchId);
  } else {
    batchId = ulid(env.now() * 1000);
    journal.insertBatch({ id: batchId, op: plan.op, planHash: plan.planHash, title: plan.title, undoOf: plan.undoOf,
      rootId: plan.rootId, planSkipped: plan.ops.length - run.length, createdAt: env.now(), appliedAt: env.now() },
    run.map((o) => ({ seq: o.seq, kind: o.kind, fileId: o.fileId ?? null, src: o.src, dst: o.dst ?? null, pre: o.pre })));
  }
  try {
    await writeJson(handle, journalRel(batchId), journal.exportDoc(batchId, root.name));
  } catch (e) {
    // nothing was touched: the batch never started
    for (const o of run) journal.setOpState(batchId, o.seq, 'skipped', toSiftError(e).code);
    journal.recount(batchId);
    journal.setBatchState(batchId, plan.continueBatch ? 'partial' : 'failed', { finishedAt: env.now() });
    throw toSiftError(e);
  }
  env.emit('batch', { batchId, state: 'applying', done: 0, total: run.length, failed: 0 });
  const done = runOps(env, plan, batchId, root, handle, run);
  done.catch(() => {});
  return { batchId, done };
}

async function runOps(env, plan, batchId, root, handle, run) {
  const { journal } = env;
  const fault = env.fault || null;
  // test builds only: the hook also gets the op's journal row at that moment (real-folder specs check the order of
  // journal writes and file operations through it)
  const hit = async (seq, phase) => {
    if (fault) await fault(seq, phase, { batchId, op: () => journal.ops(batchId).find((x) => x.seq === seq) || null });
  };
  const overwrites = await env.overwrites(plan.rootId);
  // Windows: the longest relative path the browser can use in this folder, measured now that Sift may write
  const limit = env.pathLimit ? await env.pathLimit(plan.rootId, { measure: true }) : Infinity;
  const keys = new Map();                              // folder key -> Set of name keys (this batch's view)
  const keysOf = async (folder) => {
    const k = nameKey(folder);
    if (!keys.has(k)) keys.set(k, await listKeysAt(handle, folder));
    return keys.get(k);
  };
  const there = new Set();                             // folders known to exist (missingDirs)
  const unionDone = new Set();
  let needRescan = false;
  let stop = null;
  let doneN = 0;
  let failedN = 0;
  let openN = 0;                                       // of those: open in another program (Windows)
  let lastEmit = 0;
  let lastJson = Date.now();
  const progress = (force = false) => {
    const t = Date.now();
    if (!force && t - lastEmit < EMIT_MS) return;
    lastEmit = t;
    env.emit('batch', { batchId, state: 'applying', done: doneN, total: run.length, failed: failedN });
  };

  async function indexUpdate(o, resultRel) {
    const keep = o.pre && o.pre.keep;
    const union = (d) => {
      const g = keep && (keep.contentHash || `id:${keep.id}`);
      if (!keep || unionDone.has(g)) return;
      unionDone.add(g);
      applyUnion(env, d, keep);
    };
    if (o.fileId == null) {
      needRescan = true;
      if (keep) await env.writer.submit(union, { urgent: true });
      return;
    }
    const path = `/${root.name}/${resultRel}`;
    await env.writer.submit((d) => {
      const row = d.get('SELECT id, status FROM files WHERE id = ?', [o.fileId]);
      if (!row) { needRescan = true; union(d); return; }
      // a stale row at the destination path (the disk said the name was free) must not block the unique path
      const stale = d.all('SELECT id FROM files WHERE root_id = ? AND rel_path = ? AND id <> ?', [plan.rootId, resultRel, o.fileId]).map((r) => r.id);
      if (stale.length) { for (const id of stale) organizePending(env, d, id, null, null); env.repo.deleteFiles(d, stale); }
      if (o.kind === 'trash') {
        env.repo.moveFileRow(d, o.fileId, plan.rootId, resultRel, path, 'trashed');
      } else if (o.outsideRoot) {
        organizePending(env, d, o.fileId, root.name, resultRel);
        env.repo.deleteFiles(d, [o.fileId]);
      } else {
        env.repo.moveFileRow(d, o.fileId, plan.rootId, resultRel, path, 'ok');
      }
      union(d);
    }, { urgent: true });
    if (o.kind === 'trash' && env.cancelFiles) env.cancelFiles([o.fileId]);
  }

  /** A new empty folder under a free name, or its undo: that folder, only while it is empty. */
  async function runFolder(o) {
    if (o.kind === 'removeFolder') {
      const dir = await maybeDir(handle, o.src);
      if (!dir || !(await isEmptyDir(dir))) { journal.setOpState(batchId, o.seq, 'skipped', ERR.FILE_CHANGED); return 'skipped'; }
      await hit(o.seq, 'before_intent');
      journal.setIntent(batchId, o.seq, o.src, null);
      await hit(o.seq, 'after_intent');
      if (!(await removeEmptyDir(handle, o.src))) throw new SiftError(ERR.IO, 'That folder could not be removed');
      await hit(o.seq, 'after_op');
      journal.setDone(batchId, o.seq, o.src, { folder: true });
      await hit(o.seq, 'after_done');
      return 'done';
    }
    const [parentRel, planned] = splitRel(o.dst);
    const parent = await maybeDir(handle, parentRel);
    if (!parent) { journal.setOpState(batchId, o.seq, 'skipped', ERR.FILE_CHANGED); return 'skipped'; }
    if (o.dst.length > limit - FOLDER_SPARE) throw new SiftError(ERR.BAD_REQUEST, 'The path would be too long for Windows', { reason: 'path_too_long' });
    await hit(o.seq, 'before_intent');
    const taken = await listKeysAt(handle, parentRel);
    let name = freeFolderName(o.want || planned, taken);
    // getDirectoryHandle({create}) would quietly take a folder that is there: ask first
    while (await entryExists(parent, name)) { taken.add(nameKey(name)); name = freeFolderName(o.want || planned, taken); }
    const rel = joinRel(parentRel, name);
    journal.setIntent(batchId, o.seq, rel, null);
    await hit(o.seq, 'after_intent');
    await dirAt(handle, rel, { create: true });
    await hit(o.seq, 'after_op');
    journal.setDone(batchId, o.seq, rel, { folder: true });
    await hit(o.seq, 'after_done');
    return 'done';
  }

  async function runOne(o) {
    if (FOLDER_KINDS.includes(o.kind)) return runFolder(o);
    // a. preflight
    const st = await statAt(handle, o.src);
    if (!sameIdentity(st, o.pre)) { journal.setOpState(batchId, o.seq, 'skipped', ERR.FILE_CHANGED); return 'skipped'; }
    if (o.pre && o.pre.keep) {
      const ok = await verifyDuplicate(env, handle, plan.rootId, o.src, o.pre.keep);
      if (!ok) { journal.setOpState(batchId, o.seq, 'skipped', ERR.FILE_CHANGED); return 'skipped'; }
    }
    await hit(o.seq, 'before_intent');
    // b. the exact final name, journaled before the move
    let folder;
    let want;
    if (o.kind === 'trash') {
      [folder, want] = splitRel(trashRel(batchId, o.src));
      if (folder.length + 1 + want.length > limit || folder.length > limit - FOLDER_SPARE) {
        // the file's folders inside `_Sift Trash/<batch>` make its path too long: straight into the batch folder (undo
        // goes by the journal's paths, not by the place in the trash)
        folder = joinRel(TRASH_DIR, batchId);
        want = shortenName(want, limit - folder.length - 1) || want;
      }
    } else [folder, want] = splitRel(o.dst);
    if (folder.length + 1 + want.length > limit) {
      throw new SiftError(ERR.BAD_REQUEST, 'The path would be too long for Windows', { reason: 'path_too_long' });
    }
    let name = want;
    const taken = await keysOf(folder);
    let tries = 0;
    const baseWant = o.kind === 'trash' ? want : (o.want || want);
    if (!o.caseOnly) {
      if (taken.has(nameKey(name))) name = resolveConflict(baseWant, taken);
    }
    const twoStep = overwrites !== false || o.caseOnly || o.fromTemp;
    // a file finishing from its temp name keeps that temp name (recovery looks for it in the source, temp and
    // destination folders, so it is never at a name the journal does not know)
    const opId = `${batchId.slice(-6)}-${o.seq}`;
    const room = limit - folder.length - 1;
    let temp = o.fromTemp ? splitRel(o.src)[1] : twoStep ? tempName(name, opId, room) : null;
    let tempDir = folder;
    if (temp && temp.length > room) {
      // no room for a temp name beside a file that is this deep (Windows): `_Sift Trash` has a short path
      tempDir = TRASH_DIR;
      if (!o.fromTemp) temp = tempName(name, opId, limit - tempDir.length - 1);
    }
    const tempRel = temp ? joinRel(tempDir, temp) : null;
    let resultNow = joinRel(folder, name);
    const made = o.kind === 'trash' ? [] : await missingDirs(handle, folder, there);
    if (made.length) journal.setMade(batchId, o.seq, made);
    journal.setIntent(batchId, o.seq, resultNow, tempRel);
    await hit(o.seq, 'after_intent');
    // c. move, never over an existing entry; a name that got taken meanwhile → next suffix, journaled first
    let res;
    try {
      res = await moveNoOverwrite(handle, o.src, folder, name, {
        overwrites: overwrites !== false, temp, tempDir,
        onTemp: fault ? () => hit(o.seq, 'at_temp') : null,
        onConflict: async (busy) => {
          taken.add(nameKey(busy));
          if (++tries > MAX_SUFFIX) return null;
          const next = resolveConflict(baseWant, taken);
          resultNow = joinRel(folder, next);
          journal.setIntent(batchId, o.seq, resultNow, tempRel);
          return next;
        },
      });
    } catch (e) {
      // the file is left at a temp name (the rollback failed, or it was finishing from one): the op stays 'intent'
      // with 'at_temp' at the exact path, so finish / undo / leave still find it (§11.8)
      const se = toSiftError(e);
      const at = se.details && se.details.atTemp ? se.details.temp : o.fromTemp ? o.src : null;
      if (at) {
        journal.setIntent(batchId, o.seq, resultNow, at);
        journal.setOpState(batchId, o.seq, 'intent', 'at_temp');
        se.leftAtTemp = true;
      }
      throw se;
    }
    const resultRel = joinRel(folder, res.name);
    if (o.pre && o.pre.keep && !(await keptStillThere(env, handle, plan.rootId, o.pre.keep))) {
      // "Two copies" that were one file seen through a linked folder (Windows junctions look like plain folders): moving
      // it took the kept file away as well. Put it back, never over an entry.
      journal.setDone(batchId, o.seq, resultRel, await postStat(handle, resultRel, o.pre));
      const [backTo, backName] = splitRel(o.src);
      await moveNoOverwrite(handle, resultRel, backTo, backName, { overwrites: overwrites !== false });
      journal.setOpState(batchId, o.seq, 'skipped', ERR.FILE_CHANGED);
      return 'skipped';
    }
    taken.add(nameKey(res.name));
    await hit(o.seq, 'after_op');
    // d. what Sift left at result_path (undo checks it). The move already happened: a failed stat must not fail the
    // op. Retried once; then post_json is marked unknown and undo verifies the file by name + size when it plans.
    journal.setDone(batchId, o.seq, resultRel, await postStat(handle, resultRel, o.pre));
    await hit(o.seq, 'after_done');
    // e. index
    try { await indexUpdate(o, resultRel); } catch { needRescan = true; }
    return 'done';
  }

  for (const o of run) {
    if (stop) {
      // a file still at its temp name stays 'intent' / 'at_temp' (never 'skipped' while hidden)
      if (!o.fromTemp) journal.setOpState(batchId, o.seq, 'skipped', stop.code);
      continue;
    }
    try {
      const r = await runOne(o);
      if (r === 'done') doneN++;
    } catch (e) {
      const se = toSiftError(e);
      if (e && e.leftAtTemp) {
        // journaled by runOne: the op stays 'intent' / 'at_temp'
      } else if (o.fromTemp) {
        // finishing from a temp name failed before the move: the file is still at that temp name
        const jo = journal.ops(batchId).find((x) => x.seq === o.seq);
        journal.setIntent(batchId, o.seq, jo ? jo.resultPath : null, o.src);
        journal.setOpState(batchId, o.seq, 'intent', 'at_temp');
      } else journal.setOpState(batchId, o.seq, 'failed', se.code);
      failedN++;
      if (isOpenElsewhere(se)) openN++;
      if (se.code === ERR.PERMISSION || se.code === ERR.UNSUPPORTED || se.code === ERR.NO_SPACE) stop = se;
    }
    if (Date.now() - lastEmit >= EMIT_MS) journal.recount(batchId);
    progress();
    if (Date.now() - lastJson > JSON_EVERY_MS) {
      lastJson = Date.now();
      try { await writeJson(handle, journalRel(batchId), journal.exportDoc(batchId, root.name)); } catch { /* next time */ }
    }
  }
  return finishBatch(env, plan, batchId, root, handle, { needRescan, openElsewhere: openN });
}

/**
 * post_json for an op that just moved its file to `rel`: {size, lastModified}; when the file cannot be stat'ed (twice)
 * {size: <planned size>, lastModified: null, unknown: true}: undo then accepts the file at `rel` by name + size
 * instead of treating it as changed forever (planner.js).
 */
export async function postStat(handle, rel, pre) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const st = await statAt(handle, rel);
      if (st) return { size: st.size, lastModified: st.lastModified };
    } catch { /* retry once, then unknown */ }
  }
  return { size: Number(pre && pre.size) || 0, lastModified: null, unknown: true };
}

/** Batch end: state, undo bookkeeping, journal file, final event, rescan when rows were missing. */
export async function finishBatch(env, plan, batchId, root, handle, { needRescan = false, openElsewhere = 0 } = {}) {
  const { journal } = env;
  const ops = journal.ops(batchId);
  const counts = journal.recount(batchId);
  const doneN = ops.filter((o) => o.state === 'done').length;
  const badN = ops.filter((o) => o.state === 'skipped' || o.state === 'failed').length;
  // an op left at its temp name (intent / at_temp): the batch stays 'applying' (interrupted), so recovery raises
  // organize_interrupted and finish / undo / leave can still reach the file; the run itself ended 'partial'
  const interrupted = ops.some((o) => o.state === 'intent');
  const state = interrupted ? 'partial' : doneN === 0 && counts.failed > 0 ? 'failed' : badN > 0 ? 'partial' : 'done';
  if (!interrupted) journal.setBatchState(batchId, state, { finishedAt: env.now() });
  const extra = [];
  if (plan.undoOf) {
    markUndone(journal, plan.undoOf, ops, env.now);
    await removeMadeDirs(handle, journal.ops(plan.undoOf));
    extra.push(plan.undoOf);
  }
  for (const id of [batchId, ...extra]) {
    try { await writeJson(handle, journalRel(id), journal.exportDoc(id, root.name)); } catch { /* best effort */ }
  }
  env.emit('batch', { batchId, state, done: doneN, total: ops.length, failed: counts.failed, ...(openElsewhere ? { openElsewhere } : {}) });
  if (ops.some((o) => o.state === 'done' && FOLDER_KINDS.includes(o.kind))) env.emit('library', { added: 0, changed: 0, removed: 0, folders: true });
  if (needRescan && env.rescan) { try { await env.rescan(plan.rootId); } catch { /* best effort */ } }
  return { batchId, state, counts, interrupted };
}

/** After an undo: folders the original batch created for its files are removed again if they are empty. */
async function removeMadeDirs(handle, origOps) {
  const made = new Set(origOps.filter((o) => o.state === 'undone' && o.pre && Array.isArray(o.pre.made)).flatMap((o) => o.pre.made)
    .filter((p) => typeof p === 'string' && p && !p.split('/').includes('..')));
  for (const rel of [...made].sort((a, b) => b.split('/').length - a.split('/').length)) await removeEmptyDir(handle, rel);
}

/** After an undo batch: the original's undone ops become 'undone', its unfinished ops 'skipped', the batch 'undone'. */
export function markUndone(journal, origId, undoOps, now) {
  const orig = journal.batchRow(origId);
  if (!orig) return;
  const undone = new Set(undoOps.filter((o) => o.state === 'done').map((o) => o.src));
  let any = false;
  for (const o of journal.ops(origId)) {
    if (o.state === 'done' && undone.has(o.resultPath)) { journal.setOpState(origId, o.seq, 'undone', null); any = true; } else if (o.state === 'intent' && o.tempPath && undone.has(o.tempPath)) {
      journal.setOpState(origId, o.seq, 'undone', null); any = true;
    } else if (o.state === 'pending' || o.state === 'intent') journal.setOpState(origId, o.seq, 'skipped', 'undone');
  }
  journal.recount(origId);
  if (any || undoOps.length === 0) journal.setBatchState(origId, 'undone', { finishedAt: orig.finished_at ?? now() });
  else if (orig.state === 'applying') journal.setBatchState(origId, 'partial', { finishedAt: now() });
}

/**
 * Where the kept file of a dedupe op is now: its index row when the journal's file id is still valid (it may have
 * been renamed since), else the path recorded at plan time. null when it cannot be located (e.g. a batch imported
 * from `_Sift Trash` whose kept file lives in another root).
 */
export function keptLocation(db, keep) {
  if (!keep) return null;
  if (keep.id != null) {
    const r = db.get('SELECT root_id, rel_path, status FROM files WHERE id = ?', [keep.id]);
    if (r) return r.status === 'ok' ? { rootId: r.root_id, rel: r.rel_path } : null;
  }
  if (keep.rootId != null && keep.rel) return { rootId: keep.rootId, rel: keep.rel };
  return null;
}

/** Is the kept file of a dedupe op (still) at its place? A place Sift cannot look at counts as yes. */
async function keptStillThere(env, handle, rootId, keep) {
  try {
    const loc = keptLocation(env.db, keep);
    if (!loc) return true;
    const kh = loc.rootId === rootId ? handle : await env.roots.handle(loc.rootId);
    return !kh || Boolean(await statAt(kh, loc.rel));
  } catch { return true; }
}

/**
 * §11.4: before trashing a copy, the kept file and the copy must still hash the same (full SHA-256). A missing kept
 * file, a "kept file" that is the copy itself, or any read error → false (the op is skipped with E_FILE_CHANGED).
 */
export async function verifyDuplicate(env, handle, rootId, srcRel, keep) {
  try {
    const loc = keptLocation(env.db, keep);
    if (!loc) return false;
    if (loc.rootId === rootId && nameKey(loc.rel) === nameKey(srcRel)) return false;
    const kh = loc.rootId === rootId ? handle : await env.roots.handle(loc.rootId);
    if (!kh) return false;
    const kf = await fileAt(kh, loc.rel);
    const cf = await fileAt(handle, srcRel);
    if (!kf || !cf) return false;
    const a = await kf.getFile();
    const b = await cf.getFile();
    if (a.size !== b.size) return false;
    // one file after the other (never both in memory at once), each streamed
    const ha = await fullHash(a);
    const hb = await fullHash(b);
    return ha === hb;
  } catch {
    return false;
  }
}

/** §11.4: the union of the trashed copies' tags and star onto the kept file (index writes only; idempotent). */
export function applyUnion(env, d, keep) {
  const u = keep && keep.union;
  if (!u || (!(u.tags && u.tags.length) && !u.favorite)) return;
  let k = keep.id != null ? d.get("SELECT id FROM files WHERE id = ? AND status = 'ok'", [keep.id]) : null;
  if (!k && keep.rootId != null && keep.rel) k = d.get("SELECT id FROM files WHERE root_id = ? AND rel_path = ? AND status = 'ok'", [keep.rootId, keep.rel]);
  if (!k) return;
  if (u.tags && u.tags.length) env.repo.tagFiles(d, [k.id], u.tags);
  if (u.favorite) env.repo.setFavorite(d, [k.id], true);
}

/** §5.6: a move out of the indexed part of the root keeps the file's user data in import.pending (never expires).
 * relPath null: another file has its path now (a gone file's row that is dropped). The data waits 30 days, known by the
 * content alone: never by the path, which is the other file's now. The Mac twin is executor.py retire_row. */
export function organizePending(env, d, fileId, rootName, relPath) {
  const f = d.get('SELECT size, quick_hash, content_hash, favorite, missing_since FROM files WHERE id = ?', [fileId]);
  if (!f || (relPath == null && !(f.size && (f.quick_hash || f.content_hash)))) return;
  const tags = d.all('SELECT t.name FROM file_tags ft JOIN tags t ON t.id = ft.tag_id WHERE ft.file_id = ? ORDER BY t.name', [fileId]).map((r) => r.name);
  const dismissed = d.all('SELECT label FROM file_labels WHERE file_id = ? AND dismissed = 1 ORDER BY label', [fileId]).map((r) => r.label);
  if (!tags.length && !f.favorite && !dismissed.length) return;
  const pending = env.repo.getSetting(d, 'import.pending', []) || [];
  pending.push({ relPath, rootName, size: f.size, quickHash: f.quick_hash ?? null, contentHash: f.content_hash ?? null,
    tags, favorite: Boolean(f.favorite), dismissedLabels: dismissed, origin: relPath == null ? 'import' : 'organize', at: (relPath == null && f.missing_since) || env.now() });
  env.repo.setSetting(d, 'import.pending', pending);
}
