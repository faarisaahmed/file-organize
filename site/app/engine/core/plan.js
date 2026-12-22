// SQL plans for search (docs/SPEC.md §8.2, §8.8, §6.8). Owner: P01.
// Port of mac/sift/core/plan.py (vectors: tests/vectors/plan.json).
// Every function returns [sql, params] (planPage: plus tier). `cq` is a CompiledQuery or its toJSON() object.
// SQL text is fixed; ids and user values are bound parameters.
// SPEC-GAP (Python twin; additions to the §6.8 list used by search_flow): planFiles(ids), planNamesHl(cq, ids),
// planTags(ids), planPending(), planVocab(); planFacets takes `now`.
// v2 (docs/V2-PLAN.md §7.3; Owner W1-CORE): filterIds(cq, ids, match), planDocText(ids, col), planCountAfter(cq, since),
// planTermKnown(expr); planNamesHl also returns the title/tags/path highlights (hl_title, hl_tags, hl_path).
import { bucketStarts } from './dates.js';

export const FTS_COLUMNS = Object.freeze(['name', 'title', 'tags', 'labels', 'path', 'symbols', 'meta', 'content', 'ocr', 'transcript']);
export const SHORT_COLS = Object.freeze(['name', 'title', 'tags', 'labels', 'path']);
export const FULL_COLS = Object.freeze(['content', 'ocr', 'transcript']);
export const FILE_COLS = Object.freeze(['id', 'root_id', 'name', 'smart_title', 'junk_name', 'kind', 'ext', 'lang', 'folder',
  'rel_path', 'size', 'best_date', 'mtime', 'duration', 'width', 'height', 'favorite', 'status', 'error', 'cats',
  'sensitivity', 'last_opened']);
const DEEP_STAGES = "('ocr', 'speech', 'video', 'labels')";
const ORDER_NEWEST = 'f.best_date DESC, f.id DESC';
/** sort values that do not rank by the words (docs/V2-PLAN.md W3-QUERY): 'name' is the file name, as Finder sorts it */
export const ORDERS = Object.freeze({ newest: ORDER_NEWEST, largest: 'f.size DESC, f.id DESC', name: 'f.name COLLATE NOCASE, f.id' });
const orderFor = (sort) => (Object.hasOwn(ORDERS, String(sort)) ? ORDERS[sort] : ORDER_NEWEST);

/** A task that will still run: queued, running, or blocked on something that can change (a model download, a re-drop).
 * A row blocked 'unavailable:<stage>' waits for nothing (this engine cannot run the stage). */
export function waitingSql(t = '') {
  const p = t ? t + '.' : '';
  return `${p}state IN (0, 1, 5) AND (${p}state <> 5 OR coalesce(${p}error, '') NOT LIKE 'unavailable:%')`;
}

const qs = (n) => new Array(n).fill('?').join(', ');
const int = (v) => Math.trunc(Number(v));

function C(shared, dotted, dflt) {
  let cur = shared?.constants;
  for (const p of dotted.split('.')) {
    if (cur === null || typeof cur !== 'object' || !(p in cur)) return dflt;
    cur = cur[p];
  }
  return cur;
}

