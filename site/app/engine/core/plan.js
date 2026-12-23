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
 * the short (< 3 chars) prefix. opts: {limit, offset, sort, count, total}: count = only the number of files, total = that
 * number in every row as well (n), from the same pass over the names. null when there is nothing to match. */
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
  const n = o.total ? ', count(*) OVER () AS n' : '';
  return [`SELECT f.id${n} FROM ${frm} WHERE ${where} ORDER BY ${orderFor(o.sort)} LIMIT ? OFFSET ?`,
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

const ASK_CHARS = 8000;   // a shorter text is read at once: the question below goes through the word's whole list, once per column

/** False: a long text without a word of the MATCH in column i of this row. bm25 with weight 0 everywhere else is 0 exactly
 * then. It reads the positions in the index, while snippet() and highlight() read the whole text of the column. */
const holds = (i) => `(length(fts_docs.${FTS_COLUMNS[i]}) < ${ASK_CHARS} OR ` +
  `bm25(fts_docs, ${FTS_COLUMNS.map((_, k) => (k === i ? '1' : '0')).join(', ')}) <> 0)`;

/** files columns + per FTS column highlight (short) / snippet (long) + full highlight for content/ocr/transcript
 * of the ids whose segCols contain that column ('symbol' counts for content). segCols: {id: Set|array} or Map. A long
 * text is NULL when it holds no word of the query, and hl_<col> when full_<col> says it all: a text can be a whole book.
 * With long > 0, full_<col> of a text longer than that is only an opening marker: planFirstMarks then finds the place. */
export function planDecorate(cq, ids, segCols, shared = null, long = 0) {
  const m = cq.match;
  if (!m) return planFiles(ids);
  const tok = int(C(shared, 'search.snippetTokens', 24));
  const symTok = int(C(shared, 'search.symbolSnippetTokens', 12));
  const parts = [fileSelect()];
  const params = [];
  const full = [];
  const fullParams = [];
  FTS_COLUMNS.forEach((c, i) => {
    if (SHORT_COLS.includes(c)) { parts.push(`highlight(fts_docs, ${i}, char(2), char(3)) AS hl_${c}`); return; }
    const want = !FULL_COLS.includes(c) ? [] : segColsEntries(segCols)
      .filter(([, cols]) => segColsHas(cols, c) || (c === 'content' && segColsHas(cols, 'symbol')))
      .map(([k]) => int(k)).sort((a, b) => a - b);
    let rest = '';
    if (want.length) {
      const hl = `highlight(fts_docs, ${i}, char(2), char(3))`;
      full.push(`CASE WHEN f.id IN (${qs(want.length)}) AND ${holds(i)} THEN ` +
        `${long ? `CASE WHEN length(fts_docs.${c}) > ${int(long)} THEN char(2) ELSE ${hl} END` : hl} END AS full_${c}`);
      fullParams.push(...want);
      rest = `f.id NOT IN (${qs(want.length)}) AND `;
      params.push(...want);
    }
    const n = c === 'symbols' ? symTok : tok;
    parts.push(`CASE WHEN ${rest}${holds(i)} THEN snippet(fts_docs, ${i}, char(2), char(3), '\u2026', ${n}) END AS hl_${c}`);
  });
  const sql = `SELECT ${[...parts, ...full].join(', ')} FROM fts_docs CROSS JOIN files f ON f.id = fts_docs.rowid ` +
    `WHERE fts_docs MATCH ? AND +fts_docs.rowid IN (${qs(ids.length)})`;
  return [sql, [...params, ...fullParams, m, ...ids]];
}

/** The first `chars` characters of a long column, highlighted: statements over a temporary table, the LAST returns {id, hl}
 * of the texts with a match there. highlight() copies the text once per match, so a book that says "report" on every page
 * takes seconds; its first match is on the first pages. expr: the words of the query, without columns. */
export function planFirstMarks(ids, col, expr, chars) {
  // dropped, not emptied: deleting a row of an FTS table reads its text word by word once more
  return [['DROP TABLE IF EXISTS temp.sift_first', []],
    ["CREATE VIRTUAL TABLE temp.sift_first USING fts5(t, tokenize='porter unicode61 remove_diacritics 2')", []],
    [`INSERT INTO temp.sift_first(rowid, t) SELECT file_id, substr(${col}, 1, ${int(chars)}) FROM doc_text ` +
      `WHERE file_id IN (${qs(ids.length)})`, [...ids]],
    ['SELECT rowid AS id, highlight(sift_first, 0, char(2), char(3)) AS hl FROM temp.sift_first WHERE sift_first MATCH ?', [expr]]];
}

/** The whole highlighted text of one column (a long text whose first match is not near its start). */
export function planHighlight(cq, ids, col) {
  return [`SELECT rowid AS id, highlight(fts_docs, ${FTS_COLUMNS.indexOf(col)}, char(2), char(3)) AS hl FROM fts_docs ` +
    `WHERE fts_docs MATCH ? AND +rowid IN (${qs(ids.length)})`, [cq.match, ...ids]];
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

/** at: [[file id, column, code point offset]]: the segment each place is in or after (the last one that starts at or
 * before it; in content only pages count). One row at most per place. */
export function planSegmentsAt(at) {
  if (!at.length) return null;
  return [`WITH w(file_id, col, pos) AS (VALUES ${at.map(() => '(?, ?, ?)').join(', ')}) ` +
    'SELECT s.file_id, s.col, s.char_start, s.char_end, s.t_start, s.t_end, s.page, s.line, s.box, s.symbol ' +
    'FROM w CROSS JOIN segments s ON s.file_id = w.file_id AND s.col = w.col AND s.char_start = ' +
    '(SELECT x.char_start FROM segments x WHERE x.file_id = w.file_id AND x.col = w.col AND x.char_start <= w.pos ' +
    "AND x.symbol IS NULL AND (w.col <> 'content' OR x.page IS NOT NULL) ORDER BY x.char_start DESC LIMIT 1)", at.flat()];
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

/** -> [[name, sql, params]]. 'kinds' alone, or 'all': one statement that finds the files once (b) and counts them in
 * every way, rows {facet, value, n}. facet cats: value is a whole `cats` bit mask. */
export function planFacets(cq, now, shared = null, kindsOnly = false) {
  const m = cq.match, w = cq.where;
  const frm = m ? 'fts_docs CROSS JOIN files f ON f.id = fts_docs.rowid WHERE fts_docs MATCH ? AND' : 'files f WHERE';
  const bp = [...(m ? [m] : []), ...cq.params];
  if (kindsOnly) return [['kinds', `SELECT f.kind AS value, count(*) AS n FROM ${frm} ${w} GROUP BY f.kind`, bp]];
  const top = int(C(shared, 'search.facets.top', 5));
  const b = bucketStarts(now);
  return [['all',
    `WITH b AS MATERIALIZED (SELECT f.id, f.kind, f.best_date, f.folder, f.lang, f.cats FROM ${frm} ${w}) ` +
    "SELECT 'kinds' AS facet, b.kind AS value, count(*) AS n FROM b GROUP BY b.kind " +
    "UNION ALL SELECT 'dates', CASE WHEN b.best_date >= ? THEN 'today' WHEN b.best_date >= ? THEN 'week' " +
    "WHEN b.best_date >= ? THEN 'month' WHEN b.best_date >= ? THEN 'year' ELSE 'older' END AS value, count(*) FROM b GROUP BY value " +
    // min(b.id): folder names that differ only in case are one folder, shown as its first file has it
    "UNION ALL SELECT 'folders', value, n FROM (SELECT b.folder AS value, count(*) AS n, min(b.id) FROM b GROUP BY b.folder " +
    `ORDER BY n DESC, value LIMIT ${top}) ` +
    "UNION ALL SELECT * FROM (SELECT 'langs', b.lang AS value, count(*) AS n FROM b WHERE b.lang IS NOT NULL GROUP BY b.lang " +
    `ORDER BY n DESC, value LIMIT ${top}) ` +
    "UNION ALL SELECT * FROM (SELECT 'tags', t.name AS value, count(*) AS n FROM file_tags ft JOIN tags t ON t.id = ft.tag_id " +
    `WHERE ft.file_id IN (SELECT b.id FROM b) GROUP BY t.id ORDER BY n DESC, t.name COLLATE NOCASE LIMIT ${top}) ` +
    "UNION ALL SELECT 'cats', b.cats, count(*) FROM b GROUP BY b.cats",
    [...bp, b.today, b.week, b.month, b.year]]];
}

/** The maintenance statements that rebuild vocab/vocab_tri (§7.8); used by both harnesses on corpus.json. */
export function planVocab(minLen = 3, minDocs = 2) {
  return [['DELETE FROM vocab', []],
    ['INSERT INTO vocab(term, docs) SELECT term, doc FROM fts_docs_vocab WHERE length(term) >= ? AND doc >= ? ' +
      "AND term NOT GLOB '*[0-9]*' ORDER BY doc DESC, term", [minLen, minDocs]],
    ["INSERT INTO vocab_tri(vocab_tri) VALUES ('rebuild')", []]];
}
