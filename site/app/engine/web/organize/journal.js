// Organize journal in journal.db (docs/SPEC.md §5.2, §11.6, §11.8). Owner: P10.
//
// The journal database is separate from the index, so rebuilding or wiping the index never loses undo history.
// Every write here is one synchronous statement or transaction on journal.db (synchronous=FULL, §5.3), so a state
// written before a file is touched is durable before the file operation starts.
//
// Batch rows: id (ULID), op, state planned|applying|done|partial|failed|undone|abandoned, plan_hash, title, undo_of,
// root_id (the browser plan's single root), created_at, applied_at, finished_at, counts (JSON). `counts` carries
// {total, done, skipped, failed} plus two internal keys: planSkipped (items the planner skipped) and purged (the
// batch's `_Sift Trash/<batch>` folder was emptied, so trashed files cannot come back).
// Op rows: kind rename|move|trash|restore (restore = the inverse of trash; SPEC-GAP: §5.2 lists rename|move|trash|
// mkdir, the browser creates folders implicitly and needs no mkdir op) and newFolder|removeFolder (a folder the user asked for,
// and its undo). pre_json of a moved file may carry `made`: the folders created for it (written with the intent), which an undo
// removes again while they are empty. src/dst/result_path/temp_path are paths
// relative to the root, pre_json/post_json are JSON, state pending|intent|done|skipped|failed|undone.

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
let lastMs = -1;
let lastRand = null;

function randomBytes(n) {
  const b = new Uint8Array(n);
  globalThis.crypto.getRandomValues(b);
  return b;
}

/** ULID (26 chars, Crockford base32: 48-bit ms time + 80 random bits), monotonic within one millisecond. */
export function ulid(nowMs = Date.now()) {
  let ms = Math.floor(nowMs);
  let rand;
  if (ms <= lastMs && lastRand) {
    ms = lastMs;
    rand = lastRand.slice();
    for (let i = rand.length - 1; i >= 0; i--) { if (rand[i] < 255) { rand[i]++; break; } rand[i] = 0; }
  } else {
    rand = randomBytes(10);
  }
  lastMs = ms;
  lastRand = rand;
  let t = '';
  let v = ms;
  for (let i = 0; i < 10; i++) { t = CROCKFORD[v % 32] + t; v = Math.floor(v / 32); }
  let r = '';
  let acc = 0;
  let bits = 0;
  for (const byte of rand) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) { bits -= 5; r += CROCKFORD[(acc >> bits) & 31]; }
    acc &= (1 << bits) - 1;
  }
  return t + r.slice(0, 16);
}

export const ULID_RX = /^[0-9A-HJKMNP-TV-Z]{26}$/;

const parse = (s, dflt = null) => { if (s == null) return dflt; try { return JSON.parse(s); } catch { return dflt; } };
const FINAL_OK = new Set(['done', 'partial', 'abandoned']);

/**
 * pre_json of an imported op. A dedupe op's kept file (`pre.keep`) loses its file id (it belonged to the lost index);
 * its path stays usable only when it was in the same root as the copies (root ids are not portable either).
 */
function importPre(pre, rootId) {
  if (!pre || typeof pre !== 'object' || Array.isArray(pre)) return {};
  if (!pre.keep || typeof pre.keep !== 'object') return pre;
  const k = pre.keep;
  return { ...pre, keep: { ...k, id: null, rootId: k.sameRoot === true ? rootId : null } };
}

/**
 * pre_json as written to `_Sift Trash/journal/<batch>.json` inside the user's folder, which may be synced or shared
 * (§10.8, §11.8: ops + planned paths). A dedupe op's kept file is reduced to what an imported batch can use: its path
 * when it is in the same root (importPre gives it this root back), nothing else. The tag/star union, the content hash,
 * index ids and the location of a kept file in another root stay in journal.db only.
 */
