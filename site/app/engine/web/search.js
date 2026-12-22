// Browser search: the leader's sqlite-wasm adapter for core/search_flow.js, supersession and FileDetail
// (docs/SPEC.md §6.1, §6.2, §8.2-§8.10). Owner: P07.
//
// search_flow is synchronous and the leader is one thread, so a running search can never be interrupted. What can
// be superseded is a search still WAITING: every search/facets call yields one macrotask before it starts, so newer
// requests already posted by the page are registered first; a call whose (method, channel) sequence number is no
// longer the newest then rejects E_SUPERSEDED without touching the database. db.check() compares it again between
// statements (§8.9). While a search waits, the writer holds back its next transaction (pending() > 0).
//
// v2 (W1-ENGINE, docs/V2-PLAN.md §7.3, §7.5): a submitted search (mode other than 'typing', sort relevance) with free
// text asks every provider whose capability is on (the semantic one also needs settings['search.meaning']) for
// candidates, in parallel, within constants.search.providerTimeoutMs; a provider that throws or is late contributes
// nothing. While a provider says it is cold() (its model still has to load: the first search of a session) it gets
// search.providerColdMs once, so that search does not come back without photos. The lists go to core/search_flow as `extra = {lists: [{kind: 'meaning'|'looks', items}]}` (the 6th argument
// of runSearch), which fuses them with the keyword results by RRF. Typing never calls a provider.
import { ERR, SORT_VALUES, SiftError } from '../contract.js';
import { groupOf } from '../core/filetypes.js';
import { cps, collapseWs } from '../core/identifiers.js';
import { compileQuery, parse } from '../core/query.js';
import { planCount, planFacets, planNames, planPage, planPending } from '../core/plan.js';
import { PROVIDER_KINDS } from './providers/index.js';

export const THUMB_KINDS = Object.freeze(['image', 'video', 'pdf', 'presentation', 'design']);
const DEEP = new Set(['ocr', 'speech', 'video', 'labels']);
const STATE_NAMES = ['queued', 'running', 'done', 'failed', 'skipped', 'blocked'];
const TEXT_COLS = new Set(['content', 'ocr', 'transcript']);

const macrotask = () => new Promise((r) => setTimeout(r, 0));
const MAX_CANDIDATES = 1000;
const HAS_WORD = /[\p{L}\p{N}]/u;
const OPERATORS = new Set(['OR', 'AND', 'NOT']);

/**
 * What a provider gets for query `q`: {terms, text, chips}. `text` is the free text (filter chips, negated words and
 * the OR/AND/NOT operators removed; quotes and brackets dropped), `terms` the positive plain words, `chips` the parsed
 * filters. Null when there is no free text (a filter-only query never calls a provider).
 */
