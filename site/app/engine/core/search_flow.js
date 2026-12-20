// Search orchestration shared by both engines (docs/SPEC.md §8.2–§8.8, §6.8). Owner: P01.
// Port of mac/sift/core/search_flow.py (vectors: search.json, facets.json, home.json, matches.json, gettext.json
// over tests/vectors/corpus.json; run against sqlite-wasm in tests/web/core/ and tests/js/core/).
//
// The database is reached only through a synchronous adapter `db`:
//     db.all(sql, params) -> [{column: value}]
//     db.check()          -> throws SiftError('E_SUPERSEDED') when a newer call on the channel exists
// `shared` = {constants, filetypes, languages, labels} (the parsed site/app/shared/*.json).
// All text offsets are code points (Python str indexes).
import { SiftError, ERR } from '../contract.js';
import { CAT_ORDER, BITS } from './categories.js';
import { bucketStarts, ymd } from './dates.js';
import * as fuzzy from './fuzzy.js';
import { displayName } from './lang.js';
import * as plan from './plan.js';
import { parse, compileQuery, build, CATEGORY_LABELS, IS_SQL } from './query.js';
import { rescore } from './rank.js';
import { markerOffsets, locate, box as segBox } from './segments.js';
import { escapeMarked, trimSnippet, makeReason, moreReasons, marksOf, reasonKind, windowAt } from './snippet.js';
import { cpLength, cpSlice } from './cp.js';
import { casefold, collapseWs, pySplit, pyRound, cps, PY_W_BODY } from './identifiers.js';

const OPEN = '\x02';
const CLOSE = '\x03';
export const THUMB_KINDS = Object.freeze(['image', 'video', 'pdf', 'presentation', 'design']);
export const TEXT_COLS = Object.freeze(['content', 'ocr', 'transcript']);
export const STOPWORDS = new Set(`
about above after again against also among another anything because been before being below between both
cannot could does doing done down during each either else even ever every from further have having here hers
herself himself into itself just least less like made make many more most much must myself never next none
only other ours ourselves over same shall should since some such than that their theirs them themselves then
there these they thing this those though through thus under until upon very want well were what whatever when
where whether which while whom whose will with within without would your yours yourself yourselves okay yeah
`.split(/\s+/).filter(Boolean));
export const SHELVES = Object.freeze([['favorite', 'Starred', 'is:favorite'], ['screenshot', 'Screenshots', 'is:screenshot'],
  ['photo', 'Photos', 'is:photo'], ['scan', 'Scans & documents', 'is:scan'],
  ['receipt', 'Receipts', 'is:receipt'], ['recording', 'Recordings', 'is:recording'],
  ['screen-recording', 'Screen recordings', 'is:screen-recording'], ['music', 'Music', 'is:music'],
  ['code', 'Code', 'type:code']]);
export const DATE_FACETS = Object.freeze([['today', 'Today', 'date:today'], ['week', 'This week', 'date:this-week'],
  ['month', 'This month', 'date:this-month'], ['year', 'This year', 'date:this-year']]);
const EXAMPLE_LABELS = {
  screenshot_text: 'Text in a screenshot', photo_text: 'Text in a photo',
  speech: 'Said in a recording', code: 'Code', video_text: 'On screen in a video',
};
// Python: ^[^\W\d_]+$  (letters and non-decimal numerics)
const ALPHA = /^[\p{L}\p{Nl}\p{No}]+$/u;

const int = (v) => Math.trunc(Number(v));
const truthy = (v) => !(v === null || v === undefined || v === 0 || v === false || v === '');

function C(shared, dotted, dflt) {
  let cur = shared?.constants;
  for (const p of dotted.split('.')) {
    if (cur === null || typeof cur !== 'object' || !(p in cur)) return dflt;
    cur = cur[p];
  }
  return cur;
}

function all(db, stmt) {
  if (stmt === null || stmt === undefined) return [];
  return db.all(stmt[0], stmt[1]);
}

function groupOf(kind, shared) {
  for (const [g, info] of Object.entries(shared.filetypes.groups)) if (info.kinds.includes(kind)) return g;
  return 'other';
}

function clamp(opts, shared) {
  const maxRows = int(C(shared, 'search.maxRows', 1000));
  let limit = Math.max(1, Math.min(200, int(opts.limit || C(shared, 'search.pageSize', 50))));
  const offset = Math.max(0, int(opts.offset || 0));
  if (offset + limit > maxRows) limit = Math.max(0, maxRows - offset);
  return [limit, offset];
}

