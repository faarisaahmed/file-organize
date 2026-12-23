// Leader-worker RPC handlers: browseFolder, folderFiles, suggestDestinations (contract.js; docs/progress/V2-W4-FOLDERS-ENGINE.md).
// Owner: W4-FOLDERS-ENGINE. Merged by leader.js. The decisions are in core/folders.js (vectors shared with the Mac engine). They
// read the index, so they answer without folder permission too; with it, folders that hold no indexed file are listed as well.
// createFolder is in handlers/organize.js: it changes the disk, so it goes through the organizer's plan, journal and undo.
import { ERR, SiftError } from '../../contract.js';
import { cleanRel, folderQuery, folderView, inProject, joinBase, planFolderCounts, planFolderFiles, planFolderGone, planFolderTotal,
  planSimilar, planTotals, rankDestinations, relOf, similarFeatures } from '../../core/folders.js';
import { nameKey } from '../../core/naming.js';
import { ORDERS, planFiles } from '../../core/plan.js';
import { maybeDir } from '../organize/fsa-ops.js';

const MAX_PAGE = 200;
const MAX_IDS = 500;             // what a few hundred files have in common is what all of them have in common

const bad = (msg) => new SiftError(ERR.BAD_REQUEST, msg);

function place(ctx, rootId, rel) {
  if (!Number.isInteger(rootId)) throw bad('rootId must be an integer');
  const clean = cleanRel(rel);
  if (clean === null) throw bad('rel must be a folder inside the added folder');
  const root = ctx.fs.rootRow(rootId);
  return { root, rel: clean, base: joinBase(`/${root.name}`, clean) };
}

function options(o) {
  if (o != null && (typeof o !== 'object' || Array.isArray(o))) throw bad('opts must be an object');
  return o || {};
}

function num(o, key, dflt, lo, hi) {
  const v = o[key] ?? dflt;
  if (!Number.isInteger(v) || v < lo) throw bad(`${key} must be an integer of at least ${lo}`);
  return Math.min(v, hi);
}

const mayRead = async (h) => Boolean(h) && (typeof h.queryPermission !== 'function' || (await h.queryPermission({ mode: 'read' })) === 'granted');

/** The folders on the disk now, and whether this folder is there: null when Sift may not look. */
async function onDisk(ctx, root, rel) {
  if (root.kind !== 'handle') return { exists: null, names: null };
  try {
    const h = await ctx.fs.getRootHandle(root.id);
    if (!(await mayRead(h))) return { exists: null, names: null };
    if (!(await maybeDir(h, rel))) return { exists: false, names: null };
    return { exists: true, names: (await ctx.fs.listDir(root.id, rel)).map((f) => f.name) };
  } catch { return { exists: null, names: null }; }
}

/** Only the folders that are still on the disk: a move would make a deleted one again. All of them when Sift may not look. */
async function stillThere(ctx, root, list) {
  if (!list.length) return list;
  try {
    const h = await ctx.fs.getRootHandle(root.id);
    if (!(await mayRead(h))) return list;
    const there = await Promise.all(list.map((d) => maybeDir(h, d.rel).then(Boolean, () => true)));
    return list.filter((_, i) => there[i]);
  } catch { return list; }
}

export const handlers = {
  browseFolder: async (ctx, rootId, relIn) => {
    const { root, rel, base } = place(ctx, rootId, relIn);
    const { exists, names } = await onDisk(ctx, root, rel);
    const here = {};
    for (const p of ctx.fs.projects(rootId) || []) {
      const i = p.root.lastIndexOf('/');
      if (p.root && nameKey(p.root.slice(0, Math.max(0, i))) === nameKey(rel)) here[p.root.slice(i + 1)] = p.kind;
    }
    const v = folderView(base, ctx.db.all(...planFolderCounts(base)), ctx.db.all(...planFolderGone(base)), names, here);
    return { rootId, rel, name: rel.slice(rel.lastIndexOf('/') + 1) || root.name, exists, query: folderQuery(base), ...v,
      folders: v.folders.map((f) => ({ ...f, rel: rel ? `${rel}/${f.name}` : f.name })) };
  },

  folderFiles: async (ctx, rootId, relIn, opts) => {
    const o = options(opts);
    const sort = o.sort || 'name';
    if (!Object.hasOwn(ORDERS, sort)) throw bad("sort must be 'name', 'newest' or 'largest'");
    const limit = num(o, 'limit', 100, 1, MAX_PAGE);
    const offset = num(o, 'offset', 0, 0, Number.MAX_SAFE_INTEGER);
    const { rel, base } = place(ctx, rootId, relIn);
    const total = ctx.db.get(...planFolderTotal(base, o.deep === true)).n;
    const list = ctx.db.all(...planFolderFiles(base, sort, limit, offset, o.deep === true)).map((r) => r.id);
    const rows = new Map((list.length ? ctx.db.all(...planFiles(list)) : []).map((r) => [r.id, r]));
    return { rootId, rel, sort, total, offset, limit, hits: list.filter((i) => rows.has(i)).map((i) => ctx.search.hitOf(rows.get(i), Boolean(rows.get(i).pending_deep))) };
  },

  suggestDestinations: async (ctx, idsIn, opts) => {
    if (!Array.isArray(idsIn) || !idsIn.every((i) => Number.isInteger(i))) throw bad('ids must be a list of integers');
    const limit = num(options(opts), 'limit', 5, 1, 20);
    const ids = [...new Set(idsIn)].slice(0, MAX_IDS);
    if (!ids.length) return [];
    const { db } = ctx;
    const marks = ids.map(() => '?').join(', ');
    const rows = new Map(db.all(`SELECT id, root_id, name, smart_title, ext, cats, folder FROM files WHERE id IN (${marks}) AND status = 'ok'`, ids).map((r) => [r.id, r]));
    const all = ids.filter((i) => rows.has(i)).map((i) => rows.get(i));
    // one plan changes one added folder (organize/planner.js): the one most of the files are in
    const count = new Map();
    for (const f of all) count.set(f.root_id, (count.get(f.root_id) || 0) + 1);
    const best = [...count].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0];
    if (!best) return [];
    const root = ctx.fs.rootRow(best[0]);
    if (root.kind !== 'handle') return [];               // a dropped copy is read-only
    const files = all.filter((f) => f.root_id === root.id);
    const tags = new Map();
    for (const r of db.all(`SELECT ft.file_id AS id, t.name FROM file_tags ft JOIN tags t ON t.id = ft.tag_id WHERE ft.file_id IN (${marks}) ORDER BY t.name`, ids)) {
      if (!tags.has(r.id)) tags.set(r.id, []);
      tags.get(r.id).push(r.name);
    }
    const feat = similarFeatures(files, files.map((f) => tags.get(f.id) || []));
    const found = planSimilar(feat, ids, [root.id]).map(([s, sql, p]) => [s, db.all(sql, p)]);
    const seen = [...new Set(found.flatMap(([, rs]) => rs.map((r) => r.folder)))];
    const base = `/${root.name}`;
    const projects = (ctx.fs.projects(root.id) || []).map((p) => p.root);
    const keys = new Set(projects.map(nameKey));
    const inside = files.some((f) => inProject(relOf(f.folder, base) || '', keys));
    const out = rankDestinations(feat, found, seen.length ? db.all(...planTotals(seen)) : [],
      { bases: { [root.id]: base }, projects: { [root.id]: projects }, from: [...new Set(files.map((f) => f.folder))], inProject: inside }, limit);
    return (await stillThere(ctx, root, out)).map((d) => ({ ...d, name: d.rel.slice(d.rel.lastIndexOf('/') + 1) || root.name }));
  },
};
