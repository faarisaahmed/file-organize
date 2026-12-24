// Search orchestration shared by both engines (docs/SPEC.md §8.2–§8.8, §6.8). Owner: P01; v2: W1-CORE.
// Port of mac/sift/core/search_flow.py (vectors: search.json, facets.json, home.json, matches.json, gettext.json,
// fuse.json over tests/vectors/corpus.json; run against sqlite-wasm in tests/web/core/ and tests/js/core/).
// v2 (docs/V2-PLAN.md §7.3): candidate lists from meaning/photo search fused by RRF (`extra`), zero-result fallback
// (per-word correction, then the `closest` tier and `missing` words), names-merge reasons from every fts_names
// column, Home kinds/langs/added and saved-search counts.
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
import { quotedIn } from './folders.js';
import { rrf } from './fuse.js';
import { displayName } from './lang.js';
import * as plan from './plan.js';
import { parse, compileQuery, build, ParsedQuery, CATEGORY_LABELS, IS_SQL } from './query.js';
import { rescore } from './rank.js';
import { markerOffsets, locate, box as segBox, cpPrev } from './segments.js';
import { escapeMarked, trimSnippet, makeReason, moreReasons, marksOf, reasonKind, windowAt, extendMarks, firstMarkedToken,
  markedCols, stripMarkers } from './snippet.js';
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
/** Words that say nothing about a file: the closest matches of "dog on a beach" are not the files holding "a". */
export const CLOSEST_SKIP = new Set([...STOPWORDS, ...`
a an and any are as at be but by can did do for had has he her him his how i if in is it its me my no nor not of
off on or our out own per she so the to too up us was we who why yes yet you
`.split(/\s+/).filter(Boolean)]);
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
export const EXTRA_KINDS = Object.freeze(['meaning', 'looks']);
const NAME_COLS = ['tags', 'title', 'path'];   // fts_names columns after `name`, for names-merge reasons

const LONG_TEXT = 100000;            // characters: a longer text is highlighted only up to its first match, which is looked
const FIRST_CHARS = [6000, 64000];   // for in its first 6,000 characters, then its first 64,000, then all of it
const FIRST_SPARE = 1500;            // a match this close to where such a part ends may go on after it: look further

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

/** Reason of a names-merge / names-tier hit from its fts_names (trigram) highlights: the file name, else the first of
 * tags, title, path in reasonPriority order. Marked ranges grow to whole tokens ('harb' -> 'Harbour'). */
