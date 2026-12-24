// Folders: the folder view, suggested destinations and auto-sort rules (docs/progress/V2-W4-FOLDERS-ENGINE.md).
// Port of mac/sift/core/folders.py (vectors: tests/vectors/folders.json, tools/gen_vectors_folders.py). Pure: SQL texts and
// decisions, no I/O.
//
// `base` is the path of a folder as files.folder stores it: '/Users/u/Documents/Taxes' on the Mac, '/<folder name>/Taxes' in the
// browser. files.folder compares without case (COLLATE NOCASE), so folders whose names differ only in case are one folder here,
// as in the `in:` filter.
//
// - Folder view: planFolderCounts / planFolderGone -> folderView.
// - Suggested destinations: similarFeatures -> planSimilar -> rankDestinations.
// - Auto-sort rules: validRules -> planRule -> pickMoves. They only choose files and folders: the organize planner makes the
//   preview, the executor moves the files.
import { nameKey, splitName, windowsName, MAX_STEM_CP, MAX_BYTES } from './naming.js';
import { collapseWs, cps, pyLStrip, pyRound, pyRStrip, pyStrip } from './identifiers.js';
import { ORDERS } from './plan.js';
import { BITS } from './categories.js';

const LIVE = "('ok', 'offline')";
const DAY_S = 86400;
const SAFE_QUERY = /^[\p{L}\p{N}_.\-/]+$/u;
const enc = new TextEncoder();
const qs = (n) => new Array(n).fill('?').join(', ');
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
/** Code point order, as Python compares strings. */
const cmpStr = (a, b) => {
  if (a === b) return 0;
  const x = cps(a), y = cps(b);
  for (let i = 0; i < x.length && i < y.length; i++) if (x[i] !== y[i]) return x[i].codePointAt(0) - y[i].codePointAt(0);
  return x.length - y.length;
};

// A unary + keeps SQLite off an index: the more selective one is meant (files_status, files_cats, file_tags, files_kind_date),
// not a walk over a whole added folder. GROUP BY draws SQLite to an index as well, hence the + there.

// ------------------------------------------------------------------------------------------------- names

/** Sort key of a folder name as Finder orders it: without case, runs of digits by their value ('Week 2' < 'Week 10'). */
export function naturalKey(name) {
  return (nameKey(name).match(/[0-9]+|[^0-9]+/g) || []).map((run) => {
    if (run[0] < '0' || run[0] > '9') return [1, 0, run];
    const n = run.replace(/^0+/, '');
    return [0, n.length, n];
  });
}

export function compareNatural(a, b) {
  const x = naturalKey(a), y = naturalKey(b);
  for (let i = 0; i < x.length && i < y.length; i++) {
    const d = x[i][0] - y[i][0] || x[i][1] - y[i][1] || cmpStr(x[i][2], y[i][2]);
    if (d) return d;
  }
  return x.length - y.length || cmpStr(a, b);
}

