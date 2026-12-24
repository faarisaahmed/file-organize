// Sift query language -> safe SQL + FTS5 MATCH (docs/SPEC.md §8.1). Owner: P01.
// Port of mac/sift/core/query_parser.py (vectors: tests/vectors/query.json), which is the source of truth.
//
// SAFETY MODEL (same as the Python parser)
//   * User text never reaches SQL: every value is a bound parameter.
//   * User text never reaches FTS5 syntax: each term is emitted as a "double-quoted string" with embedded quotes
//     doubled; only this module emits AND/OR/NOT/NEAR, parentheses, '*' and {column}: filters, and column names
//     come from a whitelist.
//   * Terms with no letter/digit tokenise to nothing in FTS5 and are dropped with a warning.
//   * Nothing ever throws.
//
// All indexes (chip spans, MAX_QUERY_CHARS, lengths) are Unicode code points, as in Python.
import { parsePeriod, ymd, MONTHS, WEEKDAYS, SEASONS } from './dates.js';
import { resolveAlias, displayName } from './lang.js';
import {
  PY_WS, pyIsSpace, pyStrip, pyLStrip, pyRStrip, pySplit, casefold, foldMarks, cps, pyIntDigits, asciiDigits,
} from './identifiers.js';

// --------------------------------------------------------------------------- vocabulary
export const FTS_TABLE = 'fts_docs';
export const FTS_COLUMNS = Object.freeze(['name', 'title', 'tags', 'labels', 'path', 'symbols', 'meta', 'content', 'ocr', 'transcript']);

export const FIELD_ALIASES = Object.freeze({
  name: ['name'], filename: ['name'], file: ['name'],
  title: ['title'],
  content: ['content'], body: ['content'], text: ['content', 'ocr'],
  ocr: ['ocr'], seen: ['ocr'],
  transcript: ['transcript'], said: ['transcript'], spoken: ['transcript'], heard: ['transcript'],
  path: ['path'], folder: ['path'],
  symbol: ['symbols'], sym: ['symbols'], def: ['symbols'],
  tags: ['tags'], looks: ['labels'], meta: ['meta'],
});
export const SCOPE_GROUPS = Object.freeze({
  name: 'name', filename: 'name', file: 'name',
  content: 'content', body: 'content',
  ocr: 'ocr', seen: 'ocr',
  said: 'transcript', transcript: 'transcript', spoken: 'transcript', heard: 'transcript',
  symbol: 'symbols', sym: 'symbols', def: 'symbols',
});
export const FILTER_KEYS = Object.freeze(['type', 'kind', 'ext', 'lang', 'language', 'tag', 'label', 'in', 'before', 'after',
  'date', 'modified', 'on', 'size', 'has', 'is']);
const SIZE_UNITS = { '': 1, b: 1, k: 1e3, kb: 1e3, m: 1e6, mb: 1e6, g: 1e9, gb: 1e9, t: 1e12, tb: 1e12 };
export const KIND_LABELS = Object.freeze({
  document: 'Documents', spreadsheet: 'Spreadsheets', presentation: 'Presentations', pdf: 'PDFs',
  image: 'Images', video: 'Videos', audio: 'Audio', code: 'Code', text: 'Text files',
  data: 'Data files', archive: 'Archives', ebook: 'Ebooks', email: 'Emails', font: 'Fonts',
  design: 'Designs', app: 'Apps', folder: 'Folders', other: 'Other files',
});
export const CATEGORY_BITS = Object.freeze({ screenshot: 1, photo: 2, scan: 4, receipt: 8, recording: 16, music: 32, 'screen-recording': 64 });
export const CATEGORY_LABELS = Object.freeze({
  screenshot: 'Screenshots', photo: 'Photos', scan: 'Scans & documents', receipt: 'Receipts',
  recording: 'Recordings', music: 'Music', 'screen-recording': 'Screen recordings',
});
const IS_ALIASES = {
  dup: 'duplicate', dupe: 'duplicate', dupes: 'duplicate', duplicates: 'duplicate',
  starred: 'favorite', star: 'favorite', favourite: 'favorite', fav: 'favorite',
  favorites: 'favorite', screenshots: 'screenshot', photos: 'photo', scans: 'scan',
  receipts: 'receipt', recordings: 'recording', 'screen-recordings': 'screen-recording',
  screenrecording: 'screen-recording',
};
export const IS_SQL = Object.freeze({
  favorite: 'f.favorite = 1',
  duplicate: "f.content_hash IN (SELECT content_hash FROM files WHERE content_hash IS NOT NULL AND " +
    "status = 'ok' GROUP BY content_hash HAVING COUNT(DISTINCT CASE WHEN inode IS NULL THEN " +
    "'i' || id ELSE root_id || ':' || inode END) > 1)",
  untagged: 'NOT EXISTS (SELECT 1 FROM file_tags ft WHERE ft.file_id = f.id)',
  tagged: 'EXISTS (SELECT 1 FROM file_tags ft WHERE ft.file_id = f.id)',
  missing: "f.status = 'missing'",
  unnamed: 'f.junk_name = 1',
  unreadable: "f.error IS NOT NULL AND f.error <> 'E_DATALESS'",
  private: 'f.sensitivity = 1',
});
const IS_LABELS = {
  favorite: 'Starred', duplicate: 'Duplicates', untagged: 'Untagged', tagged: 'Tagged',
  missing: 'Missing', unnamed: 'Badly named', unreadable: "Couldn't read", private: 'Private',
  ...CATEGORY_LABELS,
};
const HAS_SQL = {
  text: '(f.has_text = 1 OR f.has_ocr = 1)', ocr: 'f.has_ocr = 1', speech: 'f.has_speech = 1',
  tags: 'EXISTS (SELECT 1 FROM file_tags ft WHERE ft.file_id = f.id)', gps: 'f.gps = 1',
};
const HAS_ALIASES = { transcript: 'speech', audio: 'speech', tag: 'tags', location: 'gps' };
const HAS_LABELS = { text: 'Has text', ocr: 'Has text in images', speech: 'Has speech', tags: 'Has tags', gps: 'Has location' };
export const STATUS_DEFAULT = "f.status IN ('ok', 'offline')";

// macOS "smart quotes" (same length: spans stay valid)
const QUOTES = { '\u201c': '"', '\u201d': '"', '\u201e': '"', '\u00ab': '"', '\u00bb': '"', '\u2018': "'", '\u2019': "'" };
export const MAX_QUERY_CHARS = 2000;
export const MAX_TERMS = 64;
export const DEFAULT_NEAR = 10;
export const MIN_PREFIX = 3;
const NEAR_RE = /^NEAR(?:\/(\p{Nd}{1,3}))?$/u;
const OPERATOR_WORDS = new Set(['OR', '|', '||', 'AND', '&&', '&', 'NOT']);
const UNITS = ['day', 'days', 'week', 'weeks', 'month', 'months', 'year', 'years'];

