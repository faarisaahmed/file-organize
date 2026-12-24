// The browser engine's single writer (docs/SPEC.md §6.6, §6.7, §7.2, §7.3). Owner: P07.
//
// Two halves:
//   createRepo(env)   synchronous index helpers, a port of mac/sift/db/repo.py: upsertFile, setDoc, setSegments,
//                     setLabels, setFlags (the ONLY writer of derived values, through core/derive.js), enqueue,
//                     sizeCollisions, markMissing, deleteFiles, moveFileRow, tags/favorites/saved/settings helpers,
//                     and applyResult (StageResult -> rows, task state, the "who enqueues what" rule of §6.7).
//   createWriter(o)   the adaptive write queue: jobs run inside one transaction each batch (SAVEPOINT per job, so a
//                     failing job rolls back alone); <= web.writer.idleRows jobs when the user has not searched for
//                     web.writer.userIdleMs, else <= activeRows jobs or activeMs; before every transaction it yields
//                     while searches are pending (§7.3: a 1,000-row transaction would block a search ~1.5 s).
//
// Text offsets (§6.9): StageResult segments from JS stages carry UTF-16 offsets into the doc column they belong to
// (or, for 'symbol' rows, doc.content); applyResult converts them to code points before inserting. A stage that
// already computed code points sets `offsets: 'cp'` on its StageResult. SPEC-GAP (recorded in docs/progress/P07.md).
//
// v2 (W1-ENGINE, docs/V2-PLAN.md §5.3, §7.1, §7.6):
//   - StageResult.embeddings [{col, charStart, charEnd (code points), model, vec: float16 LE bytes}] replace every
//     `embeddings` row of that file + model; `embeddingModel` (string) names the model to replace even when the list
//     is empty (a file whose text went away loses its vectors). Private files never keep vectors (setFlags).
//   - when a result (or setDoc) changes a file's content, ocr or transcript text, the 'embed' stage is queued again
//     (when it is registered and not a stub), whatever its applies() says; backfillEmbed() queues it for files indexed
//     before a real embed stage existed (the leader runs it at start).
//   - a stage whose declared primary model is not in this engine's catalogue (env.isModelOffered(id) === false) is
//     queued blocked as 'unavailable:<stage>', never 'needs_model:<id>': nothing can download it (dead end D1).
//
// v2 (W3-MAC, V2-PLAN §8): FTS write coalescing, the same as mac/sift/db/repo.py. An UPDATE of doc_text runs a trigger
// that removes and re-adds the whole row in both FTS tables: its cost is the size of the file's text, not of the change.
// setFlags(db, id, doc) takes the stage-owned columns about to be written, derives from the new text first and writes
// the columns that really differ, title and labels included, in ONE statement (none when nothing differs). applyResult
// writes segments and labels with {flags: false} and calls setFlags once. The final rows are the same as before.
import { ERR, SiftError } from '../contract.js';
import { utf16ToCp } from '../core/cp.js';
import { primaryModelOf } from './ml/models.js';

export const DOC_COLUMNS = Object.freeze(['name', 'title', 'tags', 'labels', 'path', 'symbols', 'meta', 'content', 'ocr', 'transcript']);
const DERIVED_DOC = new Set(['title', 'labels', 'tags']);
const STAGE_DOC = new Set(['name', 'path', 'symbols', 'meta', 'content', 'ocr', 'transcript']);
export const SEGMENT_COLS = Object.freeze(['content', 'ocr', 'transcript', 'symbol']);
export const FILE_WHITELIST = Object.freeze(['kind', 'mime', 'lang', 'ctime', 'taken_at', 'duration', 'width', 'height',
  'pages', 'gps', 'embedded_title', 'camera', 'audio_tags', 'audio_track', 'subtitles', 'content_hash', 'quick_hash']);