const WIN_CHARS = /[<>:"/\\|?*\x00-\x1f]/g;

/** A folder name the user typed, cleaned like a file name but without an extension ('Dr. Smith' stays). '' when nothing usable
 * is left. */
export function cleanFolderName(name, windows = false) {
  let s = (typeof name === 'string' ? name : '').normalize('NFC');
  if (windows) s = s.replace(WIN_CHARS, '');
  s = collapseWs(s.replace(/\u00b7/g, ' ').replace(/[/:\x00]/g, '').replace(/[\x00-\x1f\x7f]/g, ''));
  s = pyStrip(pyLStrip(s, '.'));
  s = pyRStrip(cps(s).slice(0, MAX_STEM_CP).join(''));
  while (s && enc.encode(s).length > MAX_BYTES) s = pyRStrip(cps(s).slice(0, -1).join(''));
  if (windows && s) s = s.replace(/^ +/, '').replace(/[. ]+$/, '') ? windowsName(s) : '';
  return s;
}

/** name, or 'name (2)', 'name (3)' ... whose nameKey is not taken (a folder has no extension to keep at the end). */
export function freeFolderName(name, takenKeys) {
  const taken = takenKeys instanceof Set || takenKeys instanceof Map ? takenKeys : new Set(takenKeys);
  let out = name;
  for (let n = 2; taken.has(nameKey(out)); n++) out = `${name} (${n})`;
  return out;
}

/** 'a//b/' -> 'a/b' (NFC). null when it is not a path inside the folder ('..', NUL, not a string). */
export function cleanRel(rel) {
  if (rel === null || rel === undefined) return '';
  if (typeof rel !== 'string' || rel.includes('\x00')) return null;
  const parts = rel.normalize('NFC').split('/').filter((p) => p !== '' && p !== '.');
  return parts.includes('..') ? null : parts.join('/');
}

export const joinBase = (base, rel) => (rel ? `${base}/${rel}` : base);

/** The path of `folder` below `base` ('' for base itself), null when it is not in it. */
export function relOf(folder, base) {
  const a = nameKey(folder), b = nameKey(base);
  if (a === b) return '';
  return a.startsWith(`${b}/`) ? folder.slice(base.length + 1) : null;
}

/** The search text that keeps a search inside this folder. */
export function folderQuery(base) {
  return SAFE_QUERY.test(base) ? `in:${base}` : quotedIn(base);
}

/** `in:"…"` for a folder's name or path; a quote in it is doubled (§8.1). */
export const quotedIn = (folder) => `in:"${String(folder).replace(/"/g, '""')}"`;

// ------------------------------------------------------------------------------------------------- folder view

/** Every folder below base: base + '/' <= folder < base + '0' ('0' is the character after '/'). */
const span = (base) => [`${base}/`, `${base}0`];

/** Rows {folder, n} of base and every folder below it that holds files (rows of any status). */
export function planFolderCounts(base) {
  return ['SELECT f.folder AS folder, count(*) AS n FROM files f WHERE f.folder = ? GROUP BY f.folder UNION ALL ' +
    'SELECT f.folder, count(*) FROM files f WHERE f.folder > ? AND f.folder < ? GROUP BY f.folder', [base, ...span(base)]];
}

/** The same for the rows that are not live (missing, trashed): few, and found through the index on status. */
export function planFolderGone(base) {
  return ["SELECT f.folder AS folder, count(*) AS n FROM files f WHERE f.status <> 'ok' AND f.status <> 'offline' AND " +
    '(+f.folder = ? OR (+f.folder > ? AND +f.folder < ?)) GROUP BY +f.folder', [base, ...span(base)]];
}

/** {files, total, folders: [{name, files, total, hasFolders, project}]}: files directly in base, files in it and below, and its
 * direct subfolders in natural order. disk: the names of the folders on the disk (null: not read), so that folders without a file
 * Sift knows are there too (hasFolders null = not known). projects: {folder name: kind} of the code projects here. */
export function folderView(base, rows, gone, disk = null, projects = null) {
  const less = new Map();
  for (const r of gone) { const k = nameKey(r.folder); less.set(k, (less.get(k) || 0) + Number(r.n)); }
  let files = 0, total = 0;
  const subs = new Map();
  for (const r of rows) {
    const n = Number(r.n) - (less.get(nameKey(r.folder)) || 0);
    const rel = relOf(r.folder, base);
    if (n <= 0 || rel === null) continue;
    total += n;
    if (rel === '') { files += n; continue; }
    const i = rel.indexOf('/');
    const head = i < 0 ? rel : rel.slice(0, i);
    const k = nameKey(head);
    let s = subs.get(k);
    if (!s) { s = { name: head, files: 0, total: 0, hasFolders: false }; subs.set(k, s); }
    s.total += n;
    if (i >= 0 && i < rel.length - 1) s.hasFolders = true; else s.files += n;
  }
  for (const name of disk || []) if (!subs.has(nameKey(name))) subs.set(nameKey(name), { name, files: 0, total: 0, hasFolders: null });
  const kinds = new Map(Object.entries(projects || {}).map(([k, v]) => [nameKey(k), v]));
  const folders = [...subs].map(([k, s]) => ({ ...s, project: kinds.get(k) ?? null }));
  folders.sort((a, b) => compareNatural(a.name, b.name));
  return { files, total, folders };
}

function inFolder(base, deep) {
  if (deep) return ['(f.folder = ? OR (f.folder > ? AND f.folder < ?))', [base, ...span(base)]];
  return ['f.folder = ?', [base]];
}

export function planFolderTotal(base, deep = false) {
  const [w, p] = inFolder(base, deep);
  return [`SELECT count(*) AS n FROM files f WHERE ${w} AND f.status IN ${LIVE}`, p];
}

/** One page of the live files directly in base (deep: in every folder below as well): ids in the order of the search's sort
 * values; any other value is 'name'. */
export function planFolderFiles(base, sort = 'name', limit = 100, offset = 0, deep = false) {
  const [w, p] = inFolder(base, deep);
  const order = Object.hasOwn(ORDERS, String(sort)) ? ORDERS[sort] : ORDERS.name;
  return [`SELECT f.id FROM files f WHERE ${w} AND f.status IN ${LIVE} ORDER BY ${order} LIMIT ? OFFSET ?`,
    [...p, Math.trunc(limit), Math.trunc(offset)]];
}

// ------------------------------------------------------------------------------------------------- suggested destinations

const WEIGHTS = { tag: 4.0, name: 3.0, category: 2.0, type: 1.0 };
const SCAN_ROWS = 5000;                 // at most this many (newest) files per signal: a hint needs no more
const CANDIDATES = 40;                  // folders kept per signal
const MAX_WORDS = 6;
const MIN_SCORE = 0.3;
const TRANSIT = new Set(['downloads', 'desktop', 'tmp', 'temp', 'inbox', 'untitled folder', 'new folder', '_sift trash', '.trash']);
const STOP_WORDS = new Set(('about after again also copy draft file files final from have image into last more note notes only other ' +
  'over photo picture scan scanned screen screenshot shot that their then there this untitled version video voice what when with ' +
  'your recording document documents page pages januar january february march april june july august september october november ' +
  'december monday tuesday wednesday thursday friday saturday sunday iphone samsung apple whatsapp signal telegram').split(' '));
const CATEGORY_WORDS = { screenshot: 'screenshots', photo: 'photos', scan: 'scans', receipt: 'receipts', recording: 'recordings',
  music: 'music', 'screen-recording': 'screen recordings' };

/** Words of at least four letters, folded, that say something about a file ('Invoice_ACME-0231' -> invoice, acme). */
export function wordsOf(text) {
  const out = [];
  for (const w of nameKey(text || '').match(/\p{L}+/gu) || []) {
    if (cps(w).length >= 4 && !STOP_WORDS.has(w) && !out.includes(w)) out.push(w);
  }
  return out;
}

/** Keys by count (ties by name) that at least `need` files have. */
function top(counts, need, most) {
  return [...counts].sort((a, b) => b[1] - a[1] || cmpStr(a[0], b[0])).filter(([, n]) => n >= need).map(([k]) => k).slice(0, most);
}

/** files: the chosen rows {name, smart_title, ext, cats}; tags: per file, its tag names. What a third of them share (all of them,
 * for one file). */
export function similarFeatures(files, tags) {
  const need = Math.max(1, files.length / 3);
  const ct = new Map(), cw = new Map(), ce = new Map(), cc = new Map();
  const add = (m, k) => m.set(k, (m.get(k) || 0) + 1);
  files.forEach((f, i) => {
    if (i >= tags.length) return;
    for (const t of tags[i]) add(ct, t);
    for (const w of new Set([...wordsOf(splitName(f.name || '')[0]), ...wordsOf(f.smart_title)])) add(cw, w);
    if (f.ext) add(ce, f.ext);
    for (const [c, bit] of Object.entries(BITS)) if (Number(f.cats || 0) & bit) add(cc, c);
  });
  return { tags: top(ct, need, 5), words: top(cw, need, MAX_WORDS), exts: top(ce, need, 3), cats: top(cc, need, 2) };
}

function group(inner, params, ids, rootIds) {
  const where = `f.status = 'ok' AND +f.root_id IN (${qs(rootIds.length)}) AND f.id NOT IN (${qs(ids.length)})`;
  return [`SELECT root_id, min(folder) AS folder, count(*) AS n FROM (SELECT f.root_id, f.folder FROM ${inner} AND ${where} ` +
    `ORDER BY f.id DESC LIMIT ${SCAN_ROWS}) GROUP BY root_id, folder ORDER BY n DESC, folder LIMIT ${CANDIDATES}`,
  [...params, ...rootIds, ...ids]];
}

/** -> [[signal, sql, params]]: rows {root_id, folder, n}, the folders with the most files that share it. */
export function planSimilar(feat, ids, rootIds) {
  const out = [];
  if (!rootIds.length) return out;
  if (feat.tags.length) {
    out.push(['tag', ...group('files f WHERE f.id IN (SELECT ft.file_id FROM file_tags ft JOIN tags t ON t.id = ft.tag_id ' +
      `WHERE t.name IN (${qs(feat.tags.length)}))`, feat.tags, ids, rootIds)]);
  }
  if (feat.words.length) {
    const expr = `{name title} : (${feat.words.map((w) => `"${w}"`).join(' OR ')})`;
    out.push(['name', ...group('fts_docs CROSS JOIN files f ON f.id = fts_docs.rowid WHERE fts_docs MATCH ?', [expr], ids, rootIds)]);
  }
  if (feat.cats.length) {
    const mask = feat.cats.reduce((a, c) => a + BITS[c], 0);
    out.push(['category', ...group('files f WHERE f.id IN (SELECT c.id FROM files c WHERE c.cats <> 0 AND c.cats & ? <> 0)', [mask], ids, rootIds)]);
  }
  if (feat.exts.length) out.push(['type', ...group(`files f WHERE f.ext IN (${qs(feat.exts.length)})`, feat.exts, ids, rootIds)]);
  return out;
}

/** Rows {folder, n}: files directly in each of these folders. */
export function planTotals(folders) {
  return [`SELECT min(f.folder) AS folder, count(*) AS n FROM files f WHERE f.folder IN (${qs(folders.length)}) ` +
    "AND f.status = 'ok' GROUP BY f.folder", [...folders]];
}

const nOf = (n, one, many) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

function reasonOf(signal, n, feat) {
  if (signal === 'tag') return `${nOf(n, 'file', 'files')}${feat.tags.length === 1 ? ` tagged \u201c${feat.tags[0]}\u201d` : ' with the same tags'} here`;
  if (signal === 'name') return `${nOf(n, 'file with a similar name', 'files with similar names')} here`;
  if (signal === 'category') {
    const c = feat.cats[0];
    return `${feat.cats.length === 1 && c !== 'music' ? nOf(n, c.replace(/-/g, ' '), CATEGORY_WORDS[c]) : nOf(n, 'similar file', 'similar files')} here`;
  }
  const e = feat.exts[0].toUpperCase();
  return `${feat.exts.length === 1 ? nOf(n, `${e} file`, `${e} files`) : nOf(n, 'file of this type', 'files of these types')} here`;
}

/** Is the folder `rel` a code project or inside one? roots: nameKeys of the project folders ('' = everything). */
export function inProject(rel, roots) {
  if (roots.has('')) return true;
  let p = nameKey(rel);
  while (p) {
    if (roots.has(p)) return true;
    p = p.slice(0, Math.max(0, p.lastIndexOf('/')));
  }
  return false;
}

const NONE = new Set();

/** found: [[signal, rows]] of planSimilar; totals: rows of planTotals; ctx: {bases: {root id: base}, from: [folders the chosen
 * files are in], projects: {root id: [project folders]}, inProject: some chosen file is in a project}. A folder is as good as the
 * part of its files that are like the chosen ones, a little better with more of them. Folders where files only pass through
 * (Downloads, Desktop, the added folder itself) come last, folders inside code projects do not come at all unless the files are
 * from one. -> [{rootId, rel, files, count, why, reason, score}], best first. */
export function rankDestinations(feat, found, totals, ctx, limit = 5) {
  const total = new Map(totals.map((r) => [nameKey(r.folder), Number(r.n)]));
  const here = new Set((ctx.from || []).map(nameKey));
  const proj = new Map(Object.entries(ctx.projects || {}).map(([k, v]) => [k, new Set(v.map(nameKey))]));
  const cand = new Map();
  for (const [signal, rows] of found) {
    for (const r of rows) {
      const key = nameKey(r.folder);
      let c = cand.get(key);
      if (!c) { c = { folder: r.folder, root: String(r.root_id), by: new Map() }; cand.set(key, c); }
      c.by.set(signal, (c.by.get(signal) || 0) + Number(r.n));
    }
  }
  const mine = new Set([...feat.words, ...feat.tags, ...feat.cats.map((c) => CATEGORY_WORDS[c])].flatMap(wordsOf));
  const out = [];
  for (const [key, c] of cand) {
    const base = Object.hasOwn(ctx.bases, c.root) ? ctx.bases[c.root] : null;
    const rel = base !== null ? relOf(c.folder, base) : null;
    if (rel === null || (here.size === 1 && here.has(key))) continue;
    if (!ctx.inProject && inProject(rel, proj.get(c.root) || NONE)) continue;
    const parts = nameKey(rel).split('/');
    if (parts[0] === '_sift trash') continue;
    const nAll = Math.max(total.get(key) || 0, ...c.by.values());
    let score = 0, why = '', best = -1;
    for (const [signal, n] of c.by) {
      const s = WEIGHTS[signal] * (n / nAll) * (n / (n + 2));
      score += s;
      if (s > best) { best = s; why = signal; }
    }
    const last = parts[parts.length - 1];
    if (wordsOf(last).some((w) => mine.has(w))) score += 1.5;
    if (!rel || TRANSIT.has(last) || TRANSIT.has(parts[0])) score *= 0.25;
    score = pyRound(score, 6);
    if (score < MIN_SCORE) continue;
    out.push({ rootId: Number(c.root), rel, files: nAll, count: c.by.get(why), why, reason: reasonOf(why, c.by.get(why), feat), score });
  }
  out.sort((a, b) => b.score - a.score || b.files - a.files || cmpStr(a.rel, b.rel) || a.rootId - b.rootId);
  return out.slice(0, limit);
}

// ------------------------------------------------------------------------------------------------- auto-sort rules

export const MAX_RULES = 50;
const MAX_AGE_DAYS = 36500;
/** The groups of filetypes.json. */
export const KIND_GROUPS = Object.freeze(['photos', 'videos', 'audio', 'documents', 'code', 'archives', 'other']);
const TEMPLATES = [null, '{yyyy}', '{yyyy}/{mm}'];
const RULE_KEYS = ['id', 'name', 'enabled', 'match', 'from', 'dest', 'template'];
const MATCH_KEYS = ['kinds', 'tags', 'olderThanDays', 'project'];

const only = (o, keys) => Object.keys(o).every((k) => keys.includes(k));
const text = (v, most) => typeof v === 'string' && v.length > 0 && cps(v).length <= most && pyStrip(v) !== '' && !v.includes('\x00');
const texts = (v, most, length) => Array.isArray(v) && v.length > 0 && v.length <= most && v.every((x) => text(x, length));
const relText = (v) => (v.rel === undefined ? '' : v.rel);
const place = (v) => isObj(v) && only(v, ['rootId', 'rel']) && Number.isInteger(v.rootId) && v.rootId > 0 &&
  typeof relText(v) === 'string' && cps(relText(v)).length <= 4096 && cleanRel(relText(v)) !== null;

/** What is wrong with one rule, in words, or null. Rule: {id, name, enabled, match: {kinds?, tags?, olderThanDays?, project?},
 * from?: {rootId, rel} | null, dest: {rootId, rel}, template?: '{yyyy}' | '{yyyy}/{mm}' | null}. */
export function ruleProblem(r) {
  if (!isObj(r) || !only(r, RULE_KEYS)) return 'a rule is {id, name, enabled, match, from, dest, template}';
  if (typeof r.id !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(r.id)) return 'a rule needs an id';
  if (typeof r.name !== 'string' || cps(r.name).length > 80) return 'a rule needs a name of at most 80 characters';
  if (typeof r.enabled !== 'boolean') return 'enabled must be true or false';
  const m = r.match;
  if (!isObj(m) || !only(m, MATCH_KEYS) || !Object.keys(m).length) return 'a rule needs something to match: kinds, tags, olderThanDays or project';
  if ('kinds' in m && !(texts(m.kinds, 20, 40) && m.kinds.every((k) => KIND_GROUPS.includes(k)))) return 'unknown file type';
  if ('tags' in m && !texts(m.tags, 20, 40)) return 'tags must be a list of tag names';
  if ('olderThanDays' in m && !(Number.isInteger(m.olderThanDays) && m.olderThanDays >= 1 && m.olderThanDays <= MAX_AGE_DAYS)) {
    return 'olderThanDays must be a number of days';
  }
  if ('project' in m && !text(m.project, 255)) return 'project must be the name of a code project';
  if ((r.from ?? null) !== null && !place(r.from)) return 'from must be {rootId, rel}';
  if (!place(r.dest)) return 'dest must be {rootId, rel}';
  if (!TEMPLATES.includes(r.template ?? null)) return "template must be '{yyyy}', '{yyyy}/{mm}' or null";
  if (!cleanRel(r.dest.rel) && (r.template ?? null) === null) return 'choose a folder to move the files to';
  if (nameKey(cleanRel(r.dest.rel)).split('/')[0] === '_sift trash') return "files can't be sorted into _Sift Trash";
  return null;
}

/** The value of the setting organize.rules: at most 50 good rules with different ids. */
export function validRules(v) {
  return Array.isArray(v) && v.length <= MAX_RULES && v.every((r) => ruleProblem(r) === null) && new Set(v.map((r) => r.id)).size === v.length;
}

/** {rootId, rel} of the folder a rule looks in: `from`, else the whole added folder its destination is in. */
export function ruleSource(rule) {
  const src = rule.from ?? null;
  return src === null ? { rootId: rule.dest.rootId, rel: '' } : { rootId: src.rootId, rel: cleanRel(src.rel) || '' };
}

/** The files a rule is about, oldest first: rows {id, root_id, folder, kind}. base: the folder of ruleSource. Files Sift keeps
 * private, and files that are not there now, are never in it. */
export function planRule(rule, base, now, shared) {
  const m = rule.match;
  const src = ruleSource(rule);
  const where = ['+f.root_id = ?', "f.status = 'ok'", 'f.sensitivity <> 1', "f.kind NOT IN ('app', 'folder')"];
  const params = [src.rootId];
  if (src.rel) { const [w, p] = inFolder(base, true); where.push(w); params.push(...p); }
  if (m.kinds) {
    const kinds = m.kinds.flatMap((g) => shared.filetypes.groups[g].kinds);
    where.push(`f.kind IN (${qs(kinds.length)})`);
    params.push(...kinds);
  }
  if (m.tags) {
    where.push(`f.id IN (SELECT ft.file_id FROM file_tags ft JOIN tags t ON t.id = ft.tag_id WHERE t.name IN (${qs(m.tags.length)}))`);
    params.push(...m.tags);
  }
  if (m.olderThanDays) { where.push('f.best_date < ?'); params.push(now - m.olderThanDays * DAY_S); }
  if (m.project) where.push("f.kind NOT IN ('code', 'data')");          // the code of a project stays where it is
  return [`SELECT f.id, f.root_id, f.folder, f.kind FROM files f WHERE ${where.join(' AND ')} ORDER BY f.best_date, f.id`, params];
}

const below = (key, dest) => (dest ? key.startsWith(`${dest}/`) : key !== '');
/** Is a file in folder `key` where the rule wants it? With a template the files right in the destination still go into their year;
 * what is in any folder below the destination stays. */
const settledIn = (key, dest, template) => below(key, dest) || (key === dest && !template);

/** Which file goes where. rules in order with their rows (planRule); bases: {root id: base}; projects: {root id: [{root, name}]}.
 * The first rule that is about a file decides, also when the file already is where that rule wants it: in the destination, or in a
 * folder below it (a folder the user made there is left alone). Files inside a code project are only taken by a rule that names the
 * project. -> {moves: [{id, rule, rootId, rel, template}], more: files past `limit`, settled: files already in place}. */
export function pickMoves(rules, rows, bases, projects, limit) {
  const keysOf = (want) => new Map(Object.entries(projects).map(([k, v]) => [k,
    new Set(v.filter((p) => want === null || nameKey(p.name) === want).map((p) => nameKey(p.root)))]));
  const roots = keysOf(null);
  const seen = new Set();
  const moves = [];
  let more = 0, settled = 0;
  rules.forEach((rule, i) => {
    if (i >= rows.length) return;
    const want = rule.match.project || null;
    const rel = cleanRel(rule.dest.rel) || '';
    const destRoot = rule.dest.rootId;
    const destKey = nameKey(rel);
    // a rule that empties a folder below its destination ("Documents/Inbox" -> "Documents") moves all it finds there
    const src = ruleSource(rule);
    const outOf = src.rootId === destRoot && below(nameKey(src.rel), destKey);
    const named = want ? keysOf(nameKey(want)) : roots;
    const template = rule.template ?? null;
    for (const r of rows[i]) {
      const id = Number(r.id), rid = String(r.root_id);
      if (seen.has(id) || !Object.hasOwn(bases, rid)) continue;
      const at = relOf(r.folder, bases[rid]);
      if (at === null || inProject(at, named.get(rid) || NONE) !== Boolean(want)) continue;
      seen.add(id);
      if (rid === String(destRoot) && !outOf && settledIn(nameKey(at), destKey, template)) { settled++; continue; }
      if (moves.length >= limit) { more++; continue; }
      moves.push({ id, rule: rule.id, rootId: destRoot, rel, template });
    }
  });
  return { moves, more, settled };
}
