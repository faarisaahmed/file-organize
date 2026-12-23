// Leader-worker RPC handlers: every RPC method except organize, models and WEB_UNSUPPORTED (docs/SPEC.md §6.2, §6.7).
// Owner: P07. Merged by leader.js with organize.js (P10) and models.js (P09); duplicates throw.
// Signature: methodName: async (ctx, ...args) => result; ctx = the leader context (§6.7) plus the P07 services the
// leader adds: repo, search, render, userdata, notices, info(), storage(), privacy(), wipe(), exportIndexFile().
import { ERR, SiftError } from '../../contract.js';
import { readSettings, validateSettings } from '../storage.js';

const ids = (v) => {
  if (!Array.isArray(v)) throw new SiftError(ERR.BAD_REQUEST, 'ids must be a list');
  const out = v.map(Number);
  if (out.some((x) => !Number.isInteger(x))) throw new SiftError(ERR.BAD_REQUEST, 'ids must be integers');
  return out;
};
const names = (v) => {
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) throw new SiftError(ERR.BAD_REQUEST, 'names must be a list of strings');
  return v;
};
const int = (v, what = 'id') => {
  const n = Number(v);
  if (!Number.isInteger(n)) throw new SiftError(ERR.BAD_REQUEST, `${what} must be an integer`);
  return n;
};

function write(ctx, fn, weight = 1) {
  if (ctx.readonly) throw new SiftError(ERR.READONLY_INDEX, 'This index was made by a newer version of Sift.');
  return ctx.writer.submit(fn, { urgent: true, weight });
}