function exportPre(pre) {
  if (!pre || typeof pre !== 'object' || Array.isArray(pre) || !pre.keep || typeof pre.keep !== 'object') return pre;
  const k = pre.keep;
  return { ...pre, keep: k.sameRoot === true && typeof k.rel === 'string' ? { rel: k.rel, sameRoot: true } : { sameRoot: false } };
}

/** @param {{all:Function, get:Function, run:Function, tx:Function}} jdb journal.db wrapper (db.js Db). */
export function createJournal(jdb, { now = () => Date.now() / 1000 } = {}) {
  function opRow(r) {
    return { batchId: r.batch_id, seq: r.seq, kind: r.kind, fileId: r.file_id, src: r.src, dst: r.dst,
      resultPath: r.result_path, tempPath: r.temp_path, pre: parse(r.pre_json, {}), post: parse(r.post_json),
      state: r.state, error: r.error, at: r.at };
  }

  function batchRow(id) { return jdb.get('SELECT * FROM batches WHERE id = ?', [String(id)]) || null; }

  function ops(batchId) {
    return jdb.all('SELECT * FROM ops WHERE batch_id = ? ORDER BY seq', [String(batchId)]).map(opRow);
  }

  /** Insert the batch (state applying) and all its ops (pending) in ONE transaction (§11.6 apply step 1). */
  function insertBatch(b, opList) {
    jdb.tx(() => {
      jdb.run('INSERT INTO batches(id, op, state, plan_hash, title, undo_of, root_id, created_at, applied_at, counts) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [b.id, b.op, b.state || 'applying', b.planHash, b.title, b.undoOf || null, b.rootId ?? null, b.createdAt ?? now(),
        b.appliedAt === undefined ? now() : b.appliedAt, JSON.stringify({ total: opList.length, done: 0, skipped: 0, failed: 0, planSkipped: b.planSkipped || 0 })]);
      for (const o of opList) {
        jdb.run('INSERT INTO ops(batch_id, seq, kind, file_id, src, dst, result_path, temp_path, pre_json, post_json, state, error, at) ' +
          'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [b.id, o.seq, o.kind, o.fileId ?? null, o.src, o.dst ?? null, o.resultPath ?? null, o.tempPath ?? null,
          JSON.stringify(o.pre || {}), o.post ? JSON.stringify(o.post) : null, o.state || 'pending', o.error ?? null, o.at ?? null]);
      }
    });
  }

  /** The exact final location, written with state 'intent' before the file operation (§11.6 step 2b). */
  function setIntent(batchId, seq, resultPath, tempPath = null) {
    jdb.run("UPDATE ops SET state = 'intent', result_path = ?, temp_path = ?, error = NULL, at = ? WHERE batch_id = ? AND seq = ?",
      [resultPath, tempPath, now(), batchId, seq]);
  }

  /** The folders about to be created for this op's file (kept in pre_json; a finish after a crash finds them there). */
  function setMade(batchId, seq, made) {
    const r = jdb.get('SELECT pre_json FROM ops WHERE batch_id = ? AND seq = ?', [batchId, seq]);
    const pre = parse(r && r.pre_json, {}) || {};
    jdb.run('UPDATE ops SET pre_json = ? WHERE batch_id = ? AND seq = ?', [JSON.stringify({ ...pre, made: [...(pre.made || []), ...made] }), batchId, seq]);
  }

  function setDone(batchId, seq, resultPath, post) {
    jdb.run("UPDATE ops SET state = 'done', result_path = ?, post_json = ?, error = NULL, at = ? WHERE batch_id = ? AND seq = ?",
      [resultPath, JSON.stringify(post), now(), batchId, seq]);
  }

  function setOpState(batchId, seq, state, error = null) {
    jdb.run('UPDATE ops SET state = ?, error = ?, at = ? WHERE batch_id = ? AND seq = ?', [state, error, now(), batchId, seq]);
  }

  /** Recount {total, done, skipped, failed} from the ops (internal keys kept) and store them. */
  function recount(batchId) {
    const b = batchRow(batchId);
    if (!b) return null;
    const c = parse(b.counts, {}) || {};
    const rows = jdb.all('SELECT state, count(*) AS n FROM ops WHERE batch_id = ? GROUP BY state', [batchId]);
    const by = Object.fromEntries(rows.map((r) => [r.state, r.n]));
    const total = rows.reduce((s, r) => s + r.n, 0);
    const out = { ...c, total, done: (by.done || 0) + (by.undone || 0), skipped: (by.skipped || 0) + (c.planSkipped || 0), failed: by.failed || 0 };
    jdb.run('UPDATE batches SET counts = ? WHERE id = ?', [JSON.stringify(out), batchId]);
    return out;
  }

  function setBatchState(batchId, state, extra = {}) {
    const sets = ['state = ?'];
    const vals = [state];
    if ('appliedAt' in extra) { sets.push('applied_at = ?'); vals.push(extra.appliedAt); }
    if ('finishedAt' in extra) { sets.push('finished_at = ?'); vals.push(extra.finishedAt); }
    jdb.run(`UPDATE batches SET ${sets.join(', ')} WHERE id = ?`, [...vals, batchId]);
  }

  function setCountsFlag(batchId, key, value) {
    const b = batchRow(batchId);
    if (!b) return;
    const c = parse(b.counts, {}) || {};
    c[key] = value;
    jdb.run('UPDATE batches SET counts = ? WHERE id = ?', [JSON.stringify(c), batchId]);
  }

  function undoneBy(batchId) {
    const r = jdb.get("SELECT id FROM batches WHERE undo_of = ? AND state IN ('applying', 'done', 'partial') ORDER BY created_at DESC, id DESC LIMIT 1", [batchId]);
    return r ? r.id : null;
  }

  /** Batch shape of §6.1. */
  function toBatch(r) {
    const c = parse(r.counts, {}) || {};
    const by = undoneBy(r.id);
    const doneOps = jdb.get("SELECT count(*) AS n FROM ops WHERE batch_id = ? AND state = 'done'", [r.id]).n;
    const onlyTrash = doneOps > 0 && !jdb.get("SELECT 1 AS x FROM ops WHERE batch_id = ? AND state = 'done' AND kind <> 'trash' LIMIT 1", [r.id]);
    const canUndo = FINAL_OK.has(r.state) && doneOps > 0 && !by && !(c.purged && onlyTrash);
    return { id: r.id, op: r.op, state: r.state, title: r.title, createdAt: r.created_at, appliedAt: r.applied_at ?? null,
      counts: { total: c.total || 0, done: c.done || 0, skipped: c.skipped || 0, failed: c.failed || 0 },
      undoOf: r.undo_of ?? null, undoneBy: by, canUndo };
  }

  function list({ limit = 50, since = 0 } = {}) {
    return jdb.all('SELECT * FROM batches WHERE created_at >= ? ORDER BY created_at DESC, id DESC LIMIT ?', [since, limit]).map(toBatch);
  }

  function applying() {
    return jdb.all("SELECT * FROM batches WHERE state = 'applying' ORDER BY created_at, id");
  }

  /** Delete batches created before `before` (not applying); ops cascade, undo_of references become NULL. */
  function prune(before) {
    const rows = jdb.all("SELECT id, root_id FROM batches WHERE created_at < ? AND state <> 'applying'", [before]);
    if (rows.length) {
      jdb.tx(() => { for (const r of rows) jdb.run('DELETE FROM batches WHERE id = ?', [r.id]); });
    }
    return rows.map((r) => ({ id: r.id, rootId: r.root_id }));
  }

  /** The `_Sift Trash/journal/<batch>.json` document (ops + planned and final paths; no Sift tags, see exportPre). */
  function exportDoc(batchId, rootName) {
    const b = batchRow(batchId);
    if (!b) return null;
    return {
      format: 'sift-journal', version: 1, writtenAt: now(), root: { name: rootName || null },
      batch: { id: b.id, op: b.op, state: b.state, planHash: b.plan_hash, title: b.title, undoOf: b.undo_of ?? null,
        createdAt: b.created_at, appliedAt: b.applied_at ?? null, finishedAt: b.finished_at ?? null, counts: parse(b.counts, {}) },
      ops: ops(batchId).map((o) => ({ seq: o.seq, kind: o.kind, fileId: o.fileId, src: o.src, dst: o.dst,
        resultPath: o.resultPath, tempPath: o.tempPath, pre: exportPre(o.pre), post: o.post, state: o.state, error: o.error })),
    };
  }

  /**
   * Import a journal file found in a root's `_Sift Trash/journal/` (browser eviction, §11.8). Returns true when
   * the batch was new, or known but without a root since an index rebuild (re-attached to this root, adopt()). File ids from the file are dropped (they belong to a lost index); the planner finds rows by path.
   */
  function importDoc(doc, rootId) {
    const b = doc.batch;
    if (!b || typeof b.id !== 'string' || !ULID_RX.test(b.id)) return false;
    const known = batchRow(b.id);
    if (known) return known.root_id == null && rootId != null ? adopt(known.id, rootId) : false;
    const KINDS = new Set(['rename', 'move', 'trash', 'restore', 'newFolder', 'removeFolder']);
    const STATES = new Set(['pending', 'intent', 'done', 'skipped', 'failed', 'undone']);
    const opList = (Array.isArray(doc.ops) ? doc.ops : []).filter((o) => o && KINDS.has(o.kind) && typeof o.src === 'string' && Number.isInteger(o.seq))
      .map((o) => ({ seq: o.seq, kind: o.kind, fileId: null, src: o.src, dst: typeof o.dst === 'string' ? o.dst : null,
        resultPath: typeof o.resultPath === 'string' ? o.resultPath : null, tempPath: typeof o.tempPath === 'string' ? o.tempPath : null,
        pre: importPre(o.pre, rootId), post: o.post && typeof o.post === 'object' ? o.post : null,
        state: STATES.has(o.state) ? o.state : 'failed', error: typeof o.error === 'string' ? o.error : null }));
    const STATE_OK = new Set(['applying', 'done', 'partial', 'failed', 'undone', 'abandoned']);
    const undoOf = typeof b.undoOf === 'string' && batchRow(b.undoOf) ? b.undoOf : null;
    insertBatch({ id: b.id, op: String(b.op || 'move'), state: STATE_OK.has(b.state) ? b.state : 'partial', planHash: String(b.planHash || ''),
      title: String(b.title || 'Earlier change'), undoOf, rootId, createdAt: Number(b.createdAt) || now(),
      appliedAt: b.appliedAt == null ? null : (Number(b.appliedAt) || null), planSkipped: Number(b.counts && b.counts.planSkipped) || 0 }, opList);
    if (b.counts && b.counts.purged) setCountsFlag(b.id, 'purged', true);
    recount(b.id);
    return true;
  }

  /**
   * A batch that lost its root in an index rebuild (db.js forgetIndexIds) is re-attached to the root whose
   * `_Sift Trash/journal/` holds its file; a dedupe op's kept file gets that root back when it was in the same root.
   */
  function adopt(batchId, rootId) {
    jdb.tx(() => {
      jdb.run('UPDATE batches SET root_id = ? WHERE id = ? AND root_id IS NULL', [rootId, batchId]);
      for (const r of jdb.all('SELECT seq, pre_json FROM ops WHERE batch_id = ?', [batchId])) {
        const pre = parse(r.pre_json, {});
        if (!pre || !pre.keep || typeof pre.keep !== 'object') continue;
        jdb.run('UPDATE ops SET pre_json = ? WHERE batch_id = ? AND seq = ?', [JSON.stringify(importPre(pre, rootId)), batchId, r.seq]);
      }
    });
    return true;
  }

  return { batchRow, ops, insertBatch, setIntent, setMade, setDone, setOpState, recount, setBatchState, setCountsFlag, toBatch,
    list, applying, prune, exportDoc, importDoc, undoneBy };
}