// --------------------------------------------------------------------------- names in reasons
/** Re-mark the plain file name with the tokens marked in a doc_text.name highlight: each marked token is marked at
 * its first case-insensitive occurrence in `name` (code points). null when no token occurs in the name. */
export function markName(name, marked) {
  if (!marked || !marked.includes(OPEN)) return null;
  const toks = markerOffsets(marked).map(([, t]) => t).filter((t) => t);
  const low = cps(casefold(name));
  const nm = cps(name);
  const spans = [];
  for (const t of toks) {
    const tf = cps(casefold(t));
    const i = cpFind(low, tf);
    if (i >= 0 && tf.length === cps(t).length) spans.push([i, i + cps(t).length]);
  }
  if (!spans.length) return null;
  spans.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
  const merged = [];
  for (const [a, b] of spans) {
    if (merged.length && a <= merged[merged.length - 1][1]) merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], b);
    else merged.push([a, b]);
  }
  const out = [];
  let pos = 0;
  for (const [a, b] of merged) {
    out.push(nm.slice(pos, a).join('') + OPEN + nm.slice(a, b).join('') + CLOSE);
    pos = b;
  }
  out.push(nm.slice(pos).join(''));
  return out.join('');
}

/** str.find on code-point arrays. */
function cpFind(hay, needle, from = 0) {
  if (needle.length === 0) return Math.min(from, hay.length);
  outer: for (let i = from; i + needle.length <= hay.length; i++) {
    for (let k = 0; k < needle.length; k++) if (hay[i + k] !== needle[k]) continue outer;
    return i;
  }
  return -1;
}

function filenameReason(name, marked) {
  const m = markName(name, marked);
  if (m === null) return null;
  return { kind: 'filename', snippetHtml: escapeMarked(m), col: 'name' };
}

// --------------------------------------------------------------------------- hits
function hit(row, shared, reason = null, more = 0, score = 0.0) {
  const kind = row.kind;
  return {
    id: int(row.id), rootId: int(row.root_id), name: row.name, smartTitle: row.smart_title ?? null,
    junkName: truthy(row.junk_name), kind, group: groupOf(kind, shared), ext: row.ext || '',
    lang: row.lang ?? null, folder: row.folder || '', relPath: row.rel_path || '',
    size: int(row.size || 0), date: Number(row.best_date || 0.0),
    mtime: Number(row.mtime || 0.0), duration: row.duration ?? null, width: row.width ?? null,
    height: row.height ?? null, favorite: truthy(row.favorite), status: row.status || 'ok',
    error: row.error ?? null, pendingDeep: truthy(row.pending_deep),
    hasThumb: THUMB_KINDS.includes(kind) && !truthy(row.sensitivity),
    reason, moreReasons: int(more), score: pyRound(Number(score), 6),
  };
}