const LABEL_SOURCES = new Set(['vision', 'mobileclip', 'rule']);
const EMBED_TEXT = Object.freeze(['content', 'ocr', 'transcript']);   // a change re-queues the embed stage
export const EMBED_STAGE = 'embed';
const TAG_BAD = /["\x00-\x1f\x7f]/;
const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const NO_RETRY = new Set(['E_ENCRYPTED', 'E_CORRUPT', 'E_UNSUPPORTED_FORMAT', 'E_CODEC', 'E_TOO_LARGE', 'E_DATALESS',
  'E_UNSUPPORTED', 'E_PERMISSION']);
/** Task states (§7.2). */
export const T = Object.freeze({ QUEUED: 0, RUNNING: 1, DONE: 2, FAILED: 3, SKIPPED: 4, BLOCKED: 5 });

const qs = (n) => new Array(n).fill('?').join(', ');
const nfc = (s) => String(s).normalize('NFC');
const stripMarkers = (s) => (typeof s === 'string' ? s.replace(/[\x02\x03]/g, '') : s);

export function folderOf(path) {
  const i = path.lastIndexOf('/');
  const d = i > 0 ? path.slice(0, i) : '';
  return d || '/';
}
export function relFolder(rel) {
  const i = rel.lastIndexOf('/');
  return i >= 0 ? rel.slice(0, i) : '';
}
export function baseName(rel) {
  const i = rel.lastIndexOf('/');
  return i >= 0 ? rel.slice(i + 1) : rel;
}

/** Convert UTF-16 offsets of `segs` into code points of `text` (§6.9). */
export function segmentsToCp(segs, text) {
  if (!segs || !segs.length) return segs || [];
  const s = String(text || '');
  if (!/[\uD800-\uDFFF]/.test(s)) return segs;
  return segs.map((g) => ({ ...g, char_start: utf16ToCp(s, Number(g.char_start)), char_end: utf16ToCp(s, Number(g.char_end)) }));
}

/** A thrown stage error -> the StageResult.error shape. */
export function errorOf(e) {
  const code = (e && typeof e.code === 'string' && e.code.startsWith('E_')) ? e.code : (e && e.name === 'AbortError' ? ERR.TIMEOUT : ERR.INTERNAL);
  return { code, message: String((e && e.message) || code).slice(0, 300), retry: !NO_RETRY.has(code) };
}

/** The bytes of a StageResult embedding vector (Uint8Array, ArrayBuffer or a typed-array view), or null. */
export function vecBytes(v) {
  if (v instanceof Uint8Array) return v;
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  return null;
}

/**
 * @param {{deps:{derive:Function, nameText:Function, pathText:Function, nameKey:Function, bestDate:Function},
 *   shared:object, tz?:string, now?:()=>number, stages?:object[], isModelReady?:(id)=>boolean,
 *   isModelOffered?:(id)=>boolean|null, isRootLive?:(rootId)=>boolean, onUserData?:()=>void}} env
 */
export function createRepo(env) {
  const { deps, shared } = env;
  const now = env.now || (() => Date.now() / 1000);
  const C = (path, dflt) => {
    let cur = shared.constants;
    for (const p of path.split('.')) { if (cur == null || !(p in cur)) return dflt; cur = cur[p]; }
    return cur;
  };
  const versions = () => C('stageVersions', {});
  /** change accumulator for the debounced `library` event */
  const changes = { added: new Set(), changed: new Set(), removed: new Set(), docs: 0 };
  const touch = (kind, id) => { changes[kind].add(id); };
  const userData = () => { if (env.onUserData) env.onUserData(); };

  function writeDoc(db, fileId, cols) {
    const names = Object.keys(cols);
    db.run(`INSERT INTO doc_text(file_id, ${names.join(', ')}) VALUES (?, ${qs(names.length)}) ` +
      `ON CONFLICT(file_id) DO UPDATE SET ${names.map((n) => `${n} = excluded.${n}`).join(', ')}`,
    [fileId, ...names.map((n) => cols[n])]);
  }

  function nameDoc(name, rel) {
    return { name: deps.nameText(name), path: deps.pathText(relFolder(rel)) };
  }

  // ------------------------------------------------------------------ files
  const UPSERT_COLS = ['root_id', 'rel_path', 'path', 'name', 'ext', 'kind', 'mime', 'lang', 'size', 'mtime', 'ctime',
    'taken_at', 'inode', 'quick_hash', 'content_hash', 'duration', 'width', 'height', 'pages', 'gps', 'embedded_title',
    'camera', 'audio_tags', 'audio_track', 'subtitles', 'favorite', 'last_opened', 'sensitivity', 'status', 'error',
    'missing_since', 'indexed_at'];

  /** Insert or update a files row keyed by (root_id, rel_path); writes doc_text.name/path and calls setFlags. */
  function upsertFile(db, rec) {
    if (rec.root_id == null || rec.rel_path == null) throw new SiftError(ERR.BAD_REQUEST, 'upsertFile needs root_id and rel_path');
    const relPath = nfc(rec.rel_path);
    const row = db.get('SELECT id, name, rel_path, size FROM files WHERE root_id = ? AND rel_path = ?', [rec.root_id, relPath]);
    const cols = {};
    for (const k of UPSERT_COLS) if (k in rec) cols[k] = rec[k];
    cols.rel_path = relPath;
    if ('path' in cols) { cols.path = nfc(cols.path); cols.folder = folderOf(cols.path); }
    if ('name' in cols) { cols.name = nfc(cols.name); cols.name_key = deps.nameKey(cols.name); }
    let id;
    if (!row) {
      for (const k of ['path', 'name', 'kind', 'mtime']) if (!(k in cols)) throw new SiftError(ERR.BAD_REQUEST, `upsertFile needs ${k} for a new row`);
      if (!('ext' in cols)) cols.ext = '';
      cols.first_seen = rec.first_seen ?? now();
      cols.best_date = deps.bestDate(cols);
      const names = Object.keys(cols);
      id = db.run(`INSERT INTO files(${names.join(', ')}) VALUES (${qs(names.length)})`, names.map((n) => cols[n])).lastId;
      touch('added', id);
    } else {
      id = row.id;
      const upd = Object.keys(cols).filter((k) => k !== 'root_id' && k !== 'rel_path');
      if (upd.length) db.run(`UPDATE files SET ${upd.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, [...upd.map((k) => cols[k]), id]);
      touch('changed', id);
    }
    const f = db.get('SELECT name, rel_path FROM files WHERE id = ?', [id]);
    setFlags(db, id, !row || row.name !== f.name || row.rel_path !== f.rel_path ? nameDoc(f.name, f.rel_path) : null);
    return id;
  }

  /** Stage columns as they are stored: null -> '', without the snippet markers. Unknown and derived columns are left out. */
  function cleanDoc(doc) {
    const clean = {};
    for (const [k, v] of Object.entries(doc || {})) if (STAGE_DOC.has(k)) clean[k] = stripMarkers(v == null ? '' : String(v));
    return clean;
  }

  /** Did setFlags change text the vectors are made of? */
  const embedTextChanged = (written) => EMBED_TEXT.some((k) => written.has(k));

  /** Stage-owned doc_text columns only; never title/labels/tags (derived). */
  function setDoc(db, fileId, cols) {
    const keys = Object.keys(cols || {});
    for (const k of keys) {
      if (DERIVED_DOC.has(k)) throw new Error(`setDoc may not write derived column ${k}`);
      if (!STAGE_DOC.has(k)) throw new Error(`unknown doc_text column ${k}`);
    }
    if (!keys.length) return;
    if (embedTextChanged(setFlags(db, fileId, cleanDoc(cols)))) enqueueEmbed(db, fileId);
  }

  /** Replace the meaning vectors of one file (StageResult.embeddings, §7.1). Returns the rows written. */
  function setEmbeddings(db, fileId, list, model = null) {
    const rows = Array.isArray(list) ? list : [];
    const models = new Set();
    if (typeof model === 'string' && model) models.add(model);
    for (const e of rows) if (e && typeof e.model === 'string' && e.model) models.add(e.model);
    for (const m of models) db.run('DELETE FROM embeddings WHERE file_id = ? AND model = ?', [fileId, m]);
    let n = 0;
    for (const e of rows) {
      const vec = e ? vecBytes(e.vec) : null;
      if (!vec || !vec.byteLength || vec.byteLength % 2 || typeof e.col !== 'string' || !e.col || typeof e.model !== 'string' || !e.model) continue;
      const cs = Math.max(0, Math.trunc(Number(e.charStart) || 0));
      const ce = Math.max(cs, Math.trunc(Number(e.charEnd) || 0));
      db.run('INSERT INTO embeddings(file_id, col, char_start, char_end, model, vec) VALUES (?, ?, ?, ?, ?, ?)',
        [fileId, e.col, cs, ce, e.model, vec.slice()]);
      n++;
    }
    return n;
  }

  function setSegments(db, fileId, col, segs, { flags = true } = {}) {
    if (!SEGMENT_COLS.includes(col)) throw new Error(`unknown segment col ${col}`);
    db.run('DELETE FROM segments WHERE file_id = ? AND col = ?', [fileId, col]);
    for (const s of segs || []) {
      let box = s.box;
      if (Array.isArray(box)) box = JSON.stringify(box.map((x) => Math.round(Number(x) * 1e6) / 1e6));
      db.run('INSERT OR REPLACE INTO segments(file_id, col, char_start, char_end, t_start, t_end, page, line, box, symbol) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [fileId, col, Math.trunc(Number(s.char_start)), Math.trunc(Number(s.char_end)), s.t_start ?? null, s.t_end ?? null,
        s.page ?? null, s.line ?? null, box ?? null, s.symbol ?? null]);
    }
    if (flags) setFlags(db, fileId);
  }

  /** Replace `source`'s labels (top labels.maxPerFile); keeps dismissed rows. */
  function setLabels(db, fileId, labels, source, { flags = true } = {}) {
    if (!LABEL_SOURCES.has(source)) throw new Error(`unknown label source ${source}`);
    const maxN = Number(C('labels.maxPerFile', 8));
    db.run('DELETE FROM file_labels WHERE file_id = ? AND source = ? AND dismissed = 0', [fileId, source]);
    const best = new Map();
    for (const l of labels || []) {
      const lab = String(l.label);
      best.set(lab, Math.max(best.get(lab) ?? 0, Number(l.confidence)));
    }
    const top = [...best.entries()].sort((a, b) => (b[1] - a[1]) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).slice(0, maxN);
    for (const [lab, conf] of top) {
      db.run('INSERT INTO file_labels(file_id, label, confidence, source, dismissed) VALUES (?, ?, ?, ?, 0) ' +
        'ON CONFLICT(file_id, label) DO UPDATE SET confidence = excluded.confidence, source = excluded.source', [fileId, lab, conf, source]);
    }
    if (flags) setFlags(db, fileId);
  }

  /** What core/derive.js needs. `text`: the file's {content, ocr, transcript} when the caller already has them. */
  function deriveInputs(db, fileId, text = null) {
    const f = db.get('SELECT * FROM files WHERE id = ?', [fileId]);
    if (!f) return null;
    const doc = text || db.get('SELECT content, ocr, transcript FROM doc_text WHERE file_id = ?', [fileId])
      || { content: '', ocr: '', transcript: '' };
    const segs = {};
    for (const s of db.all("SELECT col, char_start, char_end, t_start, t_end, page, line, box, symbol FROM segments " +
      "WHERE file_id = ? AND col IN ('ocr', 'symbol') ORDER BY col, char_start", [fileId])) {
      (segs[s.col] ||= []).push(s);
    }
    const labels = db.all('SELECT label, confidence, source, dismissed FROM file_labels WHERE file_id = ?', [fileId]);
    f.speech_done = Boolean(db.get("SELECT 1 AS x FROM tasks WHERE file_id = ? AND stage = 'speech' AND state = 2", [fileId]));
    return { f, doc, segs, labels };
  }

  const FILE_DERIVED = ['best_date', 'has_text', 'has_ocr', 'has_speech', 'cats', 'junk_name', 'smart_title'];

  /**
   * Recompute every derived value of one file (pure part: core/derive.js) and write it together with `doc`, the
   * stage-owned doc_text columns to set now (already clean): the files row when a derived value differs, and doc_text in
   * one statement holding only the columns that differ. Returns the set of doc_text columns written.
   */
  function setFlags(db, fileId, doc = null) {
    const own = doc || {};
    const names = [...new Set([...EMBED_TEXT, 'title', 'labels', ...Object.keys(own)])];
    const cur = db.get(`SELECT ${names.join(', ')} FROM doc_text WHERE file_id = ?`, [fileId]);
    const text = Object.fromEntries(EMBED_TEXT.map((c) => [c, own[c] ?? (cur ? cur[c] : '')]));
    const inp = deriveInputs(db, fileId, text);
    if (!inp) return new Set();
    const { f, segs, labels } = inp;
    // a private (names-only) file keeps no meaning vectors, whoever made it private (§7.7, fs.js rule changes)
    if (Number(f.sensitivity)) db.run('DELETE FROM embeddings WHERE file_id = ?', [fileId]);
    const o = deps.derive(f, text, segs, labels, shared, env.tz);
    const derived = FILE_DERIVED.map((k) => o[k] ?? null);
    if (FILE_DERIVED.some((k, i) => f[k] !== derived[i])) {
      db.run(`UPDATE files SET ${FILE_DERIVED.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, [...derived, fileId]);
    }
    const next = { ...own, title: o.doc_title, labels: o.doc_labels };
    if (!cur) {
      const all = { ...nameDoc(f.name, f.rel_path), ...next };
      writeDoc(db, fileId, all);
      changes.docs++;
      return new Set(Object.keys(all));
    }
    const diff = Object.keys(next).filter((k) => cur[k] !== next[k]);
    if (diff.length) {
      db.run(`UPDATE doc_text SET ${diff.map((k) => `${k} = ?`).join(', ')} WHERE file_id = ?`, [...diff.map((k) => next[k]), fileId]);
      changes.docs++;
    }
    return new Set(diff);
  }

  /**
   * stage -> priority. New rows queued (or blocked with blocked[stage]). Existing rows: reset when `reset` or the
   * stage version changed; else a queued/blocked row gets the lower priority and new args. (repo.enqueue)
   */
  function enqueue(db, fileId, stages, args = null, { reset = false, blocked = null } = {}) {
    const f = db.get('SELECT best_date FROM files WHERE id = ?', [fileId]);
    if (!f) return;
    const v = versions();
    const t = now();
    const r = reset ? 1 : 0;
    for (const [stage, prio] of Object.entries(stages)) {
      const a = args && args[stage] != null ? JSON.stringify(sortKeys(args[stage])) : null;
      const isBlocked = blocked && blocked[stage];
      db.run(
        'INSERT INTO tasks(file_id, stage, state, priority, args, version, attempts, not_before, cost, sort_key, error, updated_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?, 0, 0, 1, ?, ?, ?) ON CONFLICT(file_id, stage) DO UPDATE SET ' +
        'state = CASE WHEN ? OR tasks.version <> excluded.version THEN excluded.state ELSE tasks.state END, ' +
        'priority = CASE WHEN ? OR tasks.version <> excluded.version THEN excluded.priority ' +
        '  WHEN tasks.state IN (0, 5) THEN min(tasks.priority, excluded.priority) ELSE tasks.priority END, ' +
        'args = CASE WHEN ? OR tasks.version <> excluded.version OR tasks.state IN (0, 5) THEN coalesce(excluded.args, tasks.args) ELSE tasks.args END, ' +
        'attempts = CASE WHEN ? OR tasks.version <> excluded.version THEN 0 ELSE tasks.attempts END, ' +
        'not_before = CASE WHEN ? OR tasks.version <> excluded.version THEN 0 ELSE tasks.not_before END, ' +
        'error = CASE WHEN ? OR tasks.version <> excluded.version THEN excluded.error ELSE tasks.error END, ' +
        'version = excluded.version, sort_key = excluded.sort_key, updated_at = excluded.updated_at',
        [fileId, stage, isBlocked ? T.BLOCKED : T.QUEUED, Math.trunc(prio), a, Number(v[stage] ?? 1), -Number(f.best_date || 0),
          isBlocked || null, t, r, r, r, r, r, r]);
    }
  }

  function sizeCollisions(db, fileId) {
    return db.all("SELECT o.id FROM files o JOIN files f ON f.id = ? WHERE o.size = f.size AND o.size > 0 AND o.id <> f.id " +
      "AND o.status = 'ok' AND o.content_hash IS NULL ORDER BY o.id", [fileId]).map((r) => r.id);
  }

  /** §6.7: hash is enqueued by the writer for the file and every size collision without a done hash task. */
  function enqueueHashes(db, fileId) {
    const f = db.get('SELECT id, size, sensitivity, status FROM files WHERE id = ?', [fileId]);
    if (!f || !(f.size > 0) || f.status !== 'ok') return 0;
    const others = sizeCollisions(db, fileId);
    if (!others.length) return 0;
    const prio = Number(C('priorities.hashLabels', 3));
    let n = 0;
    for (const id of [fileId, ...others]) {
      const row = db.get('SELECT f.sensitivity, t.state FROM files f LEFT JOIN tasks t ON t.file_id = f.id AND t.stage = ? WHERE f.id = ?', ['hash', id]);
      if (!row || row.sensitivity || row.state === T.DONE || row.state === T.RUNNING || row.state === T.SKIPPED) continue;
      enqueue(db, id, { hash: prio });
      n++;
    }
    return n;
  }

  function markMissing(db, ids, at) {
    ids = [...ids];
    for (let i = 0; i < ids.length; i += 500) {
      const part = ids.slice(i, i + 500);
      db.run(`UPDATE files SET status = 'missing', missing_since = coalesce(missing_since, ?) WHERE id IN (${qs(part.length)})`, [at, ...part]);
      for (const id of part) touch('removed', id);
    }
  }

  function deleteFiles(db, ids) {
    ids = [...ids];
    for (let i = 0; i < ids.length; i += 500) {
      const part = ids.slice(i, i + 500);
      db.run(`DELETE FROM files WHERE id IN (${qs(part.length)})`, part);
      for (const id of part) touch('removed', id);
    }
    if (env.onDeleted && ids.length) env.onDeleted(ids);
  }

  function moveFileRow(db, fileId, rootId, relPath, path, status = 'ok') {
    relPath = nfc(relPath);
    const name = baseName(relPath);
    db.run("UPDATE files SET root_id = ?, rel_path = ?, path = ?, folder = ?, name = ?, name_key = ?, status = ?, " +
      "missing_since = CASE WHEN ? = 'ok' THEN NULL ELSE missing_since END WHERE id = ?",
    [rootId, relPath, nfc(path), folderOf(nfc(path)), name, deps.nameKey(name), status, status, fileId]);
    setFlags(db, fileId, nameDoc(name, relPath));
    touch('changed', fileId);
  }

  function fileRow(db, id) {
    const r = db.get('SELECT f.*, r.kind AS root_kind, r.name AS root_name FROM files f JOIN roots r ON r.id = f.root_id WHERE f.id = ?', [id]);
    if (!r) throw new SiftError(ERR.NOT_FOUND, 'no such file', { id });
    return r;
  }

  // ------------------------------------------------------------------ stage results (§6.7)
  /** Why stage `s` cannot run for file `f` now (needs_redrop, unavailable:<stage>, needs_model:<id>), or null. */
  function blockFor(s, f) {
    if (f.root_kind === 'snapshot' && env.isRootLive && !env.isRootLive(f.root_id)) return 'needs_redrop';
    const primary = primaryModelOf(s);
    if (primary && env.isModelOffered) {
      let offered = null;
      try { offered = env.isModelOffered(primary); } catch { offered = null; }
      if (offered === false) return `unavailable:${s.name}`;
    }
    if (s.needsModel && !(env.isModelReady && env.isModelReady(s.needsModel))) return `needs_model:${s.needsModel}`;
    return null;
  }

  /** Can stage `s` be enqueued for file `f` now? Returns null (no), {blocked:reason} or {queued:true}. */
  function ruleFor(s, f, taskStates) {
    if (taskStates.has(s.name)) return null;
    for (const req of s.requires || []) {
      const st = taskStates.get(req);
      if (st !== T.DONE && st !== T.SKIPPED) return null;
    }
    let ok = false;
    try { ok = Boolean(s.applies(f)); } catch { ok = false; }
    if (!ok) return null;
    const blocked = blockFor(s, f);
    return blocked ? { blocked } : { queued: true };
  }

  /** The registered, real embed stage, or null. A stub (`stub: true`, W1) is never queued: v1 work exactly. */
  function embedStage() {
    const s = (env.stages || []).find((x) => x && x.name === EMBED_STAGE);
    return s && !s.stub ? s : null;
  }

  /**
   * The file's text changed: queue the embed stage again (when registered and not a stub; never for private or gone
   * files). A finished, failed or running row is reset (a running result is then dropped as stale); a queued row stays
   * queued.
   */
  function enqueueEmbed(db, fileId) {
    const s = embedStage();
    if (!s) return false;
    let f;
    try { f = fileRow(db, fileId); } catch { return false; }
    if ((f.status !== 'ok' && f.status !== 'offline') || Number(f.sensitivity)) return false;
    const row = db.get('SELECT state FROM tasks WHERE file_id = ? AND stage = ?', [fileId, s.name]);
    const blocked = blockFor(s, f);
    let prio = s.priority;
    try { prio = s.priorityFor ? s.priorityFor(f) : s.priority; } catch { /* default */ }
    const reset = Boolean(row && row.state !== T.QUEUED && row.state !== T.BLOCKED);
    enqueue(db, fileId, { [s.name]: prio }, null, { reset, blocked: blocked ? { [s.name]: blocked } : null });
    if (row && row.state === T.QUEUED && blocked) {
      db.run('UPDATE tasks SET state = 5, error = ? WHERE file_id = ? AND stage = ? AND state = 0', [blocked, fileId, s.name]);
    }
    return true;
  }

  /**
   * Backfill (files indexed before the real embed stage existed): queue embed for up to `limit` files that are there,
   * not private and have no embed row yet. Returns how many were queued (0: done, or no real embed stage).
   */
  function backfillEmbed(db, limit = 500) {
    const s = embedStage();
    if (!s) return 0;
    const ids = db.all("SELECT f.id FROM files f WHERE f.status IN ('ok', 'offline') AND coalesce(f.sensitivity, 0) = 0 " +
      'AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.file_id = f.id AND t.stage = ?) ORDER BY f.id LIMIT ?',
    [s.name, Math.max(1, Math.trunc(Number(limit)) || 500)]).map((r) => r.id);
    let n = 0;
    for (const id of ids) if (enqueueEmbed(db, id)) n++;
    return n;
  }

  /**
   * §7.2, at start: done rows of a bumped stage version run again at P7. A version that changed the result for some types
   * of file only (constants.stageChanges: {<stage>: {<version>: {mimes, exts, drop}}}) reads just those: their rows of the
   * `drop` stages, which no longer apply, go, and every other done row gets the new number. Twin: apply.py requeue_versions.
   */
  function requeueVersions(db) {
    for (const [stage, ver] of Object.entries(versions())) {
      for (let v = 2; v <= Number(ver); v++) {
        const c = C(`stageChanges.${stage}.${v}`, null);
        if (!c) continue;
        const { mimes = [], exts = [], drop = [] } = c;
        const these = `SELECT id FROM files WHERE mime IN (${qs(mimes.length)}) OR (mime IS NULL AND ext IN (${qs(exts.length)}))`;
        const old = 'stage = ? AND state = 2 AND version = ?';
        db.run(`UPDATE tasks SET version = ? WHERE ${old} AND file_id NOT IN (${these})`, [v, stage, v - 1, ...mimes, ...exts]);
        for (const { file_id: id } of db.all(`SELECT file_id FROM tasks WHERE ${old} AND file_id IN (${these})`, [stage, v - 1, ...mimes, ...exts])) {
          for (const s of drop) db.run('DELETE FROM tasks WHERE file_id = ? AND stage = ?', [id, s]);
          if (!db.get('SELECT 1 AS x FROM tasks WHERE file_id = ? AND state = 3', [id])) db.run('UPDATE files SET error = NULL WHERE id = ? AND error IS NOT NULL', [id]);
        }
      }
      // done rows, and rows a stub skipped as 'not ready' (stages/embed.js until W2-MEANING), run again
      db.run("UPDATE tasks SET state = 0, priority = 7, attempts = 0, not_before = 0, error = NULL WHERE stage = ? " +
        "AND (state = 2 OR (state = 4 AND error = 'not ready')) AND version < ? " +
        'AND file_id IN (SELECT id FROM files WHERE coalesce(sensitivity, 0) = 0)', [stage, Number(ver)]);
    }
  }

  /** Rule 2 of §6.7: enqueue every applicable stage that has no task row yet. Returns the stages enqueued. */
  function enqueueApplicable(db, fileId) {
    const stages = env.stages || [];
    if (!stages.length) return [];
    let f;
    try { f = fileRow(db, fileId); } catch { return []; }
    if (f.status !== 'ok' && f.status !== 'offline') return [];
    if (f.sensitivity) return [];
    const taskStates = new Map(db.all('SELECT stage, state FROM tasks WHERE file_id = ?', [fileId]).map((r) => [r.stage, r.state]));
    const out = [];
    for (const s of stages) {
      if (s.name === 'hash') continue;
      const r = ruleFor(s, f, taskStates);
      if (!r) continue;
      let prio = s.priority;
      try { prio = s.priorityFor ? s.priorityFor(f) : s.priority; } catch { /* default */ }
      enqueue(db, fileId, { [s.name]: prio }, null, r.blocked ? { blocked: { [s.name]: r.blocked } } : {});
      taskStates.set(s.name, r.blocked ? T.BLOCKED : T.QUEUED);
      out.push(s.name);
    }
    return out;
  }

  /**
   * Apply one StageResult (or a thrown error) for (fileId, stage) in the current transaction. The result is dropped
   * when the task is no longer running (reset by a content change meanwhile, or the file is gone).
   * @returns {'done'|'skipped'|'retry'|'failed'|'blocked'|'dropped'}
   */
  function applyResult(db, fileId, stageName, result, { producer = null, version = null } = {}) {
    const task = db.get('SELECT state, attempts FROM tasks WHERE file_id = ? AND stage = ?', [fileId, stageName]);
    const file = db.get('SELECT id, kind, size FROM files WHERE id = ?', [fileId]);
    if (!task || !file || task.state !== T.RUNNING) return 'dropped';
    const t = now();
    const res = result || {};
    const ver = version ?? Number(versions()[stageName] ?? 1);
    if (res.blocked) {
      db.run('UPDATE tasks SET state = 5, error = ?, updated_at = ? WHERE file_id = ? AND stage = ?', [String(res.blocked), t, fileId, stageName]);
      return 'blocked';
    }
    if (res.error) {
      const err = res.error;
      const code = String(err.code || ERR.INTERNAL);
      const attempts = Number(task.attempts || 0) + 1;
      const maxA = Number(C('retry.maxAttempts', 3));
      if (err.retry && attempts < maxA) {
        const back = Number(C('retry.backoffBaseSec', 30)) * Math.pow(Number(C('retry.backoffFactor', 4)), attempts);
        db.run('UPDATE tasks SET state = 0, attempts = ?, not_before = ?, error = ?, updated_at = ? WHERE file_id = ? AND stage = ?',
          [attempts, t + back, code, t, fileId, stageName]);
        return 'retry';
      }
      db.run('UPDATE tasks SET state = 3, attempts = ?, error = ?, updated_at = ? WHERE file_id = ? AND stage = ?', [attempts, code, t, fileId, stageName]);
      db.run('UPDATE files SET error = ? WHERE id = ?', [code, fileId]);
      db.run('INSERT INTO activity(at, kind, file_id, data) VALUES (?, ?, ?, ?)', [t, 'stage_failed', fileId, JSON.stringify({ stage: stageName, code })]);
      touch('changed', fileId);
      return 'failed';
    }
    // 1. files whitelist, segments, labels, vectors; the doc columns go with the derived values, in setFlags below
    const cpMode = res.offsets === 'cp';
    let privateDrop = false;
    let write = null;                         // doc_text columns for setFlags
    const doc = res.doc ? { ...res.doc } : null;
    if (doc) {
      for (const k of ['content', 'symbols', 'meta', 'ocr', 'transcript']) {
        if (typeof doc[k] === 'string' && PRIVATE_KEY.test(doc[k])) privateDrop = true;
      }
    }
    if (privateDrop) {
      // §7.7: extracted text with a private key block keeps the file names-only
      db.run('UPDATE files SET sensitivity = 1 WHERE id = ?', [fileId]);
      write = { symbols: '', meta: '', content: '', ocr: '', transcript: '' };
      db.run("DELETE FROM segments WHERE file_id = ?", [fileId]);
      db.run('DELETE FROM embeddings WHERE file_id = ?', [fileId]);
      db.run("UPDATE tasks SET state = 4, error = 'private' WHERE file_id = ? AND state IN (0, 5)", [fileId]);
      db.run('INSERT INTO activity(at, kind, file_id, data) VALUES (?, ?, ?, ?)', [t, 'kept_private', fileId, '{}']);
    } else {
      if (res.files) {
        const cols = Object.keys(res.files).filter((k) => FILE_WHITELIST.includes(k));
        if (cols.length) {
          db.run(`UPDATE files SET ${cols.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`,
            [...cols.map((k) => { const v = res.files[k]; return typeof v === 'boolean' ? (v ? 1 : 0) : (v ?? null); }), fileId]);
        }
      }
      write = cleanDoc(doc);
      if (res.segments) {
        for (const [col, segs] of Object.entries(res.segments)) {
          if (!SEGMENT_COLS.includes(col)) continue;
          let rows = segs || [];
          if (!cpMode) {
            const textCol = col === 'symbol' ? 'content' : col;
            const text = doc && typeof doc[textCol] === 'string' ? doc[textCol]
              : write[textCol] ?? db.value(`SELECT ${textCol} FROM doc_text WHERE file_id = ?`, [fileId]);
            rows = segmentsToCp(rows, text);
          }
          setSegments(db, fileId, col, rows, { flags: false });
        }
      }
      if (Array.isArray(res.labels)) {
        // the result replaces its sources' labels: the labels stage always owns 'mobileclip', so labels: [] (a small
        // image, nothing above the threshold) clears what an earlier run wrote; dismissed rows stay (setLabels)
        const bySource = new Map();
        if (stageName === 'labels') bySource.set('mobileclip', []);
        for (const l of res.labels) {
          const src = l && LABEL_SOURCES.has(l.source) ? l.source : 'mobileclip';
          if (!bySource.has(src)) bySource.set(src, []);
          bySource.get(src).push(l);
        }
        for (const [src, ls] of bySource) setLabels(db, fileId, ls, src, { flags: false });
      }
      if (Array.isArray(res.embeddings) || typeof res.embeddingModel === 'string') {
        setEmbeddings(db, fileId, res.embeddings, res.embeddingModel);
      }
    }
    // task state
    const state = res.skip && !privateDrop ? T.SKIPPED : T.DONE;
    db.run('UPDATE tasks SET state = ?, error = ?, producer = ?, version = ?, updated_at = ? WHERE file_id = ? AND stage = ?',
      [state, res.skip && !privateDrop ? String(res.skip) : null, res.producer || producer, ver, t, fileId, stageName]);
    if (stageName === 'text') db.run('UPDATE files SET indexed_at = ? WHERE id = ?', [t, fileId]);
    if (res.skip === 'E_DATALESS') db.run("UPDATE files SET error = 'E_DATALESS' WHERE id = ?", [fileId]);
    else if (!db.get('SELECT 1 AS x FROM tasks WHERE file_id = ? AND state = 3', [fileId])) {
      db.run('UPDATE files SET error = NULL WHERE id = ? AND error IS NOT NULL', [fileId]);
    }
    // last, so it sees the new segments, labels and task states: one derive, at most one doc_text write
    const embedAgain = embedTextChanged(setFlags(db, fileId, write));
    // 2. the generic rule, 3. overrides
    if (!privateDrop) {
      enqueueApplicable(db, fileId);
      if (embedAgain && stageName !== EMBED_STAGE) enqueueEmbed(db, fileId);
      if (res.enqueue && Object.keys(res.enqueue).length) enqueue(db, fileId, res.enqueue, res.enqueue_args || null);
      if (res.files && 'content_hash' in res.files) { /* hash done: nothing else */ }
    }
    touch('changed', fileId);
    return state === T.DONE ? 'done' : 'skipped';
  }

  // ------------------------------------------------------------------ tags (§11.1)
  function validateTag(name) {
    if (typeof name !== 'string') throw new SiftError(ERR.BAD_REQUEST, 'tag names must be strings');
    const n = nfc(name.trim());
    const len = [...n].length;
    if (len < 1 || len > 40 || n.startsWith('#') || TAG_BAD.test(n)) {
      throw new SiftError(ERR.BAD_REQUEST, 'tags are 1-40 characters, without quotes or a leading #', { name });
    }
    return n;
  }

  function refreshDocTags(db, ids) {
    for (const fid of new Set(ids)) {
      const names = db.all('SELECT t.name FROM file_tags ft JOIN tags t ON t.id = ft.tag_id WHERE ft.file_id = ? ' +
        'ORDER BY ft.added_at, t.name COLLATE NOCASE', [fid]).map((r) => r.name).join(' ');
      db.run('UPDATE doc_text SET tags = ? WHERE file_id = ? AND tags <> ?', [names, fid, names]);
      touch('changed', fid);
    }
  }

  function tagId(db, name, create, t) {
    const r = db.get('SELECT id FROM tags WHERE name = ? COLLATE NOCASE', [name]);
    if (r) return r.id;
    if (!create) return null;
    return db.run('INSERT INTO tags(name, created_at) VALUES (?, ?)', [name, t]).lastId;
  }

  function tagFiles(db, ids, names, at) {
    const t = at ?? now();
    const clean = (names || []).map(validateTag);
    ids = (ids || []).map(Number);
    for (const n of clean) {
      const tid = tagId(db, n, true, t);
      for (const fid of ids) {
        db.run('INSERT OR IGNORE INTO file_tags(file_id, tag_id, added_at) SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM files WHERE id = ?)', [fid, tid, t, fid]);
      }
    }
    dropEmptyTags(db);                  // §11.1: unknown ids never leave a tag with no files behind
    refreshDocTags(db, ids);
    userData();
  }

  function dropEmptyTags(db) {
    db.run('DELETE FROM tags WHERE NOT EXISTS (SELECT 1 FROM file_tags ft WHERE ft.tag_id = tags.id)');
  }

  function untagFiles(db, ids, names) {
    ids = (ids || []).map(Number);
    for (const n of names || []) {
      const tid = tagId(db, nfc(String(n).trim()), false, 0);
      if (tid == null || !ids.length) continue;
      db.run(`DELETE FROM file_tags WHERE tag_id = ? AND file_id IN (${qs(ids.length)})`, [tid, ...ids]);
    }
    dropEmptyTags(db);
    refreshDocTags(db, ids);
    userData();
  }

  function listTags(db) {
    return db.all('SELECT t.id, t.name, count(ft.file_id) AS n FROM tags t LEFT JOIN file_tags ft ON ft.tag_id = t.id ' +
      'GROUP BY t.id ORDER BY t.name COLLATE NOCASE').map((r) => ({ id: r.id, name: r.name, count: r.n }));
  }

  function renameTag(db, oldName, newName) {
    const nn = validateTag(newName);
    const oid = tagId(db, nfc(String(oldName).trim()), false, 0);
    if (oid == null) throw new SiftError(ERR.NOT_FOUND, 'no such tag', { name: oldName });
    const files = db.all('SELECT file_id FROM file_tags WHERE tag_id = ?', [oid]).map((r) => r.file_id);
    const tid = tagId(db, nn, false, 0);
    if (tid == null || tid === oid) db.run('UPDATE tags SET name = ? WHERE id = ?', [nn, oid]);
    else {
      db.run('INSERT OR IGNORE INTO file_tags(file_id, tag_id, added_at) SELECT file_id, ?, added_at FROM file_tags WHERE tag_id = ?', [tid, oid]);
      db.run('DELETE FROM tags WHERE id = ?', [oid]);
    }
    refreshDocTags(db, files);
    userData();
  }

  function deleteTag(db, name) {
    const tid = tagId(db, nfc(String(name).trim()), false, 0);
    if (tid == null) return;
    const files = db.all('SELECT file_id FROM file_tags WHERE tag_id = ?', [tid]).map((r) => r.file_id);
    db.run('DELETE FROM tags WHERE id = ?', [tid]);
    refreshDocTags(db, files);
    userData();
  }

  function setFavorite(db, ids, on) {
    ids = (ids || []).map(Number);
    if (!ids.length) return;
    db.run(`UPDATE files SET favorite = ? WHERE id IN (${qs(ids.length)})`, [on ? 1 : 0, ...ids]);
    for (const id of ids) touch('changed', id);
    userData();
  }

  /** Add the tags, the star and the dismissed suggestions of file `src` to those of file `dst`. */
  function addUserData(db, src, dst) {
    const names = db.all('SELECT t.name FROM file_tags ft JOIN tags t ON t.id = ft.tag_id WHERE ft.file_id = ? ORDER BY ft.added_at, t.name', [src]).map((r) => r.name);
    if (names.length) tagFiles(db, [dst], names);
    if (db.get('SELECT 1 AS x FROM files WHERE id = ? AND favorite = 1', [src])) setFavorite(db, [dst], true);
    for (const r of db.all('SELECT label FROM file_labels WHERE file_id = ? AND dismissed = 1 ORDER BY label', [src])) dismissLabel(db, dst, r.label);
  }

  function dismissLabel(db, fileId, label) {
    const l = String(label);
    const ch = db.run('UPDATE file_labels SET dismissed = 1 WHERE file_id = ? AND label = ?', [fileId, l]).changes;
    if (!ch) db.run("INSERT OR IGNORE INTO file_labels(file_id, label, confidence, source, dismissed) VALUES (?, ?, 0, 'rule', 1)", [fileId, l]);
    setFlags(db, fileId);
    touch('changed', fileId);
    userData();
  }

  // ------------------------------------------------------------------ saved searches
  function savedName(name) {
    if (typeof name !== 'string' || name.trim().length < 1 || name.trim().length > 80) {
      throw new SiftError(ERR.BAD_REQUEST, 'saved search names are 1-80 characters');
    }
    return nfc(name.trim());
  }
  function savedList(db) {
    return db.all('SELECT id, name, query, pinned FROM saved_searches ORDER BY created_at, id')
      .map((r) => ({ id: r.id, name: r.name, query: r.query, pinned: Boolean(r.pinned) }));
  }
  function savedCreate(db, name, query, at) {
    const n = savedName(name);
    if (typeof query !== 'string' || query.length > 2000) throw new SiftError(ERR.BAD_REQUEST, 'invalid query');
    if (db.get('SELECT 1 AS x FROM saved_searches WHERE name = ? COLLATE NOCASE', [n])) {
      throw new SiftError(ERR.CONFLICT, 'a saved search with that name exists', { name: n, reason: 'name_exists' });
    }
    const id = db.run('INSERT INTO saved_searches(name, query, pinned, created_at) VALUES (?, ?, 1, ?)', [n, query, at ?? now()]).lastId;
    userData();
    return id;
  }
  function savedRename(db, id, name) {
    const n = savedName(name);
    const r = db.get('SELECT id FROM saved_searches WHERE name = ? COLLATE NOCASE', [n]);
    if (r && r.id !== Number(id)) throw new SiftError(ERR.CONFLICT, 'a saved search with that name exists', { name: n, reason: 'name_exists' });
    if (!db.run('UPDATE saved_searches SET name = ? WHERE id = ?', [n, Number(id)]).changes) {
      throw new SiftError(ERR.NOT_FOUND, 'no such saved search', { id });
    }
    userData();
  }
  function savedDelete(db, id) {
    db.run('DELETE FROM saved_searches WHERE id = ?', [Number(id)]);
    userData();
  }

  // ------------------------------------------------------------------ settings / activity
  function getSetting(db, key, dflt = null) {
    const v = db.value('SELECT value FROM settings WHERE key = ?', [key]);
    if (v === undefined) return dflt;
    try { return JSON.parse(v); } catch { return dflt; }
  }
  function setSetting(db, key, value) {
    db.run('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [key, JSON.stringify(value)]);
    // entries waiting for their file are user data (§5.6): organize parks them here too, so the journal copy follows
    if (key === 'import.pending') userData();
  }
  function addActivity(db, kind, fileId, data, at) {
    return db.run('INSERT INTO activity(at, kind, file_id, data) VALUES (?, ?, ?, ?)', [at ?? now(), kind, fileId ?? null, JSON.stringify(data || {})]).lastId;
  }
  function pruneActivity(db, keep = 2000) {
    db.run('DELETE FROM activity WHERE id NOT IN (SELECT id FROM activity ORDER BY at DESC, id DESC LIMIT ?)', [keep]);
  }

  /** Take the accumulated changes (for the debounced `library` event). */
  function takeChanges() {
    const out = { added: [...changes.added], changed: [...changes.changed].filter((i) => !changes.added.has(i)), removed: [...changes.removed], docs: changes.docs };
    changes.added.clear(); changes.changed.clear(); changes.removed.clear(); changes.docs = 0;
    return out;
  }

  return { upsertFile, setDoc, setSegments, setLabels, setFlags, setEmbeddings, enqueueEmbed, backfillEmbed, requeueVersions, blockFor, deriveInputs,
    enqueue, enqueueHashes, enqueueApplicable,
    sizeCollisions, markMissing, deleteFiles, moveFileRow, fileRow, applyResult, validateTag, tagFiles, untagFiles,
    listTags, renameTag, deleteTag, setFavorite, addUserData, dismissLabel, savedList, savedCreate, savedRename, savedDelete,
    getSetting, setSetting, addActivity, pruneActivity, takeChanges, writeDoc, refreshDocTags, C };
}

function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])]));
  return v;
}