function likeEscape(s) {
  return s.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

function weights(shared) {
  const w = C(shared, 'search.bm25Weights', [10, 6, 5, 2, 2, 3, 1.5, 1, 0.8, 0.6]);
  return w.map((x) => String(Number(x))).join(', ');
}

// Every join of a MATCH with files is a CROSS JOIN: SQLite then runs the MATCH once and looks each file up. Left to
// choose, it starts from an index on files when there is a filter ("invoice type:pdf") and runs the MATCH again for every file.
export function planCount(cq) {
  const m = cq.match, w = cq.where, p = [...cq.params];
  if (m) return [`SELECT count(*) AS n FROM fts_docs CROSS JOIN files f ON f.id = fts_docs.rowid WHERE fts_docs MATCH ? AND ${w}`, [m, ...p]];
  return [`SELECT count(*) AS n FROM files f WHERE ${w}`, p];
}

/** §6.1/§8.2: 'ranked' when total <= search.rankCap, else 'recent' (for text and filter-only queries alike). */
export function tierFor(total, shared = null) {
  return int(total) <= int(C(shared, 'search.rankCap', 20000)) ? 'ranked' : 'recent';
}

/** opts: {limit, offset, sort: 'relevance'|'newest'|'largest'|'name'}. Ranked rows (sort relevance, tier 'ranked') carry
 * s (bm25) and the rescore inputs; every other sort is a plain ORDER BY whose rows must keep their order. */
export function planPage(cq, total, opts = null, shared = null) {
  const o = opts || {};
  const limit = int(o.limit ?? 50), offset = int(o.offset ?? 0);
  const sort = o.sort || 'relevance';
  const m = cq.match, w = cq.where, p = [...cq.params];
  const tier = tierFor(total, shared);
  const order = orderFor(sort);
  // filter-only / empty: nothing to rank, so relevance is newest first; the tier only labels whether total is within rankCap
  if (!m) return [`SELECT f.id FROM files f WHERE ${w} ORDER BY ${order} LIMIT ? OFFSET ?`, [...p, limit, offset], tier];
  if (tier === 'ranked' && !Object.hasOwn(ORDERS, sort)) {
    const top = Math.max(int(C(shared, 'search.rescoreTopN', 200)), offset + limit);
    return [`SELECT f.id, bm25(fts_docs, ${weights(shared)}) AS s, f.best_date, f.favorite, f.last_opened, ` +
      `f.name, f.status FROM fts_docs CROSS JOIN files f ON f.id = fts_docs.rowid ` +
      `WHERE fts_docs MATCH ? AND ${w} ORDER BY s, f.id DESC LIMIT ?`, [m, ...p, top], tier];
  }
  return [`SELECT f.id FROM fts_docs CROSS JOIN files f ON f.id = fts_docs.rowid WHERE fts_docs MATCH ? AND ${w} ` +
    `ORDER BY ${order} LIMIT ? OFFSET ?`, [m, ...p, limit, offset], tier];
}

/** Names tier / names merge: trigram MATCH over fts_names for namesMatch, and a LIKE on ' ' || doc_text.name for
 * the short (< 3 chars) prefix. opts: {limit, offset, sort, count}. null when there is nothing to match. */
export function planNames(cq, opts = null) {
  const o = opts || {};
  const nm = cq.namesMatch, npre = cq.namesPrefix;
  const w = cq.where, p = [...cq.params];
  if (!nm && !npre) return null;
  let frm = 'files f';
  const conds = [], params = [];
  if (nm) {
    frm = 'fts_names CROSS JOIN files f ON f.id = fts_names.rowid';
    conds.push('fts_names MATCH ?');
    params.push(nm);
  }
  if (npre) {
    conds.push("f.id IN (SELECT d.file_id FROM doc_text d WHERE (' ' || d.name) LIKE ? ESCAPE '\\')");
    params.push('% ' + likeEscape(npre) + '%');
  }
  const where = [...conds, w].join(' AND ');
  if (o.count) return [`SELECT count(*) AS n FROM ${frm} WHERE ${where}`, [...params, ...p]];
  return [`SELECT f.id FROM ${frm} WHERE ${where} ORDER BY ${orderFor(o.sort)} LIMIT ? OFFSET ?`,
    [...params, ...p, int(o.limit ?? 50), int(o.offset ?? 0)]];
}

export function planSegCols(ids) {
  return [`SELECT DISTINCT file_id, col FROM segments WHERE file_id IN (${qs(ids.length)})`, [...ids]];
}

function fileSelect() {
  const cols = FILE_COLS.map((c) => `f.${c}`).join(', ');
  return `${cols}, EXISTS (SELECT 1 FROM tasks t WHERE t.file_id = f.id AND ${waitingSql('t')} ` +
    `AND t.stage IN ${DEEP_STAGES}) AS pending_deep`;
}

export function planFiles(ids) {
  return [`SELECT ${fileSelect()} FROM files f WHERE f.id IN (${qs(ids.length)})`, [...ids]];
}

const segColsHas = (cols, c) => (cols instanceof Set ? cols.has(c) : (cols || []).includes(c));
function segColsEntries(segCols) {
  if (!segCols) return [];
  if (segCols instanceof Map) return [...segCols.entries()];
  return Object.entries(segCols);
}

/** files columns + per FTS column highlight (short) / snippet (long) + full highlight for content/ocr/transcript
 * of the ids whose segCols contain that column ('symbol' counts for content). segCols: {id: Set|array} or Map. */
export function planDecorate(cq, ids, segCols, shared = null) {
  const m = cq.match;
  if (!m) return planFiles(ids);
  const tok = int(C(shared, 'search.snippetTokens', 24));
  const symTok = int(C(shared, 'search.symbolSnippetTokens', 12));
  const parts = [fileSelect()];
  const params = [];
  FTS_COLUMNS.forEach((c, i) => {
    if (SHORT_COLS.includes(c)) parts.push(`highlight(fts_docs, ${i}, char(2), char(3)) AS hl_${c}`);
    else parts.push(`snippet(fts_docs, ${i}, char(2), char(3), '\u2026', ${c === 'symbols' ? symTok : tok}) AS hl_${c}`);
  });
  for (const c of FULL_COLS) {
    const want = segColsEntries(segCols)
      .filter(([, cols]) => segColsHas(cols, c) || (c === 'content' && segColsHas(cols, 'symbol')))
      .map(([i]) => int(i)).sort((a, b) => a - b);
    if (want.length) {
      const i = FTS_COLUMNS.indexOf(c);
      parts.push(`CASE WHEN f.id IN (${qs(want.length)}) THEN highlight(fts_docs, ${i}, char(2), char(3)) END AS full_${c}`);
      params.push(...want);
    }
  }
  const sql = `SELECT ${parts.join(', ')} FROM fts_docs CROSS JOIN files f ON f.id = fts_docs.rowid ` +
    `WHERE fts_docs MATCH ? AND +fts_docs.rowid IN (${qs(ids.length)})`;
  return [sql, [...params, m, ...ids]];
}

// `+rowid` (here, in planDecorate and filterIds) keeps SQLite from running the MATCH once per id: one MATCH, then a filter.
export function planNamesHl(cq, ids) {
  const nm = cq.namesMatch;
  if (!nm || !ids || !ids.length) return null;
  return ['SELECT rowid AS id, highlight(fts_names, 0, char(2), char(3)) AS hl, ' +
    'highlight(fts_names, 1, char(2), char(3)) AS hl_title, highlight(fts_names, 2, char(2), char(3)) AS hl_tags, ' +
    `highlight(fts_names, 3, char(2), char(3)) AS hl_path FROM fts_names ` +
    `WHERE fts_names MATCH ? AND +rowid IN (${qs(ids.length)})`, [nm, ...ids]];
}

export function planSegments(ids, cols) {
  return [`SELECT file_id, col, char_start, char_end, t_start, t_end, page, line, box, symbol FROM segments ` +
    `WHERE file_id IN (${qs(ids.length)}) AND col IN (${qs(cols.length)}) ORDER BY file_id, col, char_start`, [...ids, ...cols]];
}

export function planTags(ids) {
  return [`SELECT ft.file_id, t.name FROM file_tags ft JOIN tags t ON t.id = ft.tag_id ` +
    `WHERE ft.file_id IN (${qs(ids.length)}) ORDER BY ft.file_id, t.name COLLATE NOCASE`, [...ids]];
}

export function planPending() {
  return [`SELECT stage, count(*) AS n FROM tasks WHERE ${waitingSql()} AND stage IN ` +
    "('text', 'ocr', 'speech', 'video') GROUP BY stage", []];
}

/** The ids that pass the compiled filters (`where`), in id order; match=true: also the free-text MATCH. null when
 * `ids` is empty. */
export function filterIds(cq, ids, match = false) {
  if (!ids || !ids.length) return null;
  const m = cq.match, w = cq.where, p = [...cq.params];
  if (match && m) {
    return ['SELECT f.id FROM fts_docs CROSS JOIN files f ON f.id = fts_docs.rowid WHERE fts_docs MATCH ? ' +
      `AND +fts_docs.rowid IN (${qs(ids.length)}) AND ${w} ORDER BY f.id`, [m, ...ids, ...p]];
  }
  return [`SELECT f.id FROM files f WHERE f.id IN (${qs(ids.length)}) AND ${w} ORDER BY f.id`, [...ids, ...p]];
}

/** One doc_text column of the ids (meaning reasons); null for an unknown column or no ids. */
export function planDocText(ids, col) {
  if (!ids || !ids.length || !FTS_COLUMNS.includes(col)) return null;
  return [`SELECT file_id, ${col} AS t FROM doc_text WHERE file_id IN (${qs(ids.length)})`, [...ids]];
}

/** How many files of the query were first seen after `since` (Home saved-search newCount). */
export function planCountAfter(cq, since) {
  const [base, bp] = idSet(cq);
  return [`SELECT count(*) AS n FROM files f WHERE f.id IN (${base}) AND f.first_seen > ?`, [...bp, Number(since)]];
}

/** Does any file hold this FTS expression (one term of the query: zero-result `missing` words)? */
export function planTermKnown(expr) {
  return ['SELECT 1 AS k FROM fts_docs WHERE fts_docs MATCH ? LIMIT 1', [expr]];
}

export function idSet(cq) {
  const m = cq.match, w = cq.where, p = [...cq.params];
  if (m) return [`SELECT f.id FROM fts_docs CROSS JOIN files f ON f.id = fts_docs.rowid WHERE fts_docs MATCH ? AND ${w}`, [m, ...p]];
  return [`SELECT f.id FROM files f WHERE ${w}`, p];
}

/** -> [[facet, sql, params], …] */
export function planFacets(cq, now, shared = null, kindsOnly = false) {
  const [base, bp] = idSet(cq);
  const top = int(C(shared, 'search.facets.top', 5));
  const out = [['kinds', `SELECT f.kind AS value, count(*) AS n FROM files f WHERE f.id IN (${base}) GROUP BY f.kind`, bp]];
  if (kindsOnly) return out;
  const b = bucketStarts(now);
  out.push(['dates',
    `SELECT CASE WHEN f.best_date >= ? THEN 'today' WHEN f.best_date >= ? THEN 'week' ` +
    `WHEN f.best_date >= ? THEN 'month' WHEN f.best_date >= ? THEN 'year' ELSE 'older' END AS value, ` +
    `count(*) AS n FROM files f WHERE f.id IN (${base}) GROUP BY value`,
    [b.today, b.week, b.month, b.year, ...bp]]);
  out.push(['folders', `SELECT f.folder AS value, count(*) AS n FROM files f WHERE f.id IN (${base}) ` +
    `GROUP BY f.folder ORDER BY n DESC, value LIMIT ${top}`, bp]);
  out.push(['langs', `SELECT f.lang AS value, count(*) AS n FROM files f WHERE f.id IN (${base}) ` +
    `AND f.lang IS NOT NULL GROUP BY f.lang ORDER BY n DESC, value LIMIT ${top}`, bp]);
  out.push(['tags', `SELECT t.name AS value, count(*) AS n FROM file_tags ft JOIN tags t ON t.id = ft.tag_id ` +
    `WHERE ft.file_id IN (${base}) GROUP BY t.id ORDER BY n DESC, t.name COLLATE NOCASE LIMIT ${top}`, bp]);
  const bits = [0, 1, 2, 3, 4, 5, 6].map((k) => `coalesce(sum((f.cats & ${1 << k}) <> 0), 0) AS c${1 << k}`).join(', ');
  out.push(['cats', `SELECT ${bits} FROM files f WHERE f.id IN (${base})`, bp]);
  return out;
}

/** The maintenance statements that rebuild vocab/vocab_tri (§7.8); used by both harnesses on corpus.json. */
export function planVocab(minLen = 3, minDocs = 2) {
  return [['DELETE FROM vocab', []],
    ['INSERT INTO vocab(term, docs) SELECT term, doc FROM fts_docs_vocab WHERE length(term) >= ? AND doc >= ? ' +
      "AND term NOT GLOB '*[0-9]*' ORDER BY doc DESC, term", [minLen, minDocs]],
    ["INSERT INTO vocab_tri(vocab_tri) VALUES ('rebuild')", []]];
}