function decorate(db, cq, ids, scores, shared, namesHl) {
  if (!ids.length) return [];
  db.check();
  const segCols = new Map();
  if (cq.match) {
    for (const r of all(db, plan.planSegCols(ids))) {
      const k = int(r.file_id);
      if (!segCols.has(k)) segCols.set(k, new Set());
      segCols.get(k).add(r.col);
    }
    db.check();
  }
  const rows = new Map();
  for (const r of all(db, plan.planDecorate(cq, ids, segCols, shared))) rows.set(int(r.id), r);
  const missing = ids.filter((i) => !rows.has(i));
  const plain = new Map();
  if (missing.length) {
    db.check();
    for (const r of all(db, plan.planFiles(missing))) plain.set(int(r.id), r);
  }
  db.check();
  const tags = new Map();
  for (const r of all(db, plan.planTags(ids))) {
    const k = int(r.file_id);
    if (!tags.has(k)) tags.set(k, []);
    tags.get(k).push(r.name);
  }
  // segments needed for located reasons
  const needCols = new Set();
  const needIds = [];
  for (const [i, r] of rows) {
    let want = false;
    for (const c of TEXT_COLS) {
      if ((r['full_' + c] || '').includes(OPEN)) { needCols.add(c); want = true; }
    }
    if ((r.hl_symbols || '').includes(OPEN)) { needCols.add('symbol'); want = true; }
    if (want) needIds.push(i);
  }
  const segs = new Map();
  if (needIds.length && needCols.size) {
    db.check();
    const sortedIds = [...needIds].sort((a, b) => a - b);
    const sortedCols = [...needCols].sort();
    for (const s of all(db, plan.planSegments(sortedIds, sortedCols))) {
      const k = int(s.file_id);
      if (!segs.has(k)) segs.set(k, {});
      const m = segs.get(k);
      (m[s.col] ||= []).push(s);
    }
  }
  let nhl = new Map();
  const wantNames = !namesHl ? ids.filter((i) => !rows.has(i)) : [...ids];
  if (cq.namesMatch && wantNames.length) {
    db.check();
    for (const r of all(db, plan.planNamesHl(cq, wantNames))) nhl.set(int(r.id), r.hl);
  }
  const out = [];
  for (const i of ids) {
    if (rows.has(i)) {
      const r = rows.get(i);
      const hl = {};
      const full = new Set();
      for (const c of plan.FTS_COLUMNS) {
        let v = TEXT_COLS.includes(c) ? r['full_' + c] : null;
        if (v !== null && v !== undefined && v.includes(OPEN)) {
          hl[c] = v;
          full.add(c);
          continue;
        }
        v = r['hl_' + c];
        if (v && v.includes(OPEN)) hl[c] = v;
      }
      if ('name' in hl) {
        const m = markName(r.name, hl.name);
        if (m !== null) hl.name = m;
        else delete hl.name;
      }
      const srow = {
        id: i, kind: r.kind, ext: r.ext ?? null, cats: r.cats ?? null, folder: r.folder ?? null,
        rel_path: r.rel_path ?? null, tags: tags.get(i) || [], hl, full, segments: segs.get(i) || {},
      };
      let reason = makeReason(srow, cq, shared);
      const more = moreReasons(srow, shared);
      if (reason === null && nhl.has(i)) reason = filenameReason(r.name, nhl.get(i));
      out.push(hit(r, shared, reason, more, scores.get(i) ?? 0.0));
    } else if (plain.has(i)) {
      const r = plain.get(i);
      const reason = nhl.has(i) ? filenameReason(r.name, nhl.get(i)) : null;
      out.push(hit(r, shared, reason, 0, scores.get(i) ?? 0.0));
    }
  }
  return out;
}

function pending(db) {
  const out = { text: 0, ocr: 0, speech: 0, video: 0 };
  for (const r of all(db, plan.planPending())) if (r.stage in out) out[r.stage] = int(r.n);
  return out;
}

// --------------------------------------------------------------------------- core execution
function execute(db, cq, opts, now, shared) {
  const [limit, offset] = clamp(opts, shared);
  const typing = opts.mode === 'typing';
  const sort = opts.sort || 'relevance';
  if ((typing && cq.namesPrefix) || (!cq.match && (cq.namesMatch || cq.namesPrefix))) {
    const total = int(all(db, plan.planNames(cq, { count: true }))[0].n);
    db.check();
    const ids = limit ? all(db, plan.planNames(cq, { limit, offset })).map((r) => int(r.id)) : [];
    return { tier: 'names', total, ids, scores: new Map(), namesHl: true };
  }
  let total = int(all(db, plan.planCount(cq))[0].n);
  db.check();
  if (limit === 0) return { tier: plan.tierFor(total, shared), total, ids: [], scores: new Map(), namesHl: false };
  const [sql, params, tier] = plan.planPage(cq, total, { limit, offset, sort }, shared);
  const rows = db.all(sql, params);
  let scores = new Map();
  let ids;
  if (cq.match && tier === 'ranked' && sort !== 'newest') {
    const ranked = rescore(rows, cq, now, shared);
    const page = ranked.slice(offset, offset + limit);
    ids = page.map((r) => int(r.id));
    scores = new Map(page.map((r) => [int(r.id), r.score]));
    if (cq.namesMatch && offset === 0) {
      db.check();
      const nm = C(shared, 'search.namesMerge', { limit: 20, scoreFactor: 0.9 });
      const got = all(db, plan.planNames(cq, { limit: int(nm.limit), offset: 0 }));
      const have = new Set(ids);
      const low = scores.size ? Math.min(...scores.values()) : 1.0;
      const extra = got.map((r) => int(r.id)).filter((i) => !have.has(i));
      for (const i of extra) {
        ids.push(i);
        scores.set(i, pyRound(low * Number(nm.scoreFactor), 6));
      }
      total += extra.length;
    }
  } else {
    ids = rows.map((r) => int(r.id));
  }
  return { tier, total, ids, scores, namesHl: false };
}