function namesReason(name, nh, tags, folder, shared) {
  const m = markName(name, nh.hl);
  if (m !== null) return { kind: 'filename', snippetHtml: escapeMarked(extendMarks(m)), col: 'name' };
  const maxCp = int(C(shared, 'search.snippetMaxChars', 240));
  const prio = C(shared, 'search.reasonPriority', [...plan.FTS_COLUMNS]).filter((c) => NAME_COLS.includes(c));
  for (const col of prio) {
    const v = nh['hl_' + col];
    if (!v || !v.includes(OPEN)) continue;
    const marked = extendMarks(v);
    const html = trimSnippet(escapeMarked(marked), maxCp);
    if (col === 'tags') {
      const tok = firstMarkedToken(marked) || '';
      const tag = tags.find((t) => tok && casefold(t).includes(casefold(tok)));
      return { kind: 'tag', snippetHtml: html, col: 'tags', tag: tag ?? tok };
    }
    if (col === 'title') return { kind: 'title', snippetHtml: html, col: 'title' };
    return { kind: 'folder', snippetHtml: html, col: 'path', folder: folder || '' };
  }
  return null;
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

/** The part of a whole highlighted text that the reason needs: the first mark and the window around it (all that
 * makeReason looks at), and the text before that part. The text may be a book, and makeReason goes through what it gets
 * character by character. */
function nearFirst(marked, maxCp) {
  const i = marked.indexOf(OPEN);
  let a = i;                                        // one more than the window: it still sees that the text goes on
  for (let k = Math.floor(maxCp / 3) + 1; k > 0 && a > 0; k--) a = cpPrev(marked, a);
  const b = i + 2 * (maxCp + 41);                   // UTF-16 units: at least that many code points
  return [marked.slice(a, Math.max(b, marked.indexOf(CLOSE, i) + 1)), marked.slice(0, a)];
}

function countLines(s) {
  let n = 0;
  for (let i = s.indexOf('\n'); i >= 0; i = s.indexOf('\n', i + 1)) n++;
  return n;
}

/** {text column: FTS expression of every word or phrase that is marked in it}, or null when that is not simply all of
 * them (NEAR, brackets inside brackets): what highlight() marks then depends on the rest of the text. */
function markExprs(pq) {
  const tree = pq.tree;
  if (!tree) return null;
  const terms = [];
  for (const n of tree.type === 'and' ? tree.children : [tree]) {
    const inner = n.type === 'not' ? n.child : n;
    const kids = inner.type === 'or' ? inner.children : [inner];
    if (kids.every((k) => k.type === 'term' && (k.near === null || k.near === undefined))) {
      if (inner === n) terms.push(...kids);         // a file with a negated word is not in the result
    } else if (inner.type !== 'filter') return null;
  }
  const out = {};
  for (const c of TEXT_COLS) {
    const own = terms.filter((t) => !t.columns || !t.columns.length || t.columns.includes(c)).map((t) => termExpr({ ...t, columns: null }));
    if (own.length && own.every(Boolean)) out[c] = own.join(' OR ');
  }
  return out;
}

/** Map id -> highlighted text, whole or its start, of long texts: enough for the reason, which shows the first match. */
function firstMarks(db, cq, ids, col, expr, maxCp) {
  const out = new Map();
  let rest = [...ids];
  for (const chars of expr ? FIRST_CHARS : []) {
    if (!rest.length) break;
    db.check();
    let rows = [];
    for (const [sql, params] of plan.planFirstMarks(rest, col, expr, chars)) rows = db.all(sql, params);
    for (const r of rows) {
      if (cpLength(r.hl.slice(0, r.hl.indexOf(OPEN))) + maxCp + 41 + FIRST_SPARE <= chars) out.set(int(r.id), r.hl);
    }
    rest = rest.filter((i) => !out.has(i));
  }
  if (rest.length) {
    db.check();
    for (const r of all(db, plan.planHighlight(cq, rest, col))) out.set(int(r.id), r.hl);
  }
  return out;
}

function decorate(db, cq, ids, scores, shared, namesHl, pq = null) {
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
  const exprs = pq && cq.match ? markExprs(pq) : null;
  for (const r of all(db, plan.planDecorate(cq, ids, segCols, shared, exprs ? LONG_TEXT : 0))) rows.set(int(r.id), r);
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
  // what the reasons are made of: the marked columns, and the place of the first mark of a text with segments
  const maxCp = int(C(shared, 'search.snippetMaxChars', 240));
  const srows = new Map();
  const texts = new Map();                          // column -> Map id -> highlighted text, for texts with segments
  const at = [];
  const symIds = [];
  for (const [i, r] of rows) {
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
      rel_path: r.rel_path ?? null, tags: tags.get(i) || [], hl, full, segments: {},
    };
    srows.set(i, srow);
    const col = markedCols(srow, shared)[0];        // the column makeReason will take
    if (full.has(col)) {
      if (!texts.has(col)) texts.set(col, new Map());
      texts.get(col).set(i, hl[col]);
    } else if (col === 'symbols') symIds.push(i);
  }
  const cut = new Map();                            // id -> [characters before the kept part, lines before it]
  for (const [col, own] of texts) {
    const long = [...own].filter(([, v]) => v === OPEN).map(([i]) => i);
    if (long.length) for (const [i, v] of firstMarks(db, cq, long, col, exprs[col], maxCp)) own.set(i, v);
    for (const [i, v] of own) {
      const [part, before] = nearFirst(v, maxCp);
      const code = col === 'content' && rows.get(i).kind === 'code';   // located by its line, not by a segment
      const skipped = code ? 0 : cpLength(before);
      cut.set(i, [skipped, code ? countLines(before) : 0]);
      if (!code) at.push([i, col, skipped + cpLength(part.slice(0, part.indexOf(OPEN)))]);
      srows.get(i).hl[col] = part;
    }
  }
  if (at.length) {
    db.check();
    for (const s of all(db, plan.planSegmentsAt(at))) {
      const i = int(s.file_id);
      srows.get(i).segments[s.col] = [{ ...s, char_start: int(s.char_start) - cut.get(i)[0] }];
    }
  }
  if (symIds.length) {
    db.check();
    for (const s of all(db, plan.planSegments([...symIds].sort((a, b) => a - b), ['symbol']))) {
      (srows.get(int(s.file_id)).segments.symbol ||= []).push(s);
    }
  }
  const nhl = new Map();
  const wantNames = !namesHl ? ids.filter((i) => !rows.has(i)) : [...ids];
  if (cq.namesMatch && wantNames.length) {
    db.check();
    for (const r of all(db, plan.planNamesHl(cq, wantNames))) nhl.set(int(r.id), r);
  }
  const out = [];
  for (const i of ids) {
    if (rows.has(i)) {
      const r = rows.get(i);
      let reason = makeReason(srows.get(i), cq, shared);
      if (reason !== null && cut.has(i) && 'line' in reason) reason.line += cut.get(i)[1];
      const more = moreReasons(srows.get(i), shared);
      if (reason === null && nhl.has(i)) reason = namesReason(r.name, nhl.get(i), tags.get(i) || [], r.folder || '', shared);
      out.push(hit(r, shared, reason, more, scores.get(i) ?? 0.0));
    } else if (plain.has(i)) {
      const r = plain.get(i);
      const reason = nhl.has(i) ? namesReason(r.name, nhl.get(i), tags.get(i) || [], r.folder || '', shared) : null;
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
/** One strict run. full=true (fusion / closest): a ranked relevance result returns its whole rescored list (the top
 * max(rescoreTopN, offset + limit), names-merge files appended whatever the offset) instead of one page, with
 * full: true; runSearch pages it. */
function execute(db, cq, opts, now, shared, full = false) {
  const [limit, offset] = clamp(opts, shared);
  const typing = opts.mode === 'typing';
  const sort = opts.sort || 'relevance';
  if ((typing && cq.namesPrefix) || (!cq.match && (cq.namesMatch || cq.namesPrefix))) {
    // the page and the total come from one pass over the names; without a row nothing says the total
    const rows = limit ? all(db, plan.planNames(cq, { limit, offset, sort, total: true })) : [];
    let total = rows.length ? int(rows[0].n) : 0;
    if (!rows.length && (offset || !limit)) {
      db.check();
      total = int(all(db, plan.planNames(cq, { count: true }))[0].n);
    }
    return { tier: 'names', total, ids: rows.map((r) => int(r.id)), scores: new Map(), namesHl: true, full: false };
  }
  let total = int(all(db, plan.planCount(cq))[0].n);
  db.check();
  if (limit === 0) return { tier: plan.tierFor(total, shared), total, ids: [], scores: new Map(), namesHl: false, full: false };
  const [sql, params, tier] = plan.planPage(cq, total, { limit, offset, sort }, shared);
  const rows = total ? db.all(sql, params) : [];
  let scores = new Map();
  let ids;
  let isFull = false;
  if (cq.match && tier === 'ranked' && !Object.hasOwn(plan.ORDERS, sort)) {
    const ranked = rescore(rows, cq, now, shared);
    const page = full ? ranked : ranked.slice(offset, offset + limit);
    isFull = full;
    ids = page.map((r) => int(r.id));
    scores = new Map(page.map((r) => [int(r.id), r.score]));
    if (cq.namesMatch && (offset === 0 || full)) {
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
  return { tier, total, ids, scores, namesHl: false, full: isFull };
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

/** v2: the surface word of a vocab stem that is a prefix of `word`, when it is within the edit distance of `word`
 * ('timetabel' -> 'timetable' through the stem 'timet'). Longest stems first, at most `tries` surfaces read. */
function prefixCorrection(db, word, tries = 3) {
  const stmt = fuzzy.prefixStemsSql(word);
  if (stmt === null) return null;
  db.check();
  for (const term of fuzzy.prefixOrder(all(db, stmt)).slice(0, tries)) {
    db.check();
    const surf = surface(db, term);
    if (fuzzy.surfaceClose(word, surf)) return surf;
  }
  return null;
}

/** -> [corrected query or null, didYouMean or null]. With no result, each unknown word is corrected on its own (v2: a
 * word with no close vocab term stays as typed instead of cancelling the whole correction). */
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
      let word = null;
      if (s) {
        const c = fuzzy.candidatesSql(s, maxC);
        db.check();
        const picked = c ? fuzzy.pick(s, all(db, c)) : null;
        if (picked) {
          db.check();
          word = surface(db, picked);
        }
      }
      if (!word) word = prefixCorrection(db, t);
      if (word) newQ = replaceWord(newQ, t, word);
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

// --------------------------------------------------------------------------- zero results: closest + missing
/** The positive top-level free-text terms of a parsed query (plain words, phrases, prefixes, field-scoped). */
function topTerms(pq) {
  const tree = pq.tree;
  if (tree === null || tree === undefined) return [];
  const top = tree.type === 'and' ? tree.children : [tree];
  return top.filter((c) => c && c.type === 'term');
}

/** The terms closest matches go by: plain function words ("a", "on", "with") are left out, unless nothing else is there.
 * Quoted, prefix and field-scoped words always count. */
function tellingTerms(terms) {
  const out = terms.filter((t) => t.phrase || t.prefix || (t.columns !== null && t.columns !== undefined) || !CLOSEST_SKIP.has(casefold(t.text)));
  return out.length ? out : terms;
}

function termExpr(t) {
  return compileQuery(new ParsedQuery(t, [], [], [t], { short: [], hasMissing: true, q: '' })).match;
}

/** Texts of the telling terms no file holds (any column, any status), once each (case-insensitive), in query order. */
function missingWords(db, terms) {
  terms = tellingTerms(terms);
  const out = [];
  const seen = new Set();
  for (const t of terms) {
    const k = casefold(t.text);
    if (seen.has(k)) continue;
    seen.add(k);
    const expr = termExpr(t);
    if (!expr) continue;
    db.check();
    if (!all(db, plan.planTermKnown(expr)).length) out.push(t.text);
  }
  return out;
}

/** -> [missing words, closest compiled query or null, its full execution or null]. The closest query is the same
 * query with its telling top-level words OR-ed (filters, negations and scopes kept), best first, at most closestMax
 * files. */
function closest(db, pq, opts, now, sh) {
  const terms = topTerms(pq);
  if (!terms.length) return [[], null, null];
  const missing = missingWords(db, terms);
  const telling = tellingTerms(terms);
  if (terms.length < 2 || missing.length >= new Set(telling.map((t) => casefold(t.text))).size) return [missing, null, null];
  const tree = pq.tree;
  const top = tree.type === 'and' ? tree.children : [tree];
  const rest = top.filter((c) => !terms.includes(c));
  // closest matches look at what files are called and hold, not at the folders they sit in (a folder word would
  // match every file inside it and flood the list): unscoped words skip the path column
  const cols = plan.FTS_COLUMNS.filter((c) => c !== 'path');
  const ors = telling.map((t) => (t.columns === null || t.columns === undefined ? { ...t, columns: [...cols] } : t));
  const kids = [ors.length > 1 ? { type: 'or', children: ors } : ors[0], ...rest];
  const newTree = kids.length > 1 ? { type: 'and', children: kids } : kids[0];
  const pq2 = new ParsedQuery(newTree, [...pq.warnings], pq.chips, [...pq.terms], { short: [...pq.short], hasMissing: pq.hasMissing, q: pq.q });
  const cq2 = compileQuery(pq2);
  const cap = int(C(sh, 'search.closestMax', 50));
  db.check();
  const ex = execute(db, cq2, { ...opts, sort: 'relevance', offset: 0, limit: cap }, now, sh, true);
  if (ex.total <= 0 || !ex.ids.length) return [missing, null, null];
  const ids = ex.ids.slice(0, cap);
  const skipped = new Set(terms.filter((t) => !telling.includes(t)).map((t) => casefold(t.text)));
  return [missing, cq2, { tier: 'closest', pq: pq2, total: ids.length, ids, scores: new Map(ids.map((i) => [i, ex.scores.get(i) ?? 0.0])), namesHl: false, full: true, skipped }];
}

// --------------------------------------------------------------------------- fusion with meaning / photo search
/** Normalise `extra` = {lists: [{kind, items: [{id, score, col?, charStart?, charEnd?}]}]}: known kinds only, integer
 * ids, items best first (score desc, then id), one item per id (its best). */
function extraLists(extra) {
  const out = [];
  if (!extra || typeof extra !== 'object' || Array.isArray(extra)) return out;
  for (const lst of extra.lists || []) {
    if (!lst || typeof lst !== 'object' || !EXTRA_KINDS.includes(lst.kind)) continue;
    const items = [];
    for (const it of lst.items || []) {
      if (!it || typeof it !== 'object' || Array.isArray(it)) continue;
      if (!Number.isInteger(it.id)) continue;
      const sc = typeof it.score === 'number' && Number.isFinite(it.score) ? it.score : 0.0;
      items.push({ ...it, id: it.id, score: sc });
    }
    items.sort((a, b) => (b.score - a.score) || (a.id - b.id));
    const seen = new Set();
    const uniq = [];
    for (const it of items) {
      if (!seen.has(it.id)) { seen.add(it.id); uniq.push(it); }
    }
    if (uniq.length) out.push([lst.kind, uniq]);
  }
  return out;
}

const intOrNull = (v) => (Number.isInteger(v) ? v : null);
const itemCol = (it) => (typeof it.col === 'string' && it.col ? it.col : 'content');

function meaningReason(item, text, name, maxCp) {
  const col = itemCol(item);
  const cs = intOrNull(item.charStart), ce = intOrNull(item.charEnd);
  text = text || '';
  const piece = cs !== null && ce !== null && cs >= 0 && cs < ce && ce <= cpLength(text) ? cpSlice(text, cs, ce) : text;
  const clean = collapseWs(stripMarkers(piece)) || name;
  const r = { kind: 'meaning', snippetHtml: trimSnippet(escapeMarked(clean), maxCp), col };
  if (cs !== null) r.charStart = cs;
  return r;
}

function looksReason(cq, q, maxCp) {
  const text = cq.terms.join(' ') || q;
  return { kind: 'looks', snippetHtml: trimSnippet(escapeMarked(stripMarkers(text)), maxCp), col: 'image' };
}

/** RRF of the lexical window with the extra lists. -> {ids (whole fused order), scores, extraOnly (Set), inLists
 * (Map id -> [[kind, item]], one per list holding it), added (extra-only count)} or null when nothing survives. */
function fuseLists(db, cq, ex, lists, sh) {
  const k = C(sh, 'search.rrfK', 60);
  const windowN = int(C(sh, 'search.fuseWindow', 200));
  const topN = int(C(sh, 'search.extraTop', 50));
  const allIds = [...new Set(lists.flatMap(([, items]) => items.map((it) => it.id)))].sort((a, b) => a - b);
  db.check();
  const allowed = new Set(all(db, plan.filterIds(cq, allIds)).map((r) => int(r.id)));
  const kept = lists.map(([kind, items]) => [kind, items.filter((it) => allowed.has(it.id)).slice(0, topN)]).filter(([, items]) => items.length);
  if (!kept.length) return null;
  const lex = [...ex.ids];
  const win = lex.slice(0, windowN);
  const fused = rrf([win, ...kept.map(([, items]) => items.map((it) => it.id))], k);
  const order = fused.map((f) => f.id);
  if (ex.tier === 'ranked' && win.length) {           // the strongest keyword match stays first
    order.splice(order.indexOf(win[0]), 1);
    order.unshift(win[0]);
  }
  const scores = new Map(fused.map((f) => [f.id, pyRound(f.score, 6)]));
  const inOrder = new Set(order);
  const lexSet = new Set(lex);
  const tail = lex.slice(windowN).filter((i) => !inOrder.has(i));
  lex.forEach((i, n) => { if (!scores.has(i)) scores.set(i, pyRound(1.0 / (Number(k) + n + 1), 6)); });
  let extraOnly = order.filter((i) => !lexSet.has(i));
  if (extraOnly.length && ex.tier === 'ranked' && cq.match) {
    db.check();
    const late = new Set(all(db, plan.filterIds(cq, extraOnly, true)).map((r) => int(r.id)));
    extraOnly = extraOnly.filter((i) => !late.has(i));
  }
  const inLists = new Map();
  for (const [kind, items] of kept) {
    for (const it of items) {
      if (!inLists.has(it.id)) inLists.set(it.id, []);
      inLists.get(it.id).push([kind, it]);
    }
  }
  return { ids: [...order, ...tail], scores, extraOnly: new Set(extraOnly), inLists, added: extraOnly.length, closest: ex.tier === 'closest' };
}

/** A closest match holds only some of the words: for a photo that also looks like the whole query, that says more than
 * a stray word in its text or one of its labels. A word in its name, title or tags stays the reason. */
function looksInstead(h, lists, fz) {
  return fz.closest && lists.some(([kind]) => kind === 'looks') && (!h.reason || h.reason.kind === 'label' || TEXT_COLS.includes(h.reason.col));
}

function applyExtraReasons(db, hits, fz, cq, q, sh) {
  const maxCp = int(C(sh, 'search.snippetMaxChars', 240));
  const need = new Map();
  for (const h of hits) {
    if (!fz.extraOnly.has(h.id)) continue;
    const [kind, it] = fz.inLists.get(h.id)[0];
    if (kind !== 'meaning') continue;
    const col = itemCol(it);
    if (!need.has(col)) need.set(col, []);
    need.get(col).push(h.id);
  }
  const texts = new Map();
  for (const col of [...need.keys()].sort()) {
    const stmt = plan.planDocText([...need.get(col)].sort((a, b) => a - b), col);
    if (stmt === null) continue;
    db.check();
    for (const r of all(db, stmt)) texts.set(`${col}\u0000${int(r.file_id)}`, r.t || '');
  }
  for (const h of hits) {
    const lists = fz.inLists.get(h.id);
    if (!lists) continue;
    if (fz.extraOnly.has(h.id)) {
      const [kind, it] = lists[0];
      h.reason = kind === 'meaning'
        ? meaningReason(it, texts.get(`${itemCol(it)}\u0000${h.id}`), h.name, maxCp)
        : looksReason(cq, q, maxCp);
      h.moreReasons = lists.length - 1;
    } else if (looksInstead(h, lists, fz)) {
      h.moreReasons = int(h.moreReasons) + lists.length - (h.reason ? 0 : 1);
      h.reason = looksReason(cq, q, maxCp);
    } else {
      h.moreReasons = int(h.moreReasons) + lists.length;
    }
  }
}

const nowMs = () => (globalThis.performance?.now ? globalThis.performance.now() : Date.now());

/** runSearch(db, q, opts, now, shared, extra) -> SearchResult (§6.1). opts: {mode, sort, offset, limit, noCorrect, home,
 * noClosest}. extra (v2): candidate lists of the meaning / photo providers, fused for sort relevance when the tier is
 * ranked or the strict total is 0. */
export function runSearch(db, q, opts, now, shared, extra = null) {
  const sh = shared;
  opts = { ...(opts || {}) };
  const t0 = nowMs();
  const typing = opts.mode === 'typing';
  const home = opts.home ?? null;
  const sort = opts.sort || 'relevance';
  q = q || '';
  const parseQ = (text) => parse(text, now, { home, prefixLast: typing, shared: sh });
  const lists = sort === 'relevance' ? extraLists(extra) : [];
  const wantFull = lists.length > 0;
  let pq = parseQ(q);
  let cq = compileQuery(pq);
  let ex = execute(db, cq, opts, now, sh, wantFull);
  let corrected = null, did = null;
  if (cq.match && ex.tier !== 'names' && !opts.noCorrect) {
    db.check();
    [corrected, did] = correct(db, q, cq, ex.total, sh);
    if (corrected) {
      const pq2 = parseQ(corrected);
      const cq2 = compileQuery(pq2);
      db.check();
      const ex2 = execute(db, cq2, opts, now, sh, wantFull);
      if (ex2.total > 0) { pq = pq2; cq = cq2; ex = ex2; } else corrected = null;
    }
  }
  let missing = [];
  if (ex.total === 0 && cq.match && ex.tier !== 'names') {
    // still nothing: the words of the query as typed, OR-ed (closest), and the words no file holds (missing)
    if (opts.noClosest) {
      missing = missingWords(db, topTerms(pq));
    } else {
      let ccq, cex;
      [missing, ccq, cex] = closest(db, pq, opts, now, sh);
      if (cex !== null) { pq = cex.pq; cq = ccq; ex = cex; }
    }
  }
  const [limit, offset] = clamp(opts, sh);
  const fz = lists.length && ex.full ? fuseLists(db, cq, ex, lists, sh) : null;
  let hits, total;
  if (fz !== null) {
    hits = decorate(db, cq, fz.ids.slice(offset, offset + limit), fz.scores, sh, false, pq);
    applyExtraReasons(db, hits, fz, cq, q, sh);
    total = ex.total + fz.added;
  } else {
    const ids = ex.full ? ex.ids.slice(offset, offset + limit) : ex.ids;
    hits = decorate(db, cq, ids, ex.scores, sh, ex.namesHl, pq);
    total = ex.total;
  }
  db.check();
  const pend = pending(db);
  return {
    q, total, tier: ex.tier, hits, offset, limit,
    chips: cq.chips.map((c) => ({ ...c, span: [...c.span] })), scope: cq.scope, warnings: [...cq.warnings],
    terms: ex.skipped ? cq.terms.filter((t) => !ex.skipped.has(casefold(t))) : [...cq.terms], corrected, didYouMean: did, pending: pend, missing,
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
  return [last, quotedIn(tail)];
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
    const got = { kinds: [], dates: [], folders: [], langs: [], tags: [], cats: [] };
    for (const r of db.all(sql, params)) got[name === 'all' ? r.facet : name].push(r);
    const agg = new Map();
    for (const r of got.kinds) {
      const g = groupOf(r.value, sh);
      agg.set(g, (agg.get(g) || 0) + int(r.n));
    }
    res.kinds = [...agg.entries()].sort((a, b) => (b[1] - a[1]) || (order.indexOf(a[0]) - order.indexOf(b[0])))
      .map(([g, n]) => ({ value: g, label: groups[g].label, count: n, raw: 'type:' + g }));
    const dates = {};
    for (const r of got.dates) dates[r.value] = int(r.n);
    for (const [key, label, raw] of DATE_FACETS) {
      if (dates[key]) res.dates.push({ value: key, label, count: dates[key], raw });
    }
    if (dates.older) {
      const year = ymd(bucketStarts(now).year).slice(0, 4);
      res.dates.push({ value: 'older', label: 'Older', count: dates.older, raw: 'before:' + year });
    }
    for (const r of got.folders) {
      const [label, raw] = folderRaw(r.value);
      res.folders.push({ value: r.value, label, count: int(r.n), raw });
    }
    res.langs = got.langs.map((r) => ({ value: r.value, label: displayName(sh.languages, r.value) || r.value, count: int(r.n), raw: 'lang:' + r.value }));
    res.tags = got.tags.map((r) => ({ value: r.value, label: r.value, count: int(r.n), raw: 'tag:"' + r.value + '"' }));
    for (const cat of CAT_ORDER) {
      const n = got.cats.reduce((sum, r) => sum + (int(r.value) & BITS[cat] ? int(r.n) : 0), 0);
      if (n) res.cats.push({ value: cat, label: CATEGORY_LABELS[cat], count: n, raw: 'is:' + cat });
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
  for (const line of cps(text || '').slice(0, 2000).join('').split('\n')) {      // two words of one line: across lines they make no phrase
    const words = pySplit(line);
    for (let k = 0; k + 1 < words.length; k++) {
      const a = words[k], b = words[k + 1];
      if (ALPHA.test(a) && ALPHA.test(b) && cps(a).length >= 4 && cps(b).length >= 4 &&
          !STOPWORDS.has(casefold(a)) && !STOPWORDS.has(casefold(b))) return `${a} ${b}`;
    }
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
      const res = runSearch(db, query, { limit: 5, noCorrect: true, noClosest: true }, now, sh);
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

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

/** Pinned saved searches; the first home.savedCountMax carry count (files the query finds) and newCount (of those,
 * files first seen after settings['saved.seenAt'][id], else after the saved search was made); the rest 0. */
function savedSearches(db, now, sh, settings, home = null) {
  let seen = settings['saved.seenAt'];
  if (!seen || typeof seen !== 'object' || Array.isArray(seen)) seen = {};
  const cap = int(C(sh, 'home.savedCountMax', 12));
  const rows = db.all('SELECT id, name, query, created_at FROM saved_searches WHERE pinned = 1 ORDER BY created_at, id', []);
  return rows.map((s, n) => {
    const item = { id: int(s.id), name: s.name, query: s.query, count: 0, newCount: 0 };
    if (n < cap) {
      const cq = build(s.query || '', { now, home, shared: sh });
      db.check();
      item.count = int(all(db, plan.planCount(cq))[0].n);
      let since = Object.prototype.hasOwnProperty.call(seen, String(item.id)) ? seen[String(item.id)] : null;
      if (!isNum(since)) since = isNum(s.created_at) ? Number(s.created_at) : 0.0;
      if (item.count) {
        db.check();
        item.newCount = int(all(db, plan.planCountAfter(cq, since))[0].n);
      }
    }
    return item;
  });
}

/** Home kinds (live files per filetypes group, group order, no zero counts), langs (top home.langsMax) and added (top
 * home.addedMax live files by first_seen, newest first). */
function homeV2(db, sh, live) {
  const groups = sh.filetypes.groups;
  db.check();
  const agg = new Map();
  for (const r of db.all(`SELECT f.kind AS kind, count(*) AS n FROM files f WHERE ${live} GROUP BY f.kind`, [])) {
    const g = groupOf(r.kind, sh);
    agg.set(g, (agg.get(g) || 0) + int(r.n));
  }
  const kinds = Object.keys(groups).filter((g) => agg.get(g)).map((g) => ({ value: g, label: groups[g].label, count: agg.get(g), raw: 'type:' + g }));
  db.check();
  const langs = db.all(`SELECT f.lang AS lang, count(*) AS n FROM files f WHERE ${live} AND f.lang IS NOT NULL GROUP BY f.lang ` +
    'ORDER BY n DESC, f.lang LIMIT ?', [int(C(sh, 'home.langsMax', 12))])
    .map((x) => ({ value: x.lang, label: displayName(sh.languages, x.lang) || x.lang, count: int(x.n), raw: 'lang:' + x.lang }));
  db.check();
  const ids = db.all(`SELECT f.id FROM files f WHERE ${live} ORDER BY f.first_seen DESC, f.id DESC LIMIT ?`,
    [int(C(sh, 'home.addedMax', 12))]).map((r) => int(r.id));
  let added = [];
  if (ids.length) {
    db.check();
    const rows = new Map(all(db, plan.planFiles(ids)).map((r) => [int(r.id), r]));
    added = ids.filter((i) => rows.has(i)).map((i) => hit(rows.get(i), sh));
  }
  return [kinds, langs, added];
}

/** runHome(db, now, shared, settings, home) -> Home (§8.8). `home`: the home folder for `in:~/…` in saved searches
 * (their counts must match what search() finds). */
export function runHome(db, now, shared, settings = null, home = null) {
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
  const saved = savedSearches(db, now, sh, settings, home);
  db.check();
  const dsql = IS_SQL.duplicate;
  const d = db.all(`SELECT count(*) AS n, count(DISTINCT f.content_hash) AS g, coalesce(sum(f.size), 0) AS b, ` +
    `coalesce((SELECT sum(mx) FROM (SELECT max(size) AS mx FROM files f WHERE ${dsql} AND f.status = 'ok' ` +
    `GROUP BY content_hash)), 0) AS keep FROM files f WHERE ${dsql} AND f.status = 'ok'`, [])[0];
  const dupFiles = int(d.n) - int(d.g);
  const dupBytes = int(d.b) - int(d.keep);
  const ex = truthy(settings['home.examplesDismissed']) ? [] : examples(db, now, sh);
  const [kinds, langs, added] = homeV2(db, sh, live);
  return {
    recent, examples: ex, shelves, tags, saved,
    duplicates: { files: Math.max(0, dupFiles), bytes: Math.max(0, dupBytes), query: 'is:duplicate' },
    unnamed: { files: int(r.unnamed || 0), query: 'is:unnamed' },
    kinds, langs, added,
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
