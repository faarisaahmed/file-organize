// Browser search: the leader's sqlite-wasm adapter for core/search_flow.js, supersession and FileDetail
// (docs/SPEC.md §6.1, §6.2, §8.2-§8.10). Owner: P07.
//
// search_flow is synchronous and the leader is one thread, so a running search can never be interrupted. What can
// be superseded is a search still WAITING: every search/facets call yields one macrotask before it starts, so newer
// requests already posted by the page are registered first; a call whose (method, channel) sequence number is no
// longer the newest then rejects E_SUPERSEDED without touching the database. db.check() compares it again between
// statements (§8.9). While a search waits, the writer holds back its next transaction (pending() > 0).
import { ERR, SiftError } from '../contract.js';
import { groupOf } from '../core/filetypes.js';

export const THUMB_KINDS = Object.freeze(['image', 'video', 'pdf', 'presentation', 'design']);
const DEEP = new Set(['ocr', 'speech', 'video', 'labels']);
const STATE_NAMES = ['queued', 'running', 'done', 'failed', 'skipped', 'blocked'];
const TEXT_COLS = new Set(['content', 'ocr', 'transcript']);

const macrotask = () => new Promise((r) => setTimeout(r, 0));

/** The synchronous adapter search_flow expects: all(sql, params) -> rows, check() throws when superseded. */
export function adapter(db, isCurrent) {
  return {
    all: (sql, params) => db.all(sql, params || []),
    check() { if (isCurrent && !isCurrent()) throw new SiftError(ERR.SUPERSEDED, 'a newer search started'); },
  };
}

/**
 * @param {{db:object, flow:{runSearch, runFacets, runHome, runMatches, runGetText}, deps?:object, shared:object,
 *   writer?:object, now?:()=>number, settings?:()=>object, categories?:{suggestTags, catNames}}} o
 */