function fuzzyTerms(cq, shared) {
  const minLetters = int(C(shared, 'search.fuzzy.minLetters', 4));
  const out = [];
  for (const t of cq.fuzzyTerms || []) {   // positive plain terms: not phrase, not prefix (§8.3 step 1)
    if (cps(t).length >= minLetters && ALPHA.test(t) && !t.includes(' ')) out.push(t);
  }
  return out;
}

function stems(db, terms) {
  let rows = [];
  for (const [sql, params] of fuzzy.stemSql(terms)) rows = db.all(sql, params);
  const out = new Array(terms.length).fill(null);
  for (const r of rows) {
    const d = int(r.doc);
    if (d >= 0 && d < terms.length && out[d] === null) out[d] = r.term;
  }
  return out;
}

const reEscape = (s) => s.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');

function replaceWord(q, word, repl) {
  const rx = new RegExp(`(?<![${PY_W_BODY}])${reEscape(word)}(?![${PY_W_BODY}])`, 'iu');
  return q.replace(rx, () => repl);
}

function surface(db, stem) {
  const rows = all(db, fuzzy.surfaceSql(stem));
  return rows.length ? fuzzy.surfaceOf(rows[0].s) : null;
}

/** -> [corrected query or null, didYouMean or null] */
function correct(db, q, cq, total, shared) {
  const F = C(shared, 'search.fuzzy', {});
  const terms = fuzzyTerms(cq, shared);
  if (!terms.length) return [null, null];
  const maxC = int(F.maxCandidates ?? 200);
  if (total < int(F.minResultsBeforeCorrect ?? 1)) {
    const unknown = [];
    for (const t of terms) {
      db.check();
      if (!all(db, fuzzy.knownSql(t)).length) unknown.push(t);
    }
    if (!unknown.length) return [null, null];
    db.check();
    const st = stems(db, unknown);
    let newQ = q;
    for (let k = 0; k < unknown.length; k++) {
      const t = unknown[k], s = st[k];
      if (!s) return [null, null];
      const c = fuzzy.candidatesSql(s, maxC);
      db.check();
      const picked = c ? fuzzy.pick(s, all(db, c)) : null;
      if (!picked) return [null, null];
      db.check();
      const word = surface(db, picked);
      if (!word) return [null, null];
      newQ = replaceWord(newQ, t, word);
    }
    return [newQ !== q ? newQ : null, null];
  }
  if (total > 0 && total < int(F.didYouMeanBelow ?? 3)) {
    db.check();
    const st = stems(db, terms);
    let newQ = q, changed = false;
    const ratio = Number(F.didYouMeanRatio ?? 10);
    for (let k = 0; k < terms.length; k++) {
      const t = terms[k], s = st[k];
      if (!s) continue;
      const ownRows = all(db, fuzzy.docCountSql(s));
      const own = ownRows.length ? int(ownRows[0].docs) : 0;
      const c = fuzzy.candidatesSql(s, maxC);
      db.check();
      const rows = c ? all(db, c) : [];
      const picked = fuzzy.pick(s, rows);
      if (!picked) continue;
      const pr = rows.find((r) => r.term === picked);
      const docs = pr ? int(pr.docs) : 0;
      if (docs >= ratio * own && docs > 0) {
        const word = surface(db, picked);
        if (word && casefold(word) !== casefold(t)) {
          newQ = replaceWord(newQ, t, word);
          changed = true;
        }
      }
    }
    return [null, changed ? newQ : null];
  }
  return [null, null];
}

const nowMs = () => (globalThis.performance?.now ? globalThis.performance.now() : Date.now());