export function providerQuery(q, now, shared) {
  let cq;
  try { cq = compileQuery(parse(q, now, { shared, prefixLast: false })); } catch { return null; }
  const a = cps(q || '');
  const drop = new Array(a.length).fill(false);
  for (const c of cq.chips || []) {
    const [s0, e0] = Array.isArray(c.span) ? c.span : [0, 0];
    for (let i = Math.max(0, s0); i < Math.min(a.length, e0); i++) drop[i] = true;
  }
  const kept = a.map((ch, i) => (drop[i] ? ' ' : ch)).join('').replace(/["()]/g, ' ');
  const words = collapseWs(kept).split(' ').filter((w) => w && !w.startsWith('-') && !OPERATORS.has(w));
  const text = words.join(' ');
  if (!HAS_WORD.test(text)) return null;
  return { terms: [...(cq.plainTerms || [])], text, chips: (cq.chips || []).map((c) => ({ ...c, span: Array.isArray(c.span) ? [...c.span] : c.span })) };
}

/** A provider's answer -> clean items [{id, score, col?, charStart?, charEnd?}] (at most MAX_CANDIDATES). */
export function cleanCandidates(items) {
  if (!Array.isArray(items)) return [];
  const out = [];
  const seen = new Set();
  for (const it of items) {
    if (!it || typeof it !== 'object') continue;
    const id = Number(it.id);
    const score = Number(it.score);
    if (!Number.isInteger(id) || seen.has(id) || !Number.isFinite(score)) continue;
    seen.add(id);
    const c = { id, score };
    if (typeof it.col === 'string' && it.col) c.col = it.col;
    if (Number.isInteger(Number(it.charStart)) && it.charStart != null) c.charStart = Number(it.charStart);
    if (Number.isInteger(Number(it.charEnd)) && it.charEnd != null) c.charEnd = Number(it.charEnd);
    out.push(c);
    if (out.length >= MAX_CANDIDATES) break;
  }
  return out;
}

/** Is provider `p` answering searches now (a capability flag on; the semantic one also needs search.meaning)? */
export function providerOn(p, settings = {}) {
  if (!p || typeof p.candidates !== 'function') return false;
  const caps = p.capabilities || {};
  if (!Object.values(caps).some((v) => v === true)) return false;
  if ((p.kind || PROVIDER_KINDS[p.name]) === 'meaning' && settings && settings['search.meaning'] === false) return false;
  return true;
}

const PENDING_SQL = planPending()[0];
const PENDING_TTL_MS = 2000;
const WARM_QUERY = 'the';
const WARM_AFTER_MS = 300;

/** The synchronous adapter search_flow expects: all(sql, params) -> rows, check() throws when superseded. `pending` ({at,
 * rows}) keeps the counts of waiting tasks for 2 s, as on the Mac (search/service.py): while a library is being read
 * they go through every waiting task. */
export function adapter(db, isCurrent, pending = null) {
  return {
    all(sql, params) {
      if (!pending || sql !== PENDING_SQL) return db.all(sql, params || []);
      const t = performance.now();
      if (!pending.rows || t - pending.at >= PENDING_TTL_MS) { pending.rows = db.all(sql, params || []); pending.at = t; }
      return pending.rows.map((r) => ({ ...r }));
    },
    check() { if (isCurrent && !isCurrent()) throw new SiftError(ERR.SUPERSEDED, 'a newer search started'); },
  };
}

/**
 * @param {{db:object, flow:{runSearch, runFacets, runHome, runMatches, runGetText}, deps?:object, shared:object,
 *   writer?:object, now?:()=>number, settings?:()=>object, categories?:{suggestTags, catNames},
 *   providers?:()=>object[], onProviderSearch?:(name:string, ms:number, n:number)=>void}} o
 */
export function createSearch(o) {
  const { db, flow, shared } = o;
  const now = o.now || (() => Date.now() / 1000);
  const latest = new Map();     // `${method}:${channel}` -> seq
  const pendingCache = { at: 0, rows: null };
  let waiting = 0;
  let seq = 0;
  const tooCold = new WeakSet();     // providers that used up their cold budget: a model that never loads holds one search

  const isCold = (p) => { try { return typeof p.cold === 'function' && !tooCold.has(p) && p.cold() === true; } catch { return false; } };

  async function superseding(method, channel, fn, before = null) {
    const key = `${method}:${channel || 'main'}`;
    const mine = ++seq;
    latest.set(key, mine);
    if (o.writer) o.writer.noteSearch();
    waiting++;
    try { await macrotask(); } finally { waiting--; }
    const isCurrent = () => latest.get(key) === mine;
    if (!isCurrent()) throw new SiftError(ERR.SUPERSEDED, 'a newer search started');
    let pre = null;
    if (before) {
      // asynchronous part (provider candidates): the writer is not held back meanwhile; a newer search wins after it
      pre = await before();
      if (!isCurrent()) throw new SiftError(ERR.SUPERSEDED, 'a newer search started');
    }
    const t0 = performance.now();
    const out = fn(adapter(db, isCurrent, pendingCache), pre);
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
    if (op.sort && !SORT_VALUES.includes(op.sort)) throw new SiftError(ERR.BAD_REQUEST, `sort is one of ${SORT_VALUES.join(', ')}`);
    // like the Mac (search/service.py _num_opt): any finite number, truncated; core/search_flow clamps it
    // (limit 1-200, offset >= 0, offset + limit <= the rank cap). Booleans, strings and NaN are refused.
    for (const k of ['offset', 'limit']) {
      if (op[k] == null) continue;
      if (typeof op[k] !== 'number' || !Number.isFinite(op[k]) || Math.abs(op[k]) > 1e12) throw new SiftError(ERR.BAD_REQUEST, `${k} must be a number`, { option: k });
      op[k] = Math.trunc(op[k]);
    }
    const wantExtra = op.mode !== 'typing' && (op.sort || 'relevance') === 'relevance' && activeProviders().length > 0;
    const before = wantExtra ? () => gather(query) : null;
    return superseding('search', op.channel, (a, extra) => (extra
      ? flow.runSearch(a, query, op, now(), shared, extra)
      : flow.runSearch(a, query, op, now(), shared)), before);
  }

  function activeProviders() {
    let list = [];
    try { list = (o.providers ? o.providers() : []) || []; } catch { list = []; }
    const st = o.settings ? (o.settings() || {}) : {};
    return list.filter((p) => providerOn(p, st));
  }

  /** {lists} from every active provider (in parallel, within the time budget), or null when none answered. */
  async function gather(query) {
    const active = activeProviders();
    if (!active.length) return null;
    const info = providerQuery(query, now(), shared);
    if (!info) return null;
    const S = (shared.constants && shared.constants.search) || {};
    const warmMs = Math.max(1, Number(S.providerTimeoutMs ?? 600));
    const coldMs = Math.max(warmMs, Number(S.providerColdMs ?? 5000));
    const lists = await Promise.all(active.map(async (p) => {
      const t0 = performance.now();
      const cold = isCold(p);
      let timer = null;
      const late = new Promise((r) => { timer = setTimeout(() => { if (cold) tooCold.add(p); r(null); }, cold ? coldMs : warmMs); });
      let items = null;
      try {
        items = await Promise.race([Promise.resolve().then(() => p.candidates(query, info)), late]);
      } catch { items = null; } finally { clearTimeout(timer); }
      const clean = cleanCandidates(items);
      if (o.onProviderSearch) { try { o.onProviderSearch(p.name, performance.now() - t0, clean.length); } catch { /* stats */ } }
      return clean.length ? { kind: p.kind || PROVIDER_KINDS[p.name] || 'meaning', items: clean } : null;
    }));
    const out = lists.filter(Boolean);
    return out.length ? { lists: out } : null;
  }

  async function facets(q, opts = {}) {
    const query = checkQ(q);
    return superseding('facets', (opts && opts.channel) || 'main', (a) => flow.runFacets(a, query, now(), shared, opts || {}));
  }

  let warmed = false;
  async function home() {
    if (o.writer) o.writer.noteSearch();
    const out = flow.runHome(adapter(db), now(), shared, o.settings ? o.settings() : {});
    if (!warmed) { warmed = true; setTimeout(warmUp, WARM_AFTER_MS); }
    return out;
  }

  /** Once, after the first Home of a session: the statements of a search for a word most libraries hold often, so that
   * their pages are in the cache when the user's first search comes (Mac: SearchService._warm). One statement at a time:
   * a search that arrives meanwhile goes before the rest, and then there is nothing left to warm up. */
  async function warmUp() {
    try {
      const cq = compileQuery(parse(WARM_QUERY, now(), { shared, prefixLast: false }));
      const before = seq;
      for (const [sql, params] of [planCount(cq), planPage(cq, 1, { limit: 50 }, shared), planNames(cq, { limit: 50, total: true }), planFacets(cq, now(), shared)[0].slice(1)]) {
        if (seq !== before) return;
        db.all(sql, params);
        await macrotask();
      }
    } catch { /* the index is closing: the first search warms it */ }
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
    const tasks = db.all('SELECT stage, state, error FROM tasks WHERE file_id = ?', [fid]);
    const stages = {};
    let pendingDeep = false;
    for (const t of tasks) {
      stages[t.stage] = STATE_NAMES[t.state] || 'queued';
      // a row blocked 'unavailable:<stage>' waits for nothing (this engine cannot run the stage): not pending
      const unavailable = t.state === 5 && typeof t.error === 'string' && t.error.startsWith('unavailable:');
      if (DEEP.has(t.stage) && !unavailable && (t.state === 0 || t.state === 1 || t.state === 5)) pendingDeep = true;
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
