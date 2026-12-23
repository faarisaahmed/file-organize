// The folder methods over a plain list of files in memory, for the sample engine (demo-engine.js) and the UI tests' FakeEngine
// (tests/web/lib.mjs): browseFolder, folderFiles, suggestDestinations and the auto-sort rules. Owner: W4-FOLDERS-ENGINE.
// The decisions are the real ones (core/folders.js); only the SQL is replaced by loops.
// files: [{id, rootId, relPath, folder, name, smartTitle, ext, group, tags, date, size, status}]
import { ERR, SiftError } from './contract.js';
import { cleanRel, folderQuery, folderView, pickMoves, rankDestinations, ruleProblem, ruleSource, similarFeatures, validRules, wordsOf } from './core/folders.js';
import { nameKey, splitName } from './core/naming.js';

const dirOf = (rel) => rel.slice(0, Math.max(0, rel.lastIndexOf('/')));
const lastOf = (rel) => rel.slice(rel.lastIndexOf('/') + 1);
const join = (a, b) => (b ? `${a}/${b}` : a);
const bad = (m) => new SiftError(ERR.BAD_REQUEST, m);
const live = (f) => f.status !== 'missing' && f.status !== 'trashed';
const group = (list, key) => { const m = new Map(); for (const x of list) m.set(key(x), (m.get(key(x)) || 0) + 1); return [...m].map(([folder, n]) => ({ folder, n })); };

export function relArg(rel) {
  const r = cleanRel(rel);
  if (r === null) throw bad('rel must be a folder inside the added folder');
  return r;
}

/** dirs: folders without files (made with createFolder), as paths below the added folder. */
export function browse(files, root, relIn, dirs = []) {
  const rel = relArg(relIn);
  const mine = files.filter((f) => f.rootId === root.id && live(f));
  const base = join(rootBase(files, root), rel);
  const v = folderView(base, group(mine, (f) => f.folder), [], dirs.filter((d) => dirOf(d) === rel).map(lastOf), {});
  return { rootId: root.id, rel, name: lastOf(rel) || root.name, exists: rel === '' || v.total > 0 || dirs.some((d) => d === rel || d.startsWith(`${rel}/`)),
    query: folderQuery(base), ...v, folders: v.folders.map((f) => ({ ...f, rel: rel ? `${rel}/${f.name}` : f.name })) };
}

/** The path of the added folder as Hit.folder has it. */
export function rootBase(files, root) {
  const f = files.find((x) => x.rootId === root.id);
  const d = f ? dirOf(f.relPath) : '';
  return f ? (d ? f.folder.slice(0, f.folder.length - d.length - 1) : f.folder) : root.path || `/${root.name}`;
}

const SORTS = {
  name: (a, b) => (nameKey(a.name) < nameKey(b.name) ? -1 : nameKey(a.name) > nameKey(b.name) ? 1 : a.id - b.id),
  newest: (a, b) => b.date - a.date || b.id - a.id,
  largest: (a, b) => b.size - a.size || b.id - a.id,
};

export function page(files, root, relIn, opts, hit) {
  const o = opts || {};
  const rel = relArg(relIn);
  const sort = o.sort || 'name';
  if (!Object.hasOwn(SORTS, sort)) throw bad("sort must be 'name', 'newest' or 'largest'");
  const limit = Math.min(o.limit ?? 100, 200);
  const offset = o.offset ?? 0;
  if (!(Number.isInteger(limit) && limit > 0 && Number.isInteger(offset) && offset >= 0)) throw bad('limit and offset must be integers');
  const list = files.filter((f) => f.rootId === root.id && live(f) && (dirOf(f.relPath) === rel || (o.deep === true && (rel === '' || f.relPath.startsWith(`${rel}/`))))).sort(SORTS[sort]);
  return { rootId: root.id, rel, sort, total: list.length, offset, limit, hits: list.slice(offset, offset + limit).map(hit) };
}

export function suggest(files, roots, ids, opts) {
  const chosen = ids.map((id) => files.find((f) => f.id === Number(id))).filter(Boolean);
  const root = chosen.length && roots.find((r) => r.id === chosen[0].rootId);
  if (!root) return [];
  const row = (f) => ({ name: f.name, smart_title: f.smartTitle, ext: f.ext, cats: 0 });
  const feat = similarFeatures(chosen.map(row), chosen.map((f) => f.tags || []));
  const others = files.filter((f) => f.rootId === root.id && live(f) && !chosen.includes(f));
  const like = {
    tag: (f) => (f.tags || []).some((t) => feat.tags.some((x) => nameKey(x) === nameKey(t))),
    name: (f) => [...wordsOf(splitName(f.name)[0]), ...wordsOf(f.smartTitle)].some((w) => feat.words.includes(w)),
    type: (f) => feat.exts.includes(f.ext),
  };
  const has = { tag: feat.tags, name: feat.words, type: feat.exts };
  const found = Object.keys(like).filter((s) => has[s].length).map((s) => [s, group(others.filter(like[s]), (f) => f.folder).map((r) => ({ ...r, root_id: root.id }))]);
  return rankDestinations(feat, found, group(others, (f) => f.folder), { bases: { [root.id]: rootBase(files, root) }, from: [...new Set(chosen.map((f) => f.folder))] },
    Math.min((opts && opts.limit) || 5, 20)).map((d) => ({ ...d, name: lastOf(d.rel) || root.name }));
}

/** Which file the rules move where: [{id, rule, rootId, rel, template}]. */
export function sortMoves(files, roots, req, saved, now) {
  if (req.rules != null && !validRules(req.rules)) throw bad((Array.isArray(req.rules) && req.rules.map(ruleProblem).find(Boolean)) || 'rules must be a list of rules');
  const rules = (req.rules || (saved || []).filter((r) => (req.ruleIds ? req.ruleIds.includes(r.id) : r.enabled)))
    .filter((r) => roots.some((x) => x.id === r.dest.rootId));
  const rows = rules.map((r) => {
    const src = ruleSource(r);
    const m = r.match;
    return files.filter((f) => f.rootId === src.rootId && live(f) && (!src.rel || f.relPath.startsWith(`${src.rel}/`)) && !m.project &&
      (!m.kinds || m.kinds.includes(f.group)) && (!m.tags || (f.tags || []).some((t) => m.tags.some((x) => nameKey(x) === nameKey(t)))) &&
      (!m.olderThanDays || f.date < now - m.olderThanDays * 86400)).map((f) => ({ id: f.id, root_id: f.rootId, folder: f.folder }));
  });
  return pickMoves(rules, rows, Object.fromEntries(roots.map((r) => [r.id, rootBase(files, r)])), {}, 5000).moves;
}