/** runSearch(db, q, opts, now, shared) -> SearchResult (§6.1). opts: {mode, sort, offset, limit, noCorrect, home}. */
export function runSearch(db, q, opts, now, shared) {
  const sh = shared;
  opts = { ...(opts || {}) };
  const t0 = nowMs();
  const typing = opts.mode === 'typing';
  const home = opts.home ?? null;
  q = q || '';
  const compile = (text) => compileQuery(parse(text, now, { home, prefixLast: typing, shared: sh }));
  let cq = compile(q);
  let ex = execute(db, cq, opts, now, sh);
  let corrected = null, did = null;
  if (cq.match && ex.tier !== 'names' && !opts.noCorrect) {
    db.check();
    [corrected, did] = correct(db, q, cq, ex.total, sh);
    if (corrected) {
      const cq2 = compile(corrected);
      db.check();
      const ex2 = execute(db, cq2, opts, now, sh);
      if (ex2.total > 0) { cq = cq2; ex = ex2; } else corrected = null;
    }
  }
  const hits = decorate(db, cq, ex.ids, ex.scores, sh, ex.namesHl);
  db.check();
  const pend = pending(db);
  const [limit, offset] = clamp(opts, sh);
  return {
    q, total: ex.total, tier: ex.tier, hits, offset, limit,
    chips: cq.chips.map((c) => ({ ...c, span: [...c.span] })), scope: cq.scope, warnings: [...cq.warnings],
    terms: [...cq.terms], corrected, didYouMean: did, pending: pend,
    tookMs: pyRound(nowMs() - t0, 1),
  };
}

// --------------------------------------------------------------------------- facets
function stripSpan(q, span) {
  const a = cps(q);
  return collapseWs(a.slice(0, span[0]).join('') + ' ' + a.slice(span[1]).join(''));
}

function count(db, cq) {
  return int(all(db, plan.planCount(cq))[0].n);
}