// Natural phrases (v2, docs/V2-PLAN.md W3-QUERY). Each becomes a natural chip whose `raw` is the whole phrase, so a chip
// never depends on its neighbours: the search field may reorder chips and words without changing what they mean.
const NUMBER_WORDS = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
const MONTH_NAMES = [...Object.keys(MONTHS).filter((m) => m.length > 3 && m !== 'sept'), 'may'];
const TYPE_WORDS = {
  pdfs: ['type', 'pdf'], spreadsheets: ['type', 'spreadsheet'], slides: ['type', 'presentation'],
  slideshows: ['type', 'presentation'], presentations: ['type', 'presentation'],
  screenshots: ['is', 'screenshot'], recordings: ['is', 'recording'],
};
// '<word> files' (and '<language> scripts'). Only languages people name this way: 'case files' and 'harbour files' are words
const FILE_WORDS = ['pdf', 'text', 'audio', 'video', 'image', 'zip'];
const LANG_WORDS = ['python', 'javascript', 'typescript', 'java', 'kotlin', 'swift', 'rust', 'ruby', 'go', 'golang', 'php', 'perl',
  'html', 'css', 'sql', 'c++', 'c#', 'json', 'yaml', 'bash', 'shell', 'lua', 'scala', 'haskell', 'matlab',
  'markdown', 'xml', 'csv', 'dart'];
const SIZE_WORDS = { big: ['big', 4], large: ['big', 4], huge: ['huge', 20] };      // the largest 1/4 and 1/20 of their kind
const SIZED_WORDS = ['photos', 'pictures', 'images', 'videos', 'movies', 'documents', 'archives'];
const FILE_NAME = /^[^:]*[^.:]\.[a-z][a-z0-9]{1,4}$/;
const YEAR = /^[0-9]{4}$/;
const capital = (s) => s.slice(0, 1).toUpperCase() + s.slice(1);      // ASCII words only

const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const has = (o, k) => k !== null && k !== undefined && own(o, k);

// --------------------------------------------------------------------------- AST
class Term {
  constructor(text, { phrase = false, prefix = false, columns = null, near = null, group = null, fieldkey = null } = {}) {
    this.type = 'term';
    this.text = text; this.phrase = phrase; this.prefix = prefix; this.columns = columns; this.near = near;
    this.group = group; this.fieldkey = fieldkey;
  }
}
class Filter {
  constructor(key, sql, params, chip) { this.type = 'filter'; this.key = key; this.sql = sql; this.params = params; this.chip = chip; }
}
class Not {
  constructor(child) { this.type = 'not'; this.child = child; }
}
class And {
  constructor(children) { this.type = 'and'; this.children = children; }
}
class Or {
  constructor(children) { this.type = 'or'; this.children = children; }
}
const isT = (n, t) => n !== null && n !== undefined && n.type === t;
const makeLike = (node, kids) => (node.type === 'and' ? new And(kids) : new Or(kids));

/** The parsed query (tree + side data). */
export class ParsedQuery {
  constructor(tree, warnings = [], chips = [], terms = [], { short = [], hasMissing = false, q = '' } = {}) {
    this.tree = tree; this.warnings = warnings; this.chips = chips; this.terms = terms; this.short = short;
    this.hasMissing = hasMissing; this.q = q;
  }
}

/** The compiled query. toJSON() is CompiledQuery.to_json() of the Python twin. */
export class CompiledQuery {
  constructor(o) {
    this.match = o.match; this.where = o.where; this.params = o.params; this.namesMatch = o.namesMatch;
    this.namesPrefix = o.namesPrefix; this.warnings = o.warnings; this.chips = o.chips; this.terms = o.terms;
    this.sortHint = o.sortHint; this.scope = o.scope;
    this.plainTerms = o.plainTerms || [];   // positive top-level plain words (fuzzy, exact-name boost)
    this.q = o.q || '';
    this.fuzzyTerms = o.fuzzyTerms || [];   // §8.3 step 1 input (not in toJSON)
  }

  get isCompiledQuery() { return true; }

  toJSON() {
    // SPEC-GAP (Python twin): `namesPrefix` is added to the nine keys of §6.8.
    return {
      match: this.match, where: this.where, params: [...this.params], namesMatch: this.namesMatch,
      namesPrefix: this.namesPrefix, warnings: [...this.warnings], chips: this.chips.map((c) => ({ ...c, span: [...c.span] })),
      terms: [...this.terms], sortHint: this.sortHint, scope: this.scope,
    };
  }
}

// --------------------------------------------------------------------------- lexer
// token = [kind, value, extra, start, end]; kinds: word, phrase, lparen, rparen, neg. Q is a code-point array.
const WORD_END = new Set([' ', '\t', '\r', '\n', '(', ')', '"']);
const isSpace = (c) => c !== undefined && pyIsSpace(c);

function lexTagValue(Q, i) {
  const n = Q.length;
  const items = [];
  while (i < n) {
    if (Q[i] === '"') {
      let j = i + 1;
      const buf = [];
      while (j < n) {
        if (Q[j] === '"') {
          if (j + 1 < n && Q[j + 1] === '"') { buf.push('"'); j += 2; continue; }
          j += 1;
          break;
        }
        buf.push(Q[j]);
        j += 1;
      }
      items.push(buf.join(''));
      i = j;
    } else {
      let j = i;
      while (j < n && !isSpace(Q[j]) && Q[j] !== ',') j += 1;
      if (j > i) items.push(Q.slice(i, j).join(''));
      i = j;
    }
    if (i < n && Q[i] === ',') { i += 1; continue; }
    break;
  }
  return [items, i];
}

/** in:"…" from the character after the first quote: `""` is a quote in the folder's name. Returns [value, end index], or
 * null when no quote ends it (then the first quote does, as for every other field). */
function lexFolderValue(Q, i) {
  let value = '';
  for (;;) {
    const k = Q.indexOf('"', i);
    if (k === -1) return null;
    value += Q.slice(i, k).join('');
    if (Q[k + 1] !== '"') return [value, k + 1];
    value += '"';
    i = k + 2;
  }
}

const isNd = (c) => c !== undefined && /^\p{Nd}$/u.test(c);

function lex(Q, typing = false) {
  const toks = [];
  let i = 0;
  const n = Q.length;
  const S = (a, b) => Q.slice(a, b).join('');
  while (i < n) {
    const c = Q[i];
    if (isSpace(c)) {
      i += 1;
    } else if (c === '(') {
      toks.push(['lparen', '(', null, i, i + 1]); i += 1;
    } else if (c === ')') {
      toks.push(['rparen', ')', null, i, i + 1]); i += 1;
    } else if (c === '-' && i + 1 < n && !isSpace(Q[i + 1]) && Q[i + 1] !== ')' && (i === 0 || isSpace(Q[i - 1]) || Q[i - 1] === '(')) {
      toks.push(['neg', '-', null, i, i + 1]); i += 1;
    } else if (c === '"') {
      const start = i;
      let j = Q.indexOf('"', i + 1);
      let star = false, near = null;
      if (j === -1) {
        if (!typing) { i += 1; continue; }
        j = n; star = true;
      }
      const text = S(i + 1, j);
      i = Math.min(j + 1, n);
      if (Q[i] === '~' && isNd(Q[i + 1])) {
        let k = i + 1;
        while (k < n && k < i + 4 && isNd(Q[k])) k += 1;
        near = pyIntDigits(S(i + 1, k));
        i = k;
      } else if (i < n && Q[i] === '*') {
        star = true; i += 1;
      }
      toks.push(['phrase', text, { near, prefix: star }, start, i]);
    } else {
      const start = i;
      if (/^[tT]$/.test(Q[i]) && /^[aA]$/.test(Q[i + 1] || '') && /^[gG]$/.test(Q[i + 2] || '') && Q[i + 3] === ':' &&
          i + 4 < n && !isSpace(Q[i + 4])) {
        const [items, j] = lexTagValue(Q, i + 4);
        toks.push(['word', S(i, i + 4), { tag_values: items }, start, j]);
        i = Math.max(j, i + 1);
        continue;
      }
      let j = i;
      let fld = null;
      while (j < n && !WORD_END.has(Q[j]) && !isSpace(Q[j])) {
        if (Q[j] === ':' && fld === null && j > i && j + 1 < n && Q[j + 1] === '"') {
          const key = S(i, j);
          const folder = key.toLowerCase() === 'in' ? lexFolderValue(Q, j + 2) : null;
          if (folder) { fld = [key, folder[0]]; j = folder[1]; break; }
          let k = Q.indexOf('"', j + 2);
          if (k === -1) k = n;
          fld = [key, S(j + 2, k)];
          j = Math.min(k + 1, n);
          break;
        }
        j += 1;
      }
      if (fld) toks.push(['word', fld[0] + ':', { quoted_value: fld[1] }, start, j]);
      else toks.push(['word', S(i, j), null, start, j]);
      i = Math.max(j, i + 1);
    }
  }
  return toks;
}