/**
 * The adaptive write queue (§7.3). Jobs are synchronous functions fn(db) -> value.
 * @param {{db:object, constants?:object, now?:()=>number, shouldYield?:()=>boolean, onCommit?:(n:number)=>void,
 *   setTimeout?:Function}} o
 */
export function createWriter(o) {
  const db = o.db;
  const w = (o.constants && o.constants.web && o.constants.web.writer) || { idleRows: 1000, activeRows: 100, activeMs: 150, userIdleMs: 5000 };
  const clock = () => Date.now();
  const urgentQ = [];
  const normalQ = [];
  let lastSearch = 0;
  let scheduled = false;
  let draining = false;
  let closed = false;
  let yields = 0;
  const idleWaiters = [];
  const stats = { transactions: 0, jobs: 0, lastBatch: 0, maxBatch: 0 };

  function schedule(delay = 0) {
    if (scheduled || closed) return;
    scheduled = true;
    setTimeout(drain, delay);
  }

  function noteSearch() { lastSearch = clock(); }
  function userIdle() { return clock() - lastSearch >= w.userIdleMs; }

  function drain() {
    scheduled = false;
    if (closed || draining) return;
    if (!urgentQ.length && !normalQ.length) { for (const f of idleWaiters.splice(0)) f(); return; }
    if (!urgentQ.length && o.shouldYield && o.shouldYield() && yields < 50) { yields++; schedule(0); return; }
    yields = 0;
    draining = true;
    const idle = userIdle();
    const maxRows = idle ? w.idleRows : w.activeRows;
    const deadline = idle ? Infinity : clock() + w.activeMs;
    const batch = [];
    let rows = 0;
    while ((urgentQ.length || normalQ.length) && rows < maxRows) {
      const job = urgentQ.length ? urgentQ.shift() : normalQ.shift();
      batch.push(job);
      rows += job.weight;
    }
    const results = [];
    let committed = false;
    try {
      if (db.readonly) throw new SiftError(ERR.READONLY_INDEX, 'This index was made by a newer version of Sift.');
      db.exec('BEGIN');
      db._depth = (db._depth || 0) + 1;
      for (let i = 0; i < batch.length; i++) {
        const job = batch[i];
        try {
          results.push({ ok: true, v: db.savepoint((d) => {
            const v = job.fn(d);
            if (v && typeof v.then === 'function') throw new SiftError(ERR.INTERNAL, 'writer jobs must be synchronous');
            return v;
          }) });
        } catch (e) { results.push({ ok: false, e }); }
        if (clock() > deadline && i < batch.length - 1) {
          // out of time: put the rest back at the head (they keep their order)
          const rest = batch.splice(i + 1);
          for (let j = rest.length - 1; j >= 0; j--) (rest[j].urgent ? urgentQ : normalQ).unshift(rest[j]);
          break;
        }
      }
      db._depth--;
      db.exec('COMMIT');
      committed = true;
    } catch (e) {
      if (db._depth > 0) db._depth--;
      try { db.exec('ROLLBACK'); } catch { /* none */ }
      const err = e instanceof SiftError ? e : new SiftError(e.code || ERR.INTERNAL, String(e.message || e));
      for (let i = 0; i < batch.length; i++) batch[i].reject(err);
      draining = false;
      if (urgentQ.length || normalQ.length) schedule(0);
      return;
    }
    draining = false;
    stats.transactions++;
    stats.jobs += batch.length;
    stats.lastBatch = batch.length;
    stats.maxBatch = Math.max(stats.maxBatch, batch.length);
    for (let i = 0; i < batch.length; i++) {
      const r = results[i];
      if (r.ok) batch[i].resolve(r.v); else batch[i].reject(r.e);
    }
    if (committed && o.onCommit) { try { o.onCommit(batch.length); } catch { /* listener */ } }
    if (urgentQ.length || normalQ.length) schedule(0);
    else for (const f of idleWaiters.splice(0)) f();
  }

  return {
    /** Queue fn(db) for the next transaction. urgent: user actions, head of the queue, committed at once. */
    submit(fn, { urgent = false, weight = 1 } = {}) {
      if (closed) return Promise.reject(new SiftError(ERR.CANCELLED, 'writer closed'));
      return new Promise((resolve, reject) => {
        const job = { fn, resolve, reject, urgent, weight: Math.max(1, weight) };
        (urgent ? urgentQ : normalQ).push(job);
        schedule(0);
      });
    },
    noteSearch,
    userIdle,
    /** Resolves when every queued job is committed. */
    flush() {
      if (!urgentQ.length && !normalQ.length && !draining) return Promise.resolve();
      return new Promise((r) => { idleWaiters.push(r); schedule(0); });
    },
    pending() { return urgentQ.length + normalQ.length; },
    stats,
    close() {
      closed = true;
      const err = new SiftError(ERR.CANCELLED, 'writer closed');
      for (const j of [...urgentQ.splice(0), ...normalQ.splice(0)]) j.reject(err);
      for (const f of idleWaiters.splice(0)) f();
    },
  };
}