export const handlers = {
  engineInfo: async (ctx) => ctx.info(),

  status: async (ctx) => ({
    queue: ctx.scheduler.status(),
    roots: ctx.fs.listRoots(),
    models: ctx.ml && ctx.ml.listModels ? safe(() => ctx.ml.listModels(), []) : [],
    notices: ctx.notices.list(),
    settings: readSettings(ctx.db),
    storage: await ctx.storage(),
  }),

  pickFolders: async () => {
    // the picker needs the page's user activation: WebEngine.pickFolders runs it there
    throw new SiftError(ERR.BAD_REQUEST, 'pickFolders runs in the page');
  },

  addRoot: async (ctx, src) => {
    if (ctx.readonly) throw new SiftError(ERR.READONLY_INDEX, 'This index was made by a newer version of Sift.');
    return ctx.fs.addRoot(src);
  },
  removeRoot: async (ctx, rootId) => { await ctx.fs.removeRoot(int(rootId, 'rootId')); },
  reconnectRoot: async (ctx, rootId, src) => ctx.fs.reconnectRoot(int(rootId, 'rootId'), src || null),
  rescan: async (ctx, rootId, opts) => { await ctx.fs.rescan(rootId == null ? null : int(rootId, 'rootId'), opts || {}); },
  setRootSettings: async (ctx, rootId, s) => ctx.fs.setRootSettings(int(rootId, 'rootId'), s || {}),
  rootSkipSummary: async (ctx, rootId, opts) => ctx.fs.rootSkipSummary(int(rootId, 'rootId'), opts || {}),
  scanPreview: async (ctx, rootId) => ctx.fs.scanPreview(int(rootId, 'rootId')),
  listFolders: async (ctx, rootId, rel) => ctx.fs.listDir(int(rootId, 'rootId'), typeof rel === 'string' ? rel.replace(/^\/+|\/+$/g, '') : ''),

  search: async (ctx, q, opts) => ctx.search.search(q, opts || {}),
  facets: async (ctx, q, opts) => ctx.search.facets(q, opts || {}),
  home: async (ctx) => ctx.search.home(),
  matches: async (ctx, id, q, opts) => ctx.search.matches(id, q, opts || {}),
  getFile: async (ctx, id) => ctx.search.fileDetail(int(id), { available: (row) => ctx.availability(row) }),
  getText: async (ctx, id, opts) => ctx.search.getText(id, opts || {}),

  open: async (ctx, id) => {
    // Opening needs the page (a new tab / a download): WebEngine.open runs the "Open copy" rules there and calls
    // markOpened. A direct leader call only records the open.
    await handlers.markOpened(ctx, id);
    return { opened: false, revealed: false, downloaded: false };
  },
  markOpened: async (ctx, id) => {
    const fid = int(id);
    await write(ctx, (d) => d.run('UPDATE files SET last_opened = ? WHERE id = ?', [ctx.now(), fid]));
  },

  prioritize: async (ctx, list, opts) => { await ctx.scheduler.prioritize(ids(list), opts || {}); },
  retry: async (ctx, list) => ctx.scheduler.retry(list == null ? null : ids(list)),
  pause: async (ctx, opts) => ctx.scheduler.pause(opts || {}),
  resume: async (ctx) => ctx.scheduler.resume(),

  listTags: async (ctx) => ctx.repo.listTags(ctx.db),
  tagFiles: async (ctx, list, tagNames) => {
    const i = ids(list); const n = names(tagNames).map((x) => ctx.repo.validateTag(x));
    await write(ctx, (d) => ctx.repo.tagFiles(d, i, n), i.length);
  },
  untagFiles: async (ctx, list, tagNames) => {
    const i = ids(list); const n = names(tagNames);
    await write(ctx, (d) => ctx.repo.untagFiles(d, i, n), i.length);
  },
  renameTag: async (ctx, oldName, newName) => {
    if (typeof oldName !== 'string') throw new SiftError(ERR.BAD_REQUEST, 'tag names must be strings');
    ctx.repo.validateTag(newName);
    await write(ctx, (d) => ctx.repo.renameTag(d, oldName, newName), 10);
  },
  deleteTag: async (ctx, name) => {
    if (typeof name !== 'string') throw new SiftError(ERR.BAD_REQUEST, 'tag names must be strings');
    await write(ctx, (d) => ctx.repo.deleteTag(d, name), 10);
  },
  setFavorite: async (ctx, list, on) => { const i = ids(list); await write(ctx, (d) => ctx.repo.setFavorite(d, i, Boolean(on)), i.length); },
  dismissLabel: async (ctx, id, label) => {
    const fid = int(id);
    if (typeof label !== 'string' || !label) throw new SiftError(ERR.BAD_REQUEST, 'label must be a string');
    if (!ctx.db.get('SELECT 1 AS x FROM files WHERE id = ?', [fid])) throw new SiftError(ERR.NOT_FOUND, 'no such file', { id });
    await write(ctx, (d) => ctx.repo.dismissLabel(d, fid, label));
  },

  listSaved: async (ctx) => ctx.repo.savedList(ctx.db),
  saveSearch: async (ctx, name, query) => ({ id: await write(ctx, (d) => ctx.repo.savedCreate(d, name, query, ctx.now())) }),
  renameSaved: async (ctx, id, name) => { const sid = int(id); await write(ctx, (d) => ctx.repo.savedRename(d, sid, name)); },
  deleteSaved: async (ctx, id) => { const sid = int(id); await write(ctx, (d) => ctx.repo.savedDelete(d, sid)); },

  getSettings: async (ctx) => readSettings(ctx.db),
  setSettings: async (ctx, patch) => {
    const p = validateSettings(patch);
    const before = readSettings(ctx.db);
    await write(ctx, (d) => { for (const [k, v] of Object.entries(p)) ctx.repo.setSetting(d, k, v); });
    const out = readSettings(ctx.db);
    if (JSON.stringify(before) !== JSON.stringify(out)) {
      ctx.emit('settings', out);
      if (ctx.onSettings) ctx.onSettings(out, before);
    }
    // backup.autoExport: true (changed or not) is also the backup_permission notice's "Allow" action: the page has
    // just asked for readwrite inside the click, so write the backup file now (success clears the notice)
    if (p['backup.autoExport'] === true && ctx.backupNow) { try { await ctx.backupNow(); } catch { /* reported by the notice */ } }
    return out;
  },

  privacyReport: async (ctx) => ctx.privacy(),

  exportUserData: async (ctx) => { await ctx.writer.flush(); return ctx.userdata.buildDoc(); },
  importUserData: async (ctx, doc) => {
    if (ctx.readonly) throw new SiftError(ERR.READONLY_INDEX, 'This index was made by a newer version of Sift.');
    return ctx.userdata.importDoc(doc);
  },
  exportIndex: async (ctx) => ctx.exportIndexFile(),
  wipeAll: async (ctx, confirm) => {
    if (confirm !== 'DELETE') throw new SiftError(ERR.BAD_REQUEST, "wipeAll needs the string 'DELETE'");
    await ctx.wipe();
  },
  dismissNotice: async (ctx, id) => { ctx.notices.dismiss(String(id)); },
};

function safe(fn, dflt) { try { return fn(); } catch { return dflt; } }