// --------------------------------------------------------------------------- helpers
/** The ONLY way user text enters a MATCH expression: an FTS5 string literal. */
export function ftsQuote(s) {
  return '"' + s.replace(/"/g, '""') + '"';
}

const HAS_TOKEN = /[\p{L}\p{N}]/u;
const hasToken = (s) => HAS_TOKEN.test(s);

const SIZE_RX = new RegExp(`^(\\p{Nd}+(?:\\.\\p{Nd}+)?)${PY_WS}*([a-z]{0,2})$`, 'u');

class PyValueError extends Error {}

function parseSize(s) {
  const m = pyStrip(s).toLowerCase().match(SIZE_RX);
  if (!m || !own(SIZE_UNITS, m[2])) return null;
  const x = Number(asciiDigits(m[1])) * SIZE_UNITS[m[2]];
  if (!Number.isFinite(x)) throw new PyValueError('overflow'); // Python: int(inf) -> OverflowError
  return Math.min(Math.trunc(x), 2 ** 62);
}

const anyOf = (cond, values) => (values.length === 1 ? cond : `(${values.map(() => cond).join(' OR ')})`);

export function likeEscape(s) {
  return s.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

function inList(col, values) {
  if (values.length === 1) return `${col} = ?`;
  return `${col} IN (${values.map(() => '?').join(', ')})`;
}

function dedupe(seq) {
  const out = [];
  const seen = new Set();
  for (const x of seq) if (!seen.has(x)) { seen.add(x); out.push(x); }
  return out;
}

export function canonicalLabel(v) {
  return pyStrip(v.toLowerCase().replace(/[^a-z0-9]+/g, '_'), '_');
}

/** case + diacritics folding used for exact-name comparisons. */
export const fold = (s) => foldMarks(s || '');

/** str.partition(sep) */
function partition(s, sep) {
  const i = s.indexOf(sep);
  return i < 0 ? [s, '', ''] : [s.slice(0, i), sep, s.slice(i + sep.length)];
}

// --------------------------------------------------------------------------- filters
function chip(key, value, label, raw, span, natural = false) {
  return { key, value, label, raw, span: [span[0], span[1]], natural, negated: false };
}

function makeFilter(key, value, ctx, raw, span, tagValues = null) {
  try {
    return makeFilterUnsafe(key, value, ctx, raw, span, tagValues);
  } catch (e) {
    if (e instanceof PyValueError || e instanceof RangeError) {
      ctx.warnings.push(`could not understand '${key}:${value}'`);
      return null;
    }
    throw e;
  }
}

function dateLabel(key, value) {
  if (key === 'before') return `Before ${value}`;
  if (key === 'after') return `After ${value}`;
  if (key === 'on') return `On ${value}`;
  if (key === 'modified') return `Modified ${value}`;
  return value;
}

const upperFirstCp = (s) => s.toUpperCase();

function makeFilterUnsafe(key, value, ctx, raw, span, tagValues) {
  key = key.toLowerCase();
  const sh = ctx.shared;
  const ft = sh.filetypes;
  const rawv = pyStrip(value);
  const v = rawv.toLowerCase();
  if (key === 'tag') {
    let tags = (tagValues !== null ? tagValues : rawv.split(',')).map((t) => pyStrip(t).normalize('NFC'));
    tags = dedupe(tags.filter((t) => t));
    if (!tags.length) {
      ctx.warnings.push("ignored empty filter 'tag:'");
      return null;
    }
    const sql = tags.length === 1
      ? 'f.id IN (SELECT ft.file_id FROM file_tags ft JOIN tags t ON t.id = ft.tag_id WHERE t.name = ? COLLATE NOCASE)'
      : `f.id IN (SELECT ft.file_id FROM file_tags ft JOIN tags t ON t.id = ft.tag_id WHERE t.name IN (${tags.map(() => '?').join(', ')}))`;
    return new Filter('tag', sql, tags, chip('tag', tags.join(','), 'Tag: ' + tags.join(', '), raw, span));
  }
  if (!v) {
    ctx.warnings.push(`ignored empty filter '${key}:'`);
    return null;
  }

  if (key === 'type' || key === 'kind') {
    let kinds = [], exts = [];
    const labels = [];
    for (const part of v.split(',').filter((p) => pyStrip(p)).map((p) => pyLStrip(pyStrip(p), '.'))) {
      if (key === 'kind') {
        if (ft.kinds.includes(part)) {
          kinds.push(part);
          labels.push(has(KIND_LABELS, part) ? KIND_LABELS[part] : part);
        } else {
          ctx.warnings.push(`unknown kind '${part}'`);
        }
        continue;
      }
      const alias = has(ft.typeAliases, part) ? ft.typeAliases[part] : null;
      if (alias !== null && alias.startsWith('kind:')) {
        const k = alias.slice(5);
        kinds.push(k);
        labels.push(has(KIND_LABELS, k) ? KIND_LABELS[k] : k);
      } else if (alias !== null) {
        kinds.push(...ft.groups[alias].kinds);
        labels.push(ft.groups[alias].label);
      } else if (/^[a-z0-9]{1,10}$/.test(part)) {
        exts.push(part);
        labels.push(part.toUpperCase());
      } else {
        ctx.warnings.push(`unknown type '${part}'`);
      }
    }
    kinds = dedupe(kinds); exts = dedupe(exts);
    const conds = [], params = [];
    if (kinds.length) { conds.push(inList('f.kind', kinds)); params.push(...kinds); }
    if (exts.length) { conds.push(inList('f.ext', exts)); params.push(...exts); }
    if (!conds.length) return null;
    const sql = conds.length === 1 ? conds[0] : '(' + conds.join(' OR ') + ')';
    return new Filter(key, sql, params, chip(key, rawv, dedupe(labels).join(' or '), raw, span));
  }

  if (key === 'ext') {
    const exts = dedupe(v.split(',').filter((p) => pyLStrip(pyStrip(p), '.')).map((p) => pyLStrip(pyStrip(p), '.')));
    if (!exts.length) return null;
    return new Filter('ext', inList('f.ext', exts), exts, chip('ext', rawv, exts.map((e) => e.toUpperCase()).join(', '), raw, span));
  }

  if (key === 'lang' || key === 'language') {
    let ids = [];
    const names = [];
    for (const p of v.split(',').filter((x) => pyStrip(x)).map((x) => pyStrip(x))) {
      let lid = resolveAlias(sh.languages, p);
      if (lid === null || lid === undefined) lid = p;
      ids.push(lid);
      names.push(displayName(sh.languages, lid) || lid);
    }
    ids = dedupe(ids);
    if (!ids.length) return null;
    return new Filter('lang', inList('f.lang', ids), ids, chip('lang', rawv, dedupe(names).join(', '), raw, span));
  }

  if (key === 'label') {
    const labs = dedupe(v.split(',').filter((p) => canonicalLabel(p)).map(canonicalLabel));
    if (!labs.length) return null;
    const minc = Number(sh.constants.labels.minIndexConfidence);
    const sql = `f.id IN (SELECT file_id FROM file_labels WHERE ${inList('label', labs)} AND confidence >= ? AND dismissed = 0)`;
    return new Filter('label', sql, [...labs, minc], chip('label', rawv, 'Looks like: ' + labs.join(', '), raw, span));
  }

  if (key === 'in') {
    let p = pyRStrip(rawv, '/');
    if (/^[A-Za-z]:(?:[\\/]|$)/.test(p)) {        // a Windows path; the index has it as /C:/Users/…
      p = `/${p[0].toUpperCase()}${pyRStrip(p.slice(1).replaceAll('\\', '/'), '/')}`;
    } else if (/^\\\\[^\\/?.]/.test(p)) {              // a folder of another computer: /UNC/server/share
      p = `/UNC/${pyRStrip(p.slice(2).replaceAll('\\', '/'), '/')}`;
    }
    if (p.startsWith('~')) {
      if (ctx.home === null || ctx.home === undefined) {
        ctx.warnings.push(`'~' paths are not available here: '${rawv}'`);
        return null;
      }
      p = pyRStrip(ctx.home, '/') + p.slice(1);
    }
    if (!p) {
      if (rawv.startsWith('/')) p = '/';
      else return null;
    }
    // an apostrophe came here straight, whichever was typed (QUOTES); a folder's name may have the curly one ("Bob’s")
    const names = p.includes("'") ? [p, p.replaceAll("'", '\u2019')] : [p];
    const tail = pyRStrip(rawv, '\\/').replaceAll('\\', '/');
    const label = 'In ' + (tail.slice(tail.lastIndexOf('/') + 1) || rawv);
    if (p.startsWith('/')) {
      if (p === '/') return new Filter('in', "f.folder LIKE ? ESCAPE '\\'", ['/%'], chip('in', rawv, label, raw, span));
      return new Filter('in', anyOf("(f.folder = ? OR f.folder LIKE ? ESCAPE '\\')", names), names.flatMap((s) => [s, likeEscape(s) + '/%']), chip('in', rawv, label, raw, span));
    }
    return new Filter('in', anyOf("(f.folder || '/') LIKE ? ESCAPE '\\'", names), names.map((s) => '%/' + likeEscape(s) + '/%'), chip('in', rawv, label, raw, span));
  }

  if (['before', 'after', 'date', 'modified', 'on'].includes(key)) {
    const col = key === 'modified' ? 'f.mtime' : 'f.best_date';
    const ckey = key === 'modified' ? 'modified' : 'date';
    if ((key === 'date' || key === 'modified' || key === 'on') && v.includes('..')) {
      const [a, , b] = partition(v, '..');
      const pa = a ? parsePeriod(a, ctx.now) : null;
      const pb = b ? parsePeriod(b, ctx.now) : null;
      if ((a && !pa) || (b && !pb) || !(pa || pb)) {
        ctx.warnings.push(`could not understand date range '${rawv}'`);
        return null;
      }
      const conds = [], params = [];
      if (pa) { conds.push(`${col} >= ?`); params.push(pa[0]); }
      if (pb) { conds.push(`${col} < ?`); params.push(pb[1]); }
      return new Filter(ckey, '(' + conds.join(' AND ') + ')', params, chip(ckey, rawv, dateLabel(key, rawv), raw, span));
    }
    const per = parsePeriod(v, ctx.now);
    if (!per) {
      ctx.warnings.push(`could not understand date '${rawv}'`);
      return null;
    }
    if (key === 'before') return new Filter(ckey, `${col} < ?`, [per[0]], chip(ckey, rawv, dateLabel(key, rawv), raw, span));
    if (key === 'after') return new Filter(ckey, `${col} >= ?`, [per[0]], chip(ckey, rawv, dateLabel(key, rawv), raw, span));
    return new Filter(ckey, `(${col} >= ? AND ${col} < ?)`, [per[0], per[1]], chip(ckey, rawv, dateLabel(key, rawv), raw, span));
  }

  if (key === 'size') {
    if (v.includes('..')) {
      const [a, , b] = partition(v, '..');
      const lo = a ? parseSize(a) : null;
      const hi = b ? parseSize(b) : null;
      if ((a && lo === null) || (b && hi === null) || (lo === null && hi === null)) {
        ctx.warnings.push(`could not understand size '${rawv}'`);
        return null;
      }
      const conds = [], params = [];
      if (lo !== null) { conds.push('f.size >= ?'); params.push(lo); }
      if (hi !== null) { conds.push('f.size <= ?'); params.push(hi); }
      return new Filter('size', '(' + conds.join(' AND ') + ')', params, chip('size', rawv, 'Size ' + v, raw, span));
    }
    const m = v.match(/^(>=|<=|>|<|=)?([^\n]+)$/u);
    const op = (m ? m[1] : null) || '~';
    const n = m ? parseSize(m[2]) : null;
    if (n === null) {
      ctx.warnings.push(`could not understand size '${rawv}'`);
      return null;
    }
    if (op === '~') {
      return new Filter('size', '(f.size BETWEEN ? AND ?)', [Math.trunc(n * 0.9), Math.trunc(n * 1.1)], chip('size', rawv, 'Size ~' + v, raw, span));
    }
    return new Filter('size', `f.size ${op} ?`, [n], chip('size', rawv, 'Size ' + v, raw, span));
  }

  if (key === 'has') {
    const vv = has(HAS_ALIASES, v) ? HAS_ALIASES[v] : v;
    if (!has(HAS_SQL, vv)) {
      ctx.warnings.push(`unknown 'has:${rawv}' (try text, ocr, speech, tags, gps)`);
      return null;
    }
    return new Filter('has', HAS_SQL[vv], [], chip('has', vv, HAS_LABELS[vv], raw, span));
  }

  if (key === 'is') {
    const vv = has(IS_ALIASES, v) ? IS_ALIASES[v] : v;
    if (has(CATEGORY_BITS, vv)) return new Filter('is', '(f.cats & ?) <> 0', [CATEGORY_BITS[vv]], chip('is', vv, IS_LABELS[vv], raw, span));
    if (!has(IS_SQL, vv)) {
      ctx.warnings.push(`unknown 'is:${rawv}'`);
      return null;
    }
    return new Filter('is', IS_SQL[vv], [], chip('is', vv, IS_LABELS[vv], raw, span));
  }
  return null;
}

// --------------------------------------------------------------------------- parser
class Parser {
  constructor(Q, toks, ctx, naturalDates, chips, typing = false) {
    this.Q = Q;
    this.typing = typing;
    // a query that holds a file name is looked up as typed: 'in 2023 report.docx' is a name, not a year and a word
    this.hasFileName = toks.some((t) => t[0] === 'word' && t[2] === null && FILE_NAME.test(t[1].toLowerCase()));
    this.toks = toks; this.i = 0;
    this.ctx = ctx;
    this.naturalDates = naturalDates;
    this.chips = chips;
    this.nterms = 0;
    this.bare = new Map();
    this.hasMissing = false;
  }

  get warnings() { return this.ctx.warnings; }

  S(a, b) { return this.Q.slice(a, b).join(''); }

  peek(k = 0) {
    return this.i + k < this.toks.length ? this.toks[this.i + k] : null;
  }

  parseExpr(depth = 0) {
    const items = [];
    while (this.peek() !== null) {
      if (this.peek()[0] === 'rparen') {
        if (depth) break;
        this.i += 1;
        continue;
      }
      const node = this.parseOr(depth);
      if (node !== null) items.push(node);
    }
    if (!items.length) return null;
    return items.length === 1 ? items[0] : new And(items);
  }

  isOr(t) {
    return t !== null && t[0] === 'word' && t[2] === null && (t[1] === 'OR' || t[1] === '|' || t[1] === '||');
  }

  parseOr(depth) {
    const alts = [];
    const first = this.parseUnary(depth);
    if (first !== null) alts.push(first);
    while (this.isOr(this.peek())) {
      this.i += 1;
      const nxt = this.peek();
      if (nxt === null || nxt[0] === 'rparen' || this.isOr(nxt)) continue;
      const node = this.parseUnary(depth);
      if (node !== null) alts.push(node);
    }
    if (!alts.length) return null;
    return alts.length === 1 ? alts[0] : new Or(alts);
  }

  parseUnary(depth) {
    const t = this.peek();
    if (t === null) return null;
    if (t[0] === 'neg' || (t[0] === 'word' && t[2] === null && t[1] === 'NOT')) {
      const negStart = t[3];
      this.i += 1;
      const nxt = this.peek();
      if (nxt === null || nxt[0] === 'rparen' || this.isOr(nxt)) return null;
      const child = this.parseUnary(depth);
      if (child === null) return null;
      if (isT(child, 'not')) {
        if (isT(child.child, 'filter')) child.child.chip.negated = false;
        return child.child;
      }
      if (isT(child, 'filter')) {
        const c = child.chip;
        c.negated = true;
        c.span[0] = negStart;
        c.raw = this.S(negStart, c.span[1]);
        c.label = 'Not ' + c.label;
      }
      return new Not(child);
    }
    if (t[0] === 'lparen') {
      this.i += 1;
      if (depth > 20) return null;
      const node = this.parseExpr(depth + 1);
      if (this.peek() !== null && this.peek()[0] === 'rparen') this.i += 1;
      return node;
    }
    if (t[0] === 'rparen') return null;
    let node = this.parseAtom();
    while (isT(node, 'term') && !node.prefix) {
      const op = this.peek();
      const m = op && op[0] === 'word' && op[2] === null ? op[1].match(NEAR_RE) : null;
      if (!m) break;
      this.i += 1;
      if (!this.plainTextNext()) break;
      const rhs = this.parseAtom();
      if (!isT(rhs, 'term')) break;
      const dist = m[1] !== undefined ? pyIntDigits(m[1]) : DEFAULT_NEAR;
      const words = pySplit(node.text + ' ' + rhs.text).filter(hasToken);
      node = new Term(words.join(' '), { near: Math.max(1, dist), columns: node.columns, group: node.group, fieldkey: node.fieldkey });
    }
    return node;
  }

  plainTextNext() {
    const t = this.peek();
    if (t === null) return false;
    if (t[0] === 'phrase') return true;
    if (t[0] !== 'word' || t[2] !== null || OPERATOR_WORDS.has(t[1]) || NEAR_RE.test(t[1])) return false;
    const [key, sep] = partition(t[1], ':');
    return !(sep && FILTER_KEYS.includes(key.toLowerCase()));
  }

  bareWord(k) {
    const t = this.peek(k);
    if (t !== null && t[0] === 'word' && t[2] === null) return t;
    return null;
  }

  naturalDate(tok) {
    const lw = tok[1].toLowerCase();
    const n1 = this.bareWord(0), n2 = this.bareWord(1);
    const w1 = n1 ? n1[1].toLowerCase() : null;
    const w2 = n2 ? n2[1].toLowerCase() : null;
    let phrase = null, used = 0;
    if ((lw === 'last' || lw === 'past') && w1 && isDigitStr(w1) && UNITS.includes(w2)) {
      phrase = `last-${w1}-${w2}`; used = 2;
    } else if ((lw === 'this' || lw === 'last' || lw === 'past') && ['week', 'month', 'year'].includes(w1)) {
      phrase = `${lw}-${w1}`; used = 1;
    } else if (lw === 'today' || lw === 'yesterday') {
      phrase = lw; used = 0;
    } else if (own(MONTHS, lw) && w1 && /^\p{Nd}{4}$/u.test(w1) && pyIntDigits(w1) >= 1900 && pyIntDigits(w1) <= 2200) {
      phrase = `${lw}-${w1}`; used = 1;
    }
    if (!phrase) return null;
    const per = parsePeriod(phrase, this.ctx.now);
    if (!per) return null;
    const end = used ? this.toks[this.i + used - 1][4] : tok[4];
    const span = [tok[3], end];
    const raw = this.S(span[0], span[1]);
    const words = cps(pySplit(raw).join(' '));
    const label = upperFirstCp(words.slice(0, 1).join('')) + words.slice(1).join('').toLowerCase();
    this.i += used;
    return new Filter('date', '(f.best_date >= ? AND f.best_date < ?)', [per[0], per[1]], chip('date', phrase, label, raw, span, true));
  }

  // -- natural phrases (v2). `k` are absolute token indexes; every *At returns the index after what it read.
  wordAt(k) {
    const t = this.toks[k];
    return t !== undefined && t[0] === 'word' && t[2] === null ? t[1].toLowerCase() : null;
  }

  /** A date phrase at token k -> [parsePeriod value, label, end] or null. After a link word ('in', 'from', 'since',
   * 'before', 'after') also a year, after in/from/since a month, after from/since a weekday. */
  periodAt(k, link = null) {
    const start = k;
    if (link && this.wordAt(k) === 'the') k += 1;
    const w0 = this.wordAt(k), w1 = this.wordAt(k + 1), w2 = this.wordAt(k + 2);
    let value = null, n = 0;
    if (w0 === null) return null;
    if (k > start && w0 !== 'last' && w0 !== 'past') return null;
    if ((w0 === 'last' || w0 === 'past') && w1 && /^[0-9]{1,4}$/.test(w1) && UNITS.includes(w2)) {
      value = `last-${w1}-${w2}`; n = 3;
    } else if (['this', 'last', 'past'].includes(w0) && ['week', 'month', 'year'].includes(w1)) {
      value = `${w0}-${w1}`; n = 2;
    } else if (w0 === 'today' || w0 === 'yesterday') {
      value = w0; n = 1;
    } else if (w0 === 'this' && w1 === 'morning') {
      value = 'this-morning'; n = 2;
    } else if ((w0 === 'this' || w0 === 'last') && has(SEASONS, w1)) {
      value = `${w0}-${w1}`; n = 2;
    } else if (w0 === 'last' && has(WEEKDAYS, w1)) {
      value = `last-${w1}`; n = 2;
    } else if (w2 === 'ago' && UNITS.includes(w1) && this.number(w0)) {
      value = `${this.number(w0)}-${w1}-ago`; n = 3;
    } else if ((own(MONTHS, w0) || own(SEASONS, w0)) && w1 && YEAR.test(w1)) {
      value = `${w0}-${w1}`; n = 2;
    } else if ((link === 'in' || link === 'from' || link === 'since') && MONTH_NAMES.includes(w0)) {
      value = `${w0}-${ymd(parsePeriod(w0, this.ctx.now)[0]).slice(0, 4)}`; n = 1;
    } else if ((link === 'from' || link === 'since') && own(WEEKDAYS, w0)) {
      value = w0; n = 1;
    } else if (link && YEAR.test(w0) && Number(w0) >= 1970 && Number(w0) <= Number(ymd(this.ctx.now).slice(0, 4))) {
      value = w0; n = 1;
    }
    if (value === null || !parsePeriod(value, this.ctx.now)) return null;
    const words = n === 1 ? value.split('-') : Array.from({ length: n }, (_, i) => this.wordAt(k + i));
    const label = words.map((w, i) => (own(WEEKDAYS, w) || own(MONTHS, w) || (own(SEASONS, w) && i === 0) ? capital(w) : w)).join(' ');
    return [value, label, k + n];
  }

  number(w) {
    if (own(NUMBER_WORDS, w)) return NUMBER_WORDS[w];
    return /^[0-9]{1,4}$/.test(w) ? Number(w) : null;
  }

  /** 'pdfs', 'screen recordings', 'python files' at token k -> [filter key, value, end] or null. */
  typeAt(k) {
    const w0 = this.wordAt(k), w1 = this.wordAt(k + 1);
    if (w0 === 'screen' && w1 === 'recordings') return ['is', 'screen-recording', k + 2];
    if (has(TYPE_WORDS, w0)) return [...TYPE_WORDS[w0], k + 1];
    if (FILE_WORDS.includes(w0) && w1 === 'files') return ['type', w0, k + 2];
    if (LANG_WORDS.includes(w0) && (w1 === 'files' || w1 === 'scripts')) return ['lang', w0, k + 2];
    return null;
  }

  /** The v2 phrase that starts at token k -> [Filter, end, keepTyping] or null. keepTyping: a month at the end of a query
   * still being typed filters already but shows no chip yet (its year may follow). */
  naturalPhrase(k) {
    const w0 = this.wordAt(k);
    if (w0 === null || this.hasFileName || NEAR_RE.test(k ? this.toks[k - 1][1] : '')) return null;
    let openMonth = false, key = null, value = null, label = null, end = k;
    const now = this.ctx.now;
    if (['in', 'from', 'since', 'before', 'after'].includes(w0)) {
      const p = this.periodAt(k + 1, w0);
      if (p === null) return null;
      [value, label, end] = p;
      key = w0 === 'since' ? 'after' : w0 === 'in' || w0 === 'from' ? 'date' : w0;
      openMonth = end === k + 2 && MONTH_NAMES.includes(this.wordAt(k + 1));
      if (w0 === 'from' && ['to', 'until', 'till'].includes(this.wordAt(end))) {
        const p2 = this.periodAt(end + 1, 'from');
        if (p2 && parsePeriod(value, now)[0] <= parsePeriod(p2[0], now)[0]) {
          openMonth = p2[2] === end + 2 && MONTH_NAMES.includes(this.wordAt(end + 1));
          value = `${value}..${p2[0]}`; label = `${label} to ${p2[1]}`; end = p2[2];
        }
      }
      if (key !== 'date') label = `${w0} ${label}`;
    } else if ((w0 === 'older' || w0 === 'newer') && this.wordAt(k + 1) === 'than') {
      const w2 = this.wordAt(k + 2), w3 = this.wordAt(k + 3);
      const n = w2 ? this.number(w2) : null;
      key = w0 === 'older' ? 'before' : 'after';
      if (n && UNITS.includes(w3)) {
        value = `${n}-${w3}`; label = `${w0} than ${w2} ${w3}`; end = k + 4;
      } else {
        const p = this.periodAt(k + 2, key);
        if (p === null) return null;
        value = p[0]; label = `${w0} than ${p[1]}`; end = p[2];
      }
    } else {
      const p = this.periodAt(k);
      if (p !== null) { key = 'date'; [value, label, end] = p; }
    }
    if (key === null) return this.naturalType(k, w0);
    const [span, raw] = this.phraseSpan(k, end);
    const f = makeFilter(key, value, { now, home: null, shared: this.ctx.shared, warnings: [] }, raw, span);
    if (f === null || this.nearAt(end)) return null;
    Object.assign(f.chip, { label: capital(label), natural: true });
    return [f, end, openMonth && this.typing && end === this.toks.length];
  }

  naturalType(k, w0) {
    const size = own(SIZE_WORDS, w0) ? SIZE_WORDS[w0] : null;
    let month = null;
    let t = this.typeAt(size ? k + 1 : k);
    if (size && t === null) {
      const w1 = this.wordAt(k + 1);
      if (w1 === 'files') t = ['', '', k + 2];
      else if (SIZED_WORDS.includes(w1)) t = ['type', w1, k + 2];
    } else if (t === null && MONTH_NAMES.includes(w0) && w0 !== 'may') {      // 'march pdfs'
      t = this.typeAt(k + 1);
      month = parsePeriod(w0, this.ctx.now);
    }
    if (t === null || this.nearAt(t[2])) return null;
    const [key, value, end] = t;
    const [span, raw] = this.phraseSpan(k, end);
    const f = key ? makeFilter(key, value, { now: this.ctx.now, home: null, shared: this.ctx.shared, warnings: [] }, raw, span)
      : new Filter('size', '1', [], chip('size', '', 'files', raw, span, true));
    if (f === null) return null;
    let name = f.chip.label;
    f.chip.natural = true;
    if (size) {
      const [word, part] = size;
      const pool = `FROM files f WHERE ${f.sql} AND ${STATUS_DEFAULT}`;
      f.sql = `(${f.sql} AND f.size >= (SELECT f.size ${pool} ORDER BY f.size DESC LIMIT 1 ` +
        `OFFSET (SELECT (count(*) - 1) / ${part} ${pool})))`;
      f.params = [...f.params, ...f.params, ...f.params];
      f.key = 'size';
      name = key === 'lang' ? `${name} files` : name === 'PDFs' ? name : name.toLowerCase();
      Object.assign(f.chip, { key: 'size', value: word, label: `${capital(w0)} ${name}` });
    } else if (month) {
      f.sql = `(${f.sql} AND f.best_date >= ? AND f.best_date < ?)`;
      f.params = [...f.params, month[0], month[1]];
      f.chip.label = `${name} from ${capital(w0)} ${ymd(month[0]).slice(0, 4)}`;
    }
    return [f, end, false];
  }

  nearAt(k) {
    const t = this.toks[k];
    return t !== undefined && t[0] === 'word' && t[2] === null && NEAR_RE.test(t[1]);
  }

  phraseSpan(k, end) {
    const span = [this.toks[k][3], this.toks[end - 1][4]];
    return [span, this.S(span[0], span[1])];
  }

  parseAtom() {
    const tok = this.toks[this.i];
    const [kind, val, extra, start, end] = tok;
    this.i += 1;
    if (kind === 'phrase') return this.term(val, { phrase: true, prefix: extra.prefix, near: extra.near });
    if (kind !== 'word') return null;
    if (extra === null && (OPERATOR_WORDS.has(val) || NEAR_RE.test(val))) return null;
    const tokIndex = this.i - 1;
    if (this.naturalDates && extra === null) {
      const f = this.naturalDate(tok);
      if (f !== null) {
        this.chips.push(f.chip);
        return f;
      }
      const got = this.naturalPhrase(tokIndex);
      if (got !== null) {
        this.i = got[1];
        if (!got[2]) this.chips.push(got[0].chip);
        return got[0];
      }
    }
    let [key, sep, value] = partition(val, ':');
    const lkey = key.toLowerCase();
    if (sep && key && (FILTER_KEYS.includes(lkey) || own(FIELD_ALIASES, lkey))) {
      const raw = this.S(start, end);
      if (FILTER_KEYS.includes(lkey)) {
        let f;
        if (extra !== null && 'tag_values' in extra) {
          f = makeFilter('tag', '', this.ctx, raw, [start, end], extra.tag_values);
        } else if (extra !== null && 'quoted_value' in extra) {
          if (lkey === 'tag') f = makeFilter('tag', '', this.ctx, raw, [start, end], [extra.quoted_value]);
          else f = makeFilter(lkey, extra.quoted_value, this.ctx, raw, [start, end]);
        } else {
          f = makeFilter(lkey, value, this.ctx, raw, [start, end]);
        }
        if (f !== null) {
          if (f.key === 'is' && f.chip.value === 'missing') this.hasMissing = true;
          this.chips.push(f.chip);
        }
        return f;
      }
      const quoted = extra !== null && 'quoted_value' in extra;
      if (quoted) value = extra.quoted_value;
      const prefix = !quoted && cps(value).length > 1 && value.endsWith('*');
      const t = this.term(prefix ? pyRStrip(value, '*') : value, {
        phrase: quoted, prefix, columns: FIELD_ALIASES[lkey], group: own(SCOPE_GROUPS, lkey) ? SCOPE_GROUPS[lkey] : null, fieldkey: lkey,
      });
      if (!quoted && t !== null) this.bare.set(tokIndex, t);
      return t;
    }
    if (extra !== null) {
      if ('tag_values' in extra) return null;   // 'tag:' handled above; unreachable
      return this.term(val + ' ' + extra.quoted_value, { phrase: true });
    }
    const prefix = cps(val).length > 1 && val.endsWith('*');
    const t = this.term(prefix ? pyRStrip(val, '*') : val, { prefix });
    if (t !== null) this.bare.set(tokIndex, t);
    return t;
  }

  term(text, { phrase = false, prefix = false, near = null, columns = null, group = null, fieldkey = null } = {}) {
    text = pyStrip(text);
    if (!hasToken(text)) {
      if (text) this.warnings.push(`ignored '${text}' (nothing searchable in it)`);
      return null;
    }
    this.nterms += 1;
    if (this.nterms > MAX_TERMS) {
      if (this.nterms === MAX_TERMS + 1) this.warnings.push(`query too long: only the first ${MAX_TERMS} terms are used`);
      return null;
    }
    if (near !== null) {
      const words = pySplit(text).filter(hasToken);
      if (words.length >= 2) return new Term(words.join(' '), { near: Math.max(1, near), columns, group, fieldkey });
    }
    return new Term(text, { phrase, prefix, columns, group, fieldkey });
  }
}

// Python str.isdigit(): decimal digits plus other digit characters (superscripts …).
const DIGIT_EXTRA = /^[\p{Nd}\u00b2\u00b3\u00b9\u2070\u2074-\u2079\u2080-\u2089\u2460-\u2468\u2474-\u247c\u2488-\u2490\u24ea\u24f5-\u24fd\u24ff\u2776-\u277e\u2780-\u2788\u278a-\u2792\u{10a40}-\u{10a43}\u{1f100}-\u{1f10a}]+$/u;
const isDigitStr = (s) => DIGIT_EXTRA.test(s);

function simplify(node) {
  if (isT(node, 'and') || isT(node, 'or')) {
    const kids = [];
    for (let c of node.children) {
      c = simplify(c);
      if (c === null) continue;
      if (c.type === node.type) kids.push(...c.children);
      else kids.push(c);
    }
    if (!kids.length) return null;
    return kids.length === 1 ? kids[0] : makeLike(node, kids);
  }
  if (isT(node, 'not')) {
    const c = simplify(node.child);
    if (c === null) return null;
    return isT(c, 'not') ? c.child : new Not(c);
  }
  return node ?? null;
}

function collectTerms(node, out, positive) {
  if (isT(node, 'term')) {
    if (positive) out.push(node);
  } else if (isT(node, 'not')) {
    collectTerms(node.child, out, !positive);
  } else if (isT(node, 'and') || isT(node, 'or')) {
    for (const c of node.children) collectTerms(c, out, positive);
  }
}

/** Remove the positive Terms for which pred(term) is true. Returns the removed Terms. */
export function dropTerms(pq, pred) {
  const doomed = pq.terms.filter(pred);
  if (!doomed.length) return [];
  const walk = (n) => {
    if (isT(n, 'term')) return doomed.includes(n) ? null : n;
    if (isT(n, 'filter')) return n;
    if (isT(n, 'not')) {
      const c = walk(n.child);
      return c === null ? null : new Not(c);
    }
    const kids = n.children.map(walk).filter((k) => k !== null);
    return kids.length ? makeLike(n, kids) : null;
  };
  pq.tree = pq.tree !== null ? simplify(walk(pq.tree)) : null;
  pq.terms = pq.terms.filter((t) => !doomed.includes(t));
  return doomed;
}

/** Parse user text. Never throws. `now`: unix seconds (local time zone). `home`: the user's home folder for '~'
 * paths (null in the browser). `prefixLast`: search-as-you-type (the last bare word becomes a prefix unless the
 * query ends in whitespace). Also accepts an options object as the third argument:
 * parse(q, now, {home, naturalDates, prefixLast, shared}). */
export function parse(q, now = null, home = null, naturalDates = true, prefixLast = false, shared = null) {
  if (home !== null && typeof home === 'object') {
    ({ home = null, naturalDates = true, prefixLast = false, shared = null } = home);
  }
  if (!shared) throw new TypeError('query.parse needs the shared JSON (constants, filetypes, languages, labels)');
  now = now === null || now === undefined ? Date.now() / 1000 : Number(now);
  const Q = cps(q || '').slice(0, MAX_QUERY_CHARS).map((c) => (own(QUOTES, c) ? QUOTES[c] : c === '\x00' ? ' ' : c));
  const text = Q.join('');
  const warnings = [];
  const chips = [];
  const ctx = { now, home, shared, warnings };
  const toks = lex(Q, prefixLast);
  const p = new Parser(Q, toks, ctx, naturalDates, chips, prefixLast);
  let tree;
  try {
    tree = simplify(p.parseExpr());
  } catch (e) {
    if (!(e instanceof RangeError)) throw e;   // stack overflow
    tree = null;
    warnings.push('query too complex');
  }
  const terms = [];
  collectTerms(tree, terms, true);
  if (prefixLast && Q.length && !pyIsSpace(Q[Q.length - 1]) && toks.length) {
    const last = p.bare.get(toks.length - 1);
    if (last !== undefined && terms.includes(last) && !last.phrase) last.prefix = true;
  }
  chips.sort((a, b) => a.span[0] - b.span[0]);
  const pq = new ParsedQuery(tree, warnings, chips, terms, { hasMissing: p.hasMissing, q: text });
  pq.short = dropTerms(pq, (t) => t.prefix && !t.phrase && t.near === null && cps(t.text).length < MIN_PREFIX);
  return pq;
}

// --------------------------------------------------------------------------- compiler
function termMatch(t) {
  let body;
  if (t.near !== null) body = 'NEAR(' + pySplit(t.text).map(ftsQuote).join(' ') + `, ${Math.trunc(t.near)})`;
  else body = ftsQuote(t.text) + (t.prefix ? '*' : '');
  if (t.columns && t.columns.length) {
    const cols = t.columns.filter((c) => FTS_COLUMNS.includes(c));
    return '{' + cols.join(' ') + '}: ' + body;
  }
  return body;
}

function pureText(node) {
  if (isT(node, 'term')) return true;
  if (isT(node, 'filter')) return false;
  if (isT(node, 'not')) return pureText(node.child);
  return node.children.every(pureText);
}

function matchExpr(node) {
  if (isT(node, 'term')) return termMatch(node);
  if (isT(node, 'or')) {
    const parts = node.children.map(matchExpr);
    return parts.some((x) => x === null) ? null : '(' + parts.join(' OR ') + ')';
  }
  if (isT(node, 'and')) {
    const pos = node.children.filter((c) => !isT(c, 'not')).map(matchExpr);
    const neg = node.children.filter((c) => isT(c, 'not')).map((c) => matchExpr(c.child));
    if (!pos.length || [...pos, ...neg].some((x) => x === null)) return null;
    let expr = '(' + pos.join(' AND ') + ')';
    if (neg.length) expr = '(' + expr + ' NOT (' + neg.join(' OR ') + '))';
    return expr;
  }
  return null;
}

function sqlExpr(node, params) {
  if (isT(node, 'filter')) {
    params.push(...node.params);
    return node.sql;
  }
  if (pureText(node) && !isT(node, 'not')) {
    const m = matchExpr(node);
    if (m !== null) {
      params.push(m);
      return `f.id IN (SELECT rowid FROM ${FTS_TABLE} WHERE ${FTS_TABLE} MATCH ?)`;
    }
  }
  if (isT(node, 'not')) return 'NOT (' + sqlExpr(node.child, params) + ')';
  if (isT(node, 'term')) {   // unreachable (a Term is pure text)
    params.push(termMatch(node));
    return `f.id IN (SELECT rowid FROM ${FTS_TABLE} WHERE ${FTS_TABLE} MATCH ?)`;
  }
  const op = isT(node, 'and') ? ' AND ' : ' OR ';
  return '(' + node.children.map((c) => sqlExpr(c, params)).join(op) + ')';
}

function topLevelPositiveTerms(tree) {
  if (tree === null) return [];
  const top = isT(tree, 'and') ? tree.children : [tree];
  return top.filter((c) => isT(c, 'term'));
}

export function compileQuery(pq) {
  const tree = pq.tree;
  let match = null;
  const where = [];
  const params = [];
  if (tree !== null) {
    const top = isT(tree, 'and') ? tree.children : [tree];
    const pos = [], neg = [], rest = [];
    for (const c of top) {
      if (isT(c, 'not') && pureText(c.child) && matchExpr(c.child) !== null) neg.push(matchExpr(c.child));
      else if (!isT(c, 'not') && pureText(c) && matchExpr(c) !== null) pos.push(matchExpr(c));
      else rest.push(c);
    }
    if (pos.length) {
      match = pos.join(' AND ');
      if (neg.length) match = '(' + match + ') NOT (' + neg.join(' OR ') + ')';
    } else {
      for (const m of neg) {
        where.push(`f.id NOT IN (SELECT rowid FROM ${FTS_TABLE} WHERE ${FTS_TABLE} MATCH ?)`);
        params.push(m);
      }
    }
    for (const c of rest) where.push(sqlExpr(c, params));
  }
  if (!pq.hasMissing) where.push(STATUS_DEFAULT);
  // names merge / names tier: top-level positive terms that are plain or name-restricted
  const plain = topLevelPositiveTerms(tree).filter((t) => t.near === null &&
    (t.columns === null || (t.columns.length === 1 && t.columns[0] === 'name')));
  const nm = plain.filter((t) => cps(t.text).length >= MIN_PREFIX).map((t) => ftsQuote(t.text));
  const namesMatch = nm.length ? nm.join(' AND ') : null;
  const namesPrefix = pq.short.length ? pq.short[pq.short.length - 1].text : null;
  // UI highlighting words
  const words = [];
  for (const t of [...pq.terms, ...pq.short]) {
    if (t.near !== null) words.push(...pySplit(t.text));
    else words.push(t.text);
  }
  const seen = new Set();
  const terms = [];
  for (const w of words) {
    const k = casefold(w);
    if (!seen.has(k)) { seen.add(k); terms.push(w); }
  }
  // scope (§8.1 delta 12)
  let scope = null;
  if (pq.terms.length) {
    const groups = new Set(pq.terms.map((t) => t.group));
    if (groups.size === 1 && !groups.has(null)) scope = [...groups][0];
  }
  const sortHint = match === null && namesMatch === null && namesPrefix === null ? 'newest' : 'relevance';
  return new CompiledQuery({
    match, where: where.length ? where.join(' AND ') : '1', params, namesMatch, namesPrefix,
    warnings: [...pq.warnings], chips: pq.chips, terms, sortHint, scope,
    plainTerms: plain.filter((t) => !t.prefix || cps(t.text).length >= MIN_PREFIX).map((t) => t.text), q: pq.q,
    fuzzyTerms: plain.filter((t) => !t.prefix && !t.phrase).map((t) => t.text),
  });
}

/** build(q, {now, home, naturalDates, prefixLast, shared}) -> CompiledQuery (parse + compile). */
export function build(q, opts = {}) {
  const o = opts || {};
  return compileQuery(parse(q, o.now ?? null, {
    home: o.home ?? null, naturalDates: o.naturalDates ?? true, prefixLast: o.prefixLast ?? false, shared: o.shared,
  }));
}