export function createSearch(o) {
  const { db, flow, shared } = o;
  const now = o.now || (() => Date.now() / 1000);
  const latest = new Map();     // `${method}:${channel}` -> seq
  let waiting = 0;
  let seq = 0;

  async function superseding(method, channel, fn) {
    const key = `${method}:${channel || 'main'}`;
    const mine = ++seq;
    latest.set(key, mine);
    if (o.writer) o.writer.noteSearch();
    waiting++;
    try { await macrotask(); } finally { waiting--; }
    const isCurrent = () => latest.get(key) === mine;
    if (!isCurrent()) throw new SiftError(ERR.SUPERSEDED, 'a newer search started');
    const t0 = performance.now();
    const out = fn(adapter(db, isCurrent));
    if (out && typeof out === 'object' && 'tookMs' in out) out.tookMs = Math.round((performance.now() - t0) * 10) / 10;
    return out;
  }

  function checkQ(q) {
    if (q == null) return '';
    if (typeof q !== 'string') throw new SiftError(ERR.BAD_REQUEST, 'query must be a string');
    return q.length > 2000 ? q.slice(0, 2000) : q;
  }

  async function search(q, opts = {}) {
    const query = checkQ(q);
    const op = { ...(opts || {}) };
    if (op.mode && !['typing', 'submit'].includes(op.mode)) throw new SiftError(ERR.BAD_REQUEST, 'mode is typing or submit');
    if (op.sort && !['relevance', 'newest'].includes(op.sort)) throw new SiftError(ERR.BAD_REQUEST, 'sort is relevance or newest');
    // like the Mac (search/service.py _num_opt): any finite number, truncated; core/search_flow clamps it
    // (limit 1-200, offset >= 0, offset + limit <= the rank cap). Booleans, strings and NaN are refused.
    for (const k of ['offset', 'limit']) {
      if (op[k] == null) continue;
      if (typeof op[k] !== 'number' || !Number.isFinite(op[k]) || Math.abs(op[k]) > 1e12) throw new SiftError(ERR.BAD_REQUEST, `${k} must be a number`, { option: k });
      op[k] = Math.trunc(op[k]);
    }
    return superseding('search', op.channel, (a) => flow.runSearch(a, query, op, now(), shared));
  }

  async function facets(q, opts = {}) {
    const query = checkQ(q);
    return superseding('facets', (opts && opts.channel) || 'main', (a) => flow.runFacets(a, query, now(), shared, opts || {}));
  }

  async function home() {
    if (o.writer) o.writer.noteSearch();
    return flow.runHome(adapter(db), now(), shared, o.settings ? o.settings() : {});
  }

  async function matches(id, q, opts = {}) {
    const fid = Number(id);
    if (!Number.isInteger(fid)) throw new SiftError(ERR.BAD_REQUEST, 'id must be an integer');
    const limit = Math.max(1, Math.min(50, Number((opts && opts.limit) || shared.constants.search.matchesLimit || 5)));
    if (o.writer) o.writer.noteSearch();
    return flow.runMatches(adapter(db), fid, checkQ(q), limit, now(), shared);
  }

  async function getText(id, opts = {}) {
    const fid = Number(id);
    if (!Number.isInteger(fid)) throw new SiftError(ERR.BAD_REQUEST, 'id must be an integer');
    const col = (opts && opts.col) || 'content';
    if (!TEXT_COLS.has(col)) throw new SiftError(ERR.BAD_REQUEST, 'col is content, ocr or transcript');
    // §6.2: limit defaults to and is capped at 200,000 code points (Mac search/service.py get_text)
    const num = (v, dflt) => { const n = Math.trunc(Number(v)); return Number.isFinite(n) ? n : dflt; };
    const offset = Math.max(0, num(opts && opts.offset, 0));
    const limit = Math.max(0, Math.min(200000, num((opts && opts.limit) ?? 200000, 200000)));
    const q = opts && opts.q != null ? checkQ(opts.q) : null;
    return flow.runGetText(adapter(db), fid, col, offset, limit, q, now(), shared);
  }

  // ------------------------------------------------------------------ FileDetail (§6.1)
  function hitOf(f, pendingDeep) {
    return {
      id: f.id, rootId: f.root_id, name: f.name, smartTitle: f.smart_title ?? null, junkName: Boolean(f.junk_name),
      kind: f.kind, group: groupOf(f.kind, shared), ext: f.ext || '', lang: f.lang ?? null, folder: f.folder,
      relPath: f.rel_path, size: f.size, date: f.best_date, mtime: f.mtime, duration: f.duration ?? null,
      width: f.width ?? null, height: f.height ?? null, favorite: Boolean(f.favorite),
      status: f.status === 'missing' || f.status === 'offline' ? f.status : 'ok', error: f.error ?? null,
      pendingDeep: Boolean(pendingDeep), hasThumb: THUMB_KINDS.includes(f.kind) && !f.sensitivity,
      reason: null, moreReasons: 0, score: 0,
    };
  }

  /**
   * @param {number} id
   * @param {{available?:(row)=>{available:boolean, reason:string|null}}} [env]
   */
  function fileDetail(id, env = {}) {
    const fid = Number(id);
    const f = db.get('SELECT f.*, r.kind AS root_kind, r.name AS root_name, r.state AS root_state FROM files f JOIN roots r ON r.id = f.root_id WHERE f.id = ?', [fid]);
    if (!f) throw new SiftError(ERR.NOT_FOUND, 'no such file', { id });
    const tasks = db.all('SELECT stage, state FROM tasks WHERE file_id = ?', [fid]);
    const stages = {};
    let pendingDeep = false;
    for (const t of tasks) {
      stages[t.stage] = STATE_NAMES[t.state] || 'queued';
      if (DEEP.has(t.stage) && (t.state === 0 || t.state === 1 || t.state === 5)) pendingDeep = true;
    }
    const tags = db.all('SELECT t.name FROM file_tags ft JOIN tags t ON t.id = ft.tag_id WHERE ft.file_id = ? ORDER BY ft.added_at, t.name COLLATE NOCASE', [fid]).map((r) => r.name);
    const labelRows = db.all('SELECT label, confidence, source, dismissed FROM file_labels WHERE file_id = ? ORDER BY confidence DESC, label', [fid]);
    const minShow = Number(shared.constants.labels.minShowConfidence);
    const labels = labelRows.filter((l) => !l.dismissed && l.source !== 'rule' && l.confidence >= minShow)
      .map((l) => ({ label: l.label, confidence: l.confidence, source: l.source }));
    const dismissed = labelRows.filter((l) => l.dismissed).map((l) => l.label);
    let suggestedTags = [];
    let categories = [];
    if (o.categories) {
      const folderRows = db.all('SELECT t.name, count(DISTINCT ft.file_id) AS n FROM files o JOIN file_tags ft ON ft.file_id = o.id ' +
        "JOIN tags t ON t.id = ft.tag_id WHERE o.folder = ? AND o.id <> ? AND o.status = 'ok' GROUP BY t.id", [f.folder, fid]);
      const count = db.value("SELECT count(*) FROM files WHERE folder = ? AND id <> ? AND status = 'ok'", [f.folder, fid]) || 0;
      const folderTags = { count, tags: Object.fromEntries(folderRows.map((r) => [r.name, r.n])) };
      const file = { kind: f.kind, ext: f.ext, name: f.name, mime: f.mime, width: f.width, height: f.height, camera: f.camera,
        taken_at: f.taken_at, duration: f.duration, audio_tags: f.audio_tags, audio_track: f.audio_track, cats: f.cats };
      const active = labelRows.filter((l) => !l.dismissed).map((l) => ({ label: l.label, confidence: l.confidence }));
      try { suggestedTags = o.categories.suggestTags(file, active, tags, dismissed, folderTags, shared) || []; } catch { suggestedTags = []; }
      try { categories = o.categories.catNames(f.cats) || []; } catch { categories = []; }
    }
    const symbols = db.all("SELECT symbol, line FROM segments WHERE file_id = ? AND col = 'symbol' ORDER BY line, char_start", [fid])
      .filter((s) => s.symbol).map((s) => ({ name: s.symbol, line: s.line ?? 0 }));
    const duplicates = f.content_hash
      ? db.all("SELECT id, path FROM files WHERE content_hash = ? AND id <> ? AND status = 'ok' ORDER BY id", [f.content_hash, fid])
      : [];
    const ts = db.get('SELECT length(content) AS content, length(ocr) AS ocr, length(transcript) AS transcript FROM doc_text WHERE file_id = ?', [fid])
      || { content: 0, ocr: 0, transcript: 0 };
    const avail = env.available ? env.available(f) : { available: f.status === 'ok', reason: f.status === 'ok' ? null : f.status };
    return {
      ...hitOf(f, pendingDeep),
      path: f.path, mime: f.mime ?? null, ctime: f.ctime ?? null, takenAt: f.taken_at ?? null, pages: f.pages ?? null,
      gps: Boolean(f.gps), camera: f.camera ?? null, tags, labels, suggestedTags, symbols, categories, stages,
      duplicates: duplicates.map((d) => ({ id: d.id, path: d.path })), available: Boolean(avail.available),
      unavailableReason: avail.available ? null : (avail.reason || 'unavailable'),
      textStats: { content: ts.content || 0, ocr: ts.ocr || 0, transcript: ts.transcript || 0 },
    };
  }

  return { search, facets, home, matches, getText, fileDetail, hitOf, pending: () => waiting };
}