function folderRaw(folder) {
  const parts = folder.split('/').filter((p) => p);
  if (!parts.length) return ['/', 'in:"/"'];
  const last = parts[parts.length - 1];
  const tail = parts.length >= 2 ? parts.slice(-2).join('/') : last;
  return [last, 'in:"' + tail.replace(/"/g, '') + '"'];
}

/** runFacets(db, q, now, shared, opts) -> Facets (§8.8). opts: {home}. */
export function runFacets(db, q, now, shared, opts = null) {
  const sh = shared;
  opts = opts || {};
  q = q || '';
  const cq = build(q, { now, home: opts.home ?? null, shared: sh });
  const total = count(db, cq);
  const kindsOnly = total > int(C(sh, 'search.rankCap', 20000));
  const res = { total, kinds: [], dates: [], folders: [], langs: [], tags: [], cats: [], withoutChip: [] };
  const groups = sh.filetypes.groups;
  const order = Object.keys(groups);
  for (const [name, sql, params] of plan.planFacets(cq, now, sh, kindsOnly)) {
    db.check();
    const rows = db.all(sql, params);
    if (name === 'kinds') {
      const agg = new Map();
      for (const r of rows) {
        const g = groupOf(r.value, sh);
        agg.set(g, (agg.get(g) || 0) + int(r.n));
      }
      res.kinds = [...agg.entries()].sort((a, b) => (b[1] - a[1]) || (order.indexOf(a[0]) - order.indexOf(b[0])))
        .map(([g, n]) => ({ value: g, label: groups[g].label, count: n, raw: 'type:' + g }));
    } else if (name === 'dates') {
      const got = {};
      for (const r of rows) got[r.value] = int(r.n);
      for (const [key, label, raw] of DATE_FACETS) {
        if (got[key]) res.dates.push({ value: key, label, count: got[key], raw });
      }
      if (got.older) {
        const year = ymd(bucketStarts(now).year).slice(0, 4);
        res.dates.push({ value: 'older', label: 'Older', count: got.older, raw: 'before:' + year });
      }
    } else if (name === 'folders') {
      for (const r of rows) {
        const [label, raw] = folderRaw(r.value);
        res.folders.push({ value: r.value, label, count: int(r.n), raw });
      }
    } else if (name === 'langs') {
      res.langs = rows.map((r) => ({ value: r.value, label: displayName(sh.languages, r.value) || r.value, count: int(r.n), raw: 'lang:' + r.value }));
    } else if (name === 'tags') {
      res.tags = rows.map((r) => ({ value: r.value, label: r.value, count: int(r.n), raw: 'tag:"' + r.value + '"' }));
    } else if (name === 'cats') {
      const r = rows.length ? rows[0] : {};
      for (const cat of CAT_ORDER) {
        const n = int(r[`c${BITS[cat]}`] || 0);
        if (n) res.cats.push({ value: cat, label: CATEGORY_LABELS[cat], count: n, raw: 'is:' + cat });
      }
    }
  }
  for (const chip of cq.chips) {
    db.check();
    const q2 = stripSpan(q, chip.span);
    const cq2 = build(q2, { now, home: opts.home ?? null, shared: sh });
    res.withoutChip.push({ raw: chip.raw, count: count(db, cq2) });
  }
  return res;
}

// --------------------------------------------------------------------------- home
function exampleWords(text) {
  const words = pySplit(cps(text || '').slice(0, 2000).join(''));
  for (let k = 0; k + 1 < words.length; k++) {
    const a = words[k], b = words[k + 1];
    if (ALPHA.test(a) && ALPHA.test(b) && cps(a).length >= 4 && cps(b).length >= 4 &&
        !STOPWORDS.has(casefold(a)) && !STOPWORDS.has(casefold(b))) return `${a} ${b}`;
  }
  return null;
}

function exampleSymbol(symbols) {
  for (const w of pySplit(symbols || '')) {
    if ((w.match(/\p{L}/gu) || []).length >= 6 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(w)) return w;
  }
  return null;
}

function examples(db, now, sh) {
  const maxN = int(C(sh, 'home.examplesMax', 4));
  const scan = int(C(sh, 'home.examplesScanFiles', 20));
  const specs = [['image_ocr', 'ocr', "f.kind = 'image'"], ['speech', 'transcript', '1 = 1'],
    ['code', 'symbols', "f.kind = 'code'"], ['video_text', 'ocr', "f.kind = 'video'"]];
  const out = [];
  for (const [kind, col, cond] of specs) {
    if (out.length >= maxN) break;
    db.check();
    const rows = db.all(`SELECT f.id, f.cats, d.${col} AS txt FROM files f JOIN doc_text d ON d.file_id = f.id ` +
      `WHERE ${cond} AND d.${col} <> '' AND f.status = 'ok' ORDER BY f.best_date DESC, f.id DESC ` +
      'LIMIT ?', [scan]);
    for (const r of rows) {
      let query;
      if (kind === 'code') {
        query = exampleSymbol(r.txt);
      } else {
        const pair = exampleWords(r.txt);
        query = pair ? `"${pair}"` : null;
      }
      if (!query) continue;
      const res = runSearch(db, query, { limit: 5, noCorrect: true }, now, sh);
      if (res.hits.slice(0, 5).some((h) => h.id === int(r.id))) {
        let k = kind;
        if (kind === 'image_ocr') k = int(r.cats || 0) & 1 ? 'screenshot_text' : 'photo_text';
        out.push({ kind: k, label: EXAMPLE_LABELS[k], query });
        break;
      }
    }
  }
  return out.slice(0, maxN);
}

/** runHome(db, now, shared, settings) -> Home (§8.8). */
export function runHome(db, now, shared, settings = null) {
  const sh = shared;
  settings = settings || {};
  const nRecent = int(C(sh, 'home.recentCount', 8));
  const ids = db.all("SELECT f.id FROM files f WHERE f.status IN ('ok', 'offline') " +
    'ORDER BY f.best_date DESC, f.id DESC LIMIT ?', [nRecent]).map((r) => int(r.id));
  let recent = [];
  if (ids.length) {
    db.check();
    const rows = new Map(all(db, plan.planFiles(ids)).map((r) => [int(r.id), r]));
    recent = ids.filter((i) => rows.has(i)).map((i) => hit(rows.get(i), sh));
  }
  db.check();
  const live = "f.status IN ('ok', 'offline')";
  const bits = CAT_ORDER.map((c) => `coalesce(sum((f.cats & ${BITS[c]}) <> 0), 0) AS "${c}"`).join(', ');
  const codeKinds = sh.filetypes.groups.code.kinds;
  const qm = codeKinds.map(() => '?').join(', ');
  const r = db.all(`SELECT coalesce(sum(f.favorite = 1), 0) AS favorite, ${bits}, ` +
    `coalesce(sum(f.kind IN (${qm})), 0) AS code, ` +
    `coalesce(sum(f.junk_name = 1), 0) AS unnamed FROM files f WHERE ${live}`, [...codeKinds])[0];
  const shelves = [];
  for (const [sid, label, query] of SHELVES) {
    const n = int(r[sid] || 0);
    if (!n) continue;
    const item = { id: sid, label, query, count: n };
    if (sid === 'code') {
      db.check();
      const langs = db.all(`SELECT f.lang AS lang, count(*) AS n FROM files f WHERE ${live} AND f.lang IS NOT NULL ` +
        `AND f.kind IN (${qm}) GROUP BY f.lang ORDER BY n DESC, f.lang LIMIT 3`, [...codeKinds]);
      item.sub = langs.map((x) => ({ label: displayName(sh.languages, x.lang) || x.lang, query: 'lang:' + x.lang, count: int(x.n) }));
    }
    shelves.push(item);
  }
  db.check();
  const tags = db.all(
    'SELECT t.name AS name, count(*) AS n FROM tags t JOIN file_tags ft ON ft.tag_id = t.id ' +
    "JOIN files f ON f.id = ft.file_id WHERE f.status IN ('ok', 'offline') GROUP BY t.id " +
    'ORDER BY n DESC, t.name COLLATE NOCASE LIMIT ?', [int(C(sh, 'home.tagsShown', 5))])
    .map((t) => ({ name: t.name, count: int(t.n), query: 'tag:"' + t.name + '"' }));
  db.check();
  const saved = db.all('SELECT id, name, query FROM saved_searches WHERE pinned = 1 ORDER BY created_at, id', [])
    .map((s) => ({ id: int(s.id), name: s.name, query: s.query }));
  db.check();
  const dsql = IS_SQL.duplicate;
  const d = db.all(`SELECT count(*) AS n, count(DISTINCT f.content_hash) AS g, coalesce(sum(f.size), 0) AS b, ` +
    `coalesce((SELECT sum(mx) FROM (SELECT max(size) AS mx FROM files f WHERE ${dsql} AND f.status = 'ok' ` +
    `GROUP BY content_hash)), 0) AS keep FROM files f WHERE ${dsql} AND f.status = 'ok'`, [])[0];
  const dupFiles = int(d.n) - int(d.g);
  const dupBytes = int(d.b) - int(d.keep);
  const ex = truthy(settings['home.examplesDismissed']) ? [] : examples(db, now, sh);
  return {
    recent, examples: ex, shelves, tags, saved,
    duplicates: { files: Math.max(0, dupFiles), bytes: Math.max(0, dupBytes), query: 'is:duplicate' },
    unnamed: { files: int(r.unnamed || 0), query: 'is:unnamed' },
  };
}

// --------------------------------------------------------------------------- matches / getText
/** runMatches(db, id, q, limit, now, shared, home) -> Match[] (§8.6). */
export function runMatches(db, id, q, limit = 5, now = 0.0, shared = null, home = null) {
  const sh = shared;
  const cq = build(q || '', { now, home, shared: sh });
  if (!cq.match) return [];
  const cols = plan.FTS_COLUMNS;
  const sel = cols.map((c, i) => `highlight(fts_docs, ${i}, char(2), char(3)) AS h_${c}`).join(', ');
  const rows = db.all(`SELECT f.kind, f.cats, f.folder, f.name, ${sel} FROM fts_docs JOIN files f ON f.id = fts_docs.rowid ` +
    'WHERE fts_docs MATCH ? AND fts_docs.rowid = ?', [cq.match, int(id)]);
  if (!rows.length) return [];
  const r = rows[0];
  db.check();
  const segs = {};
  for (const s of db.all('SELECT file_id, col, char_start, char_end, t_start, t_end, page, line, box, symbol FROM segments ' +
    'WHERE file_id = ? ORDER BY col, char_start', [int(id)])) (segs[s.col] ||= []).push(s);
  db.check();
  const tags = db.all('SELECT t.name FROM file_tags ft JOIN tags t ON t.id = ft.tag_id ' +
    'WHERE ft.file_id = ? ORDER BY t.name COLLATE NOCASE', [int(id)]).map((t) => t.name);
  const maxCp = int(C(sh, 'search.snippetMaxChars', 240));
  const out = [];
  for (const col of C(sh, 'search.reasonPriority', [...cols])) {
    const marked = r['h_' + col] || '';
    if (!marked.includes(OPEN)) continue;
    const segList = segs[col === 'symbols' ? 'symbol' : col] || [];
    const locs = locate(marked, col, segList, r.kind);
    const rawIdx = [];   // UTF-16 index of every opener (Python: code point index; the window is cut in code points)
    for (let u = marked.indexOf(OPEN); u >= 0; u = marked.indexOf(OPEN, u + 1)) rawIdx.push(u);
    const offs = markerOffsets(marked);
    let prev = null;                 // [place, charStart] of the last match emitted for this column
    for (let k = 0; k < locs.length; k++) {
      const loc = locs[k];
      // one match per place: the words of a multi-word query in the same OCR line, transcript segment, code line or
      // page (and within half a snippet of each other) are one hit, already marked in its snippet (Python twin)
      const place = JSON.stringify(['t', 'page', 'line', 'box', 'symbol'].map((key) => (loc[key] === undefined ? null : loc[key])));
      if (prev !== null && prev[0] === place && int(loc.charStart) - prev[1] < Math.floor(maxCp / 2)) continue;
      if (out.length >= limit) return out;
      prev = [place, int(loc.charStart)];
      const text = TEXT_COLS.includes(col) ? windowAt(marked, rawIdx[k], maxCp) : marked;
      const row = { kind: r.kind, cats: r.cats, folder: r.folder, tags };
      const m = { kind: reasonKind(col, row, loc), snippetHtml: trimSnippet(escapeMarked(text), maxCp), col };
      for (const key of ['t', 'page', 'line', 'box', 'symbol']) {
        if (loc[key] !== null && loc[key] !== undefined) m[key] = loc[key];
      }
      if (col === 'tags') {
        const tok = offs[k][1];
        m.tag = tags.find((t) => casefold(t).includes(casefold(tok))) ?? tok;
      } else if (col === 'labels') {
        m.label = offs[k][1];
      } else if (col === 'path') {
        m.folder = r.folder;
      }
      m.charStart = int(loc.charStart);
      out.push(m);
      if (!TEXT_COLS.includes(col) && col !== 'symbols') break;
    }
  }
  return out;
}

/** runGetText(db, id, col, offset, limit, q, now, shared, home) -> TextSlice (§6.1): raw text + code-point marks. */
export function runGetText(db, id, col = 'content', offset = 0, limit = 200000, q = null, now = 0.0, shared = null, home = null) {
  const sh = shared;
  if (!TEXT_COLS.includes(col)) throw new SiftError(ERR.BAD_REQUEST, 'col must be content, ocr or transcript', { col });
  offset = Math.max(0, int(offset || 0));
  limit = Math.max(0, Math.min(200000, int(limit !== null && limit !== undefined ? limit : 200000)));
  if (!db.all('SELECT id FROM files WHERE id = ?', [int(id)]).length) throw new SiftError(ERR.NOT_FOUND, 'no such file', { id });
  db.check();
  const rows = db.all(`SELECT ${col} AS t FROM doc_text WHERE file_id = ?`, [int(id)]);
  const full = (rows.length ? rows[0].t : '') || '';
  const total = cpLength(full);
  const text = cpSlice(full, offset, offset + limit);
  const end = offset + cpLength(text);
  const marks = [];
  if (q) {
    const cq = build(q, { now, home, shared: sh });
    if (cq.match) {
      db.check();
      const i = plan.FTS_COLUMNS.indexOf(col);
      const h = db.all(`SELECT highlight(fts_docs, ${i}, char(2), char(3)) AS h FROM fts_docs ` +
        'WHERE fts_docs MATCH ? AND rowid = ?', [cq.match, int(id)]);
      if (h.length) {
        const [, allMarks] = marksOf(h[0].h || '');
        for (const [a, b] of allMarks) {
          if (b <= offset || a >= end) continue;
          marks.push([Math.max(a, offset) - offset, Math.min(b, end) - offset]);
        }
      }
    }
  }
  db.check();
  const segs = [];
  for (const s of db.all('SELECT char_start, char_end, t_start, t_end, page, line, box FROM segments ' +
    'WHERE file_id = ? AND col = ? AND char_end > ? AND char_start < ? ORDER BY char_start', [int(id), col, offset, end])) {
    const seg = { charStart: Math.max(int(s.char_start), offset) - offset, charEnd: Math.min(int(s.char_end), end) - offset };
    if (s.t_start !== null && s.t_start !== undefined) seg.t = Number(s.t_start);
    if (s.t_end !== null && s.t_end !== undefined) seg.tEnd = Number(s.t_end);
    if (s.page !== null && s.page !== undefined) seg.page = int(s.page);
    if (s.line !== null && s.line !== undefined) seg.line = int(s.line);
    const b = segBox(s.box);
    if (b !== null) seg.box = b;
    segs.push(seg);
  }
  return { text, marks, segments: segs, offset, truncated: end < total, total };
}
