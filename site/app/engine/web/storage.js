// Browser settings, user-data durability, export/import, quota and the Sift-only wipe
// (docs/SPEC.md §5.4-§5.6, §6.10.2, §10.8, §10.9). Owner: P07.
//
//   SETTINGS_DEFAULTS / validateSettings(patch)       same keys and rules as mac/sift/settings.py
//   createUserData({db, journal, writer, repo, ...})   export/import (§5.6), the journal `userdata` row rewritten
//                                                      5 s after any tag/favorite/saved/dismiss change, re-import
//                                                      after an index rebuild, import.pending retried after scans,
//                                                      and the Chromium auto-backup file (60 s debounce)
//   storageEstimate()                                  {persisted, usage, quota}
//   wipeWorkerSide({close, pool})                      close DBs -> sahpool.removeVfs() -> OPFS /sift -> IDB 'sift'
//                                                      -> caches 'sift-*'   (leader)
//   wipePageSide({scopeSuffix})                        SW registration of /file-organize/app/ + localStorage
//                                                      'sift.*' + sessionStorage 'sift.coiReload' (page; these
//                                                      APIs are window-only)
// Never localStorage.clear(), never another cache, database or registration: the origin is shared (§10.9).
import { ERR, NEVER_EXPORT_SETTINGS, SETTINGS_KEYS, SORT_VALUES, SiftError } from '../contract.js';
import { IDB_NAME, idbGet } from './fs.js';

/** sessionStorage key of boot.js's cross-origin-isolation reload guard (removed by the page half of the wipe). */
export const COI_RELOAD_KEY = 'sift.coiReload';

export const SETTINGS_DEFAULTS = Object.freeze({
  'ui.sort': 'relevance', 'ui.window': null, 'ui.firstRunAt': null, 'ui.closeHintShown': false,
  'home.examplesDismissed': false, 'reading.ocrLanguages': ['eng'], 'reading.pauseOnBattery': false,
  'reading.videoTextAuto': true, 'privacy.sensitiveDefaults': true, 'helpers.cardDismissed': false,
  'queue.paused': false, 'queue.pausedUntil': null, 'history.keepDays': 90, 'backup.autoExport': false,
  'log.level': 'info',
  // v2 (docs/V2-PLAN.md §7.1)
  'search.recent': Object.freeze([]), 'search.rememberRecent': true, 'search.meaning': true,
  'saved.seenAt': Object.freeze({}), 'ui.sidebar': 'auto', 'ui.sidebarCollapsed': Object.freeze([]),
});
/** Most queries kept in search.recent (constants recent.max). */
export const RECENT_MAX = 20;
/** A fresh, mutable copy of the defaults (array and object values are never shared). */
export function settingsDefaults() {
  return JSON.parse(JSON.stringify(SETTINGS_DEFAULTS));
}
export const INTERNAL_KEYS = Object.freeze(['import.pending', 'roots.attention', 'schema.fts_tokenizer_version', 'session.clean', 'session.id', 'userdata.dirty']);

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isBool = (v) => typeof v === 'boolean';
const cpLen = (s) => [...s].length;
const strList = (v, maxItems, maxLen) => Array.isArray(v) && v.length <= maxItems &&
  v.every((x) => typeof x === 'string' && cpLen(x) > 0 && cpLen(x) <= maxLen);
const seenAt = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length <= 1000 &&
  Object.entries(v).every(([k, x]) => /^[0-9]{1,12}$/.test(k) && isNum(x) && x >= 0);
const VALIDATORS = {
  'ui.sort': (v) => SORT_VALUES.includes(v),
  'ui.window': (v) => v === null || (v && typeof v === 'object' && !Array.isArray(v) &&
    Object.keys(v).every((k) => ['w', 'h', 'x', 'y'].includes(k)) && Object.values(v).every(isNum)),
  'ui.firstRunAt': (v) => v === null || isNum(v),
  'ui.closeHintShown': isBool,
  'home.examplesDismissed': isBool,
  'reading.ocrLanguages': (v) => Array.isArray(v) && v.length > 0 && v.length <= 20 && v.every((x) => typeof x === 'string' && x.length > 0 && x.length <= 20),
  'reading.pauseOnBattery': isBool,
  'reading.videoTextAuto': isBool,
  'privacy.sensitiveDefaults': isBool,
  'helpers.cardDismissed': isBool,
  'queue.paused': isBool,
  'queue.pausedUntil': (v) => v === null || isNum(v),
  'history.keepDays': (v) => Number.isInteger(v) && v >= 1 && v <= 3650,
  'backup.autoExport': isBool,
  'log.level': (v) => ['debug', 'info', 'warning', 'error'].includes(v),
  'search.recent': (v) => strList(v, RECENT_MAX, 2000),
  'search.rememberRecent': isBool,
  'search.meaning': isBool,
  'saved.seenAt': seenAt,
  'ui.sidebar': (v) => ['auto', 'shown', 'hidden'].includes(v),
  'ui.sidebarCollapsed': (v) => strList(v, 50, 64),
};

/** Validate a settings patch (unknown keys and bad values -> E_BAD_REQUEST). */
export function validateSettings(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new SiftError(ERR.BAD_REQUEST, 'settings patch must be an object');
  for (const [k, v] of Object.entries(patch)) {
    if (!SETTINGS_KEYS.includes(k) || !VALIDATORS[k]) throw new SiftError(ERR.BAD_REQUEST, `unknown setting ${k}`, { key: k });
    if (!VALIDATORS[k](v)) throw new SiftError(ERR.BAD_REQUEST, `invalid value for ${k}`, { key: k });
  }
  return { ...patch };
}

/** All settings from the index settings table (defaults for absent/invalid rows). */
export function readSettings(db) {
  const out = settingsDefaults();
  let rows = [];
  try { rows = db.all('SELECT key, value FROM settings'); } catch { rows = []; }
  for (const r of rows) {
    if (!(r.key in SETTINGS_DEFAULTS)) continue;
    let v;
    try { v = JSON.parse(r.value); } catch { continue; }
    if (VALIDATORS[r.key](v)) out[r.key] = v;
  }
  return out;
}

/** The internal import.pending list (entries waiting for their file, §5.6). */
function readPending(db) {
  let v = null;
  try { const r = db.get("SELECT value FROM settings WHERE key = 'import.pending'"); v = r ? JSON.parse(r.value) : null; } catch { v = null; }
  return Array.isArray(v) ? v.filter((e) => e && typeof e === 'object') : [];
}

const PENDING_DAYS = 30;
const MAX_PENDING = 100000;
// settings that describe the user's choices: exported in every document (same list as mac/sift/search/userdata.py).
// Never NEVER_EXPORT_SETTINGS (search.recent, saved.seenAt: local history); the v2 keys are not exported yet.
export const EXPORT_SETTINGS = Object.freeze(['ui.sort', 'home.examplesDismissed', 'reading.ocrLanguages', 'reading.pauseOnBattery',
  'reading.videoTextAuto', 'privacy.sensitiveDefaults', 'helpers.cardDismissed', 'history.keepDays', 'backup.autoExport']);
// applied on import where the current value is still the default (as on the Mac), except: reading.ocrLanguages (the
// browser reads English only, fixed ["eng"]; Mac values are Vision codes), reading.pauseOnBattery (Mac only) and
// backup.autoExport (needs a backup file picked inside a click, §10.8)
export const IMPORT_SETTINGS = Object.freeze(EXPORT_SETTINGS.filter((k) => !['reading.ocrLanguages', 'reading.pauseOnBattery', 'backup.autoExport'].includes(k)));
if (EXPORT_SETTINGS.some((k) => NEVER_EXPORT_SETTINGS.includes(k))) throw new Error('storage.js: a never-exported setting is in EXPORT_SETTINGS');
const ENTRY_STRINGS = ['relPath', 'rootName', 'path', 'quickHash', 'contentHash'];

/** A clean import/pending entry (the §5.6 file entry fields plus origin/at), or null when it carries no user data or
 * no identity. Same rules as mac/sift/search/userdata.py _clean_entry. */
export function cleanEntry(e) {
  if (!e || typeof e !== 'object' || Array.isArray(e)) return null;
  const out = {};
  for (const k of ENTRY_STRINGS) {
    const v = e[k];
    if (typeof v === 'string' && v.length > 0 && v.length <= 4096) out[k] = v.normalize('NFC');
  }
  if (isNum(e.size) && e.size >= 0) out.size = Math.trunc(e.size);
  out.tags = Array.isArray(e.tags) ? e.tags.filter((t) => typeof t === 'string').map((t) => t.normalize('NFC')).slice(0, 200) : [];
  out.favorite = e.favorite === true;
  out.dismissedLabels = Array.isArray(e.dismissedLabels) ? e.dismissedLabels.filter((d) => typeof d === 'string' && d.length > 0 && d.length <= 100).slice(0, 200) : [];
  if (e.origin === 'import' || e.origin === 'organize') out.origin = e.origin;
  if (isNum(e.at)) out.at = e.at;
  if (!(out.tags.length || out.favorite || out.dismissedLabels.length)) return null;
  if (!(out.path || (out.rootName && out.relPath) || (out.size && out.quickHash) || (out.size && out.contentHash))) return null;
  return out;
}

/**
 * @param {{db:object, journal:object, writer:object, repo:object, constants:object, now?:()=>number,
 *   emit?:Function, notice?:Function, clearNotice?:(id:string)=>void, idbGet?:Function, setTimeout?:Function}} o
 *   clearNotice: called with 'backup_permission' after every backup file written; idbGet: injectable for tests
 */
export function createUserData(o) {
  const { db, journal, writer, repo } = o;
  const now = o.now || (() => Date.now() / 1000);
  const K = o.constants;
  let snapTimer = null;
  let backupTimer = null;
  let lastBackup = null;

  // ------------------------------------------------------------------ export
  function buildDoc() {
    const tags = db.all('SELECT name, created_at FROM tags ORDER BY name COLLATE NOCASE').map((t) => ({ name: t.name, createdAt: t.created_at }));
    const saved = db.all('SELECT name, query, pinned FROM saved_searches ORDER BY created_at, id').map((s) => ({ name: s.name, query: s.query, pinned: Boolean(s.pinned) }));
    const rows = db.all(
      'SELECT f.id, f.rel_path, f.size, f.quick_hash, f.content_hash, f.favorite, r.name AS root_name FROM files f JOIN roots r ON r.id = f.root_id ' +
      'WHERE f.favorite = 1 OR EXISTS (SELECT 1 FROM file_tags ft WHERE ft.file_id = f.id) ' +
      'OR EXISTS (SELECT 1 FROM file_labels l WHERE l.file_id = f.id AND l.dismissed = 1) ORDER BY f.id');
    const tagsOf = new Map();
    for (const r of db.all('SELECT ft.file_id, t.name FROM file_tags ft JOIN tags t ON t.id = ft.tag_id ORDER BY ft.added_at, t.name COLLATE NOCASE')) {
      if (!tagsOf.has(r.file_id)) tagsOf.set(r.file_id, []);
      tagsOf.get(r.file_id).push(r.name);
    }
    const dism = new Map();
    for (const r of db.all('SELECT file_id, label FROM file_labels WHERE dismissed = 1 ORDER BY label')) {
      if (!dism.has(r.file_id)) dism.set(r.file_id, []);
      dism.get(r.file_id).push(r.label);
    }
    const files = rows.map((f) => ({
      relPath: f.rel_path, rootName: f.root_name, size: f.size, quickHash: f.quick_hash ?? null, contentHash: f.content_hash ?? null,
      tags: tagsOf.get(f.id) || [], favorite: Boolean(f.favorite), dismissedLabels: dism.get(f.id) || [],
    }));
    // entries waiting for their file (import / organize, §5.6) are user data too: every export, the journal userdata
    // row and the backup file keep them (an organize entry never expires; after an index rebuild every entry waits
    // here until the next scan)
    for (const e of readPending(db)) {
      const c = cleanEntry(e);
      if (c) files.push(c);
    }
    const s = readSettings(db);
    const settings = {};
    for (const k of EXPORT_SETTINGS) settings[k] = s[k];
    return { format: 'sift-userdata', version: 1, exportedAt: new Date(now() * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z'),
      engine: 'web', tags, savedSearches: saved, files, settings };
  }

  // ------------------------------------------------------------------ import
  function checkDoc(doc) {
    if (typeof doc === 'string') { try { doc = JSON.parse(doc); } catch { throw new SiftError(ERR.BAD_REQUEST, "This isn't a Sift backup file."); } }
    if (!doc || typeof doc !== 'object' || doc.format !== 'sift-userdata') throw new SiftError(ERR.BAD_REQUEST, "This isn't a Sift backup file.");
    if (Number(doc.version) > 1) throw new SiftError(ERR.BAD_REQUEST, 'This backup was made by a newer version of Sift.');
    return doc;
  }

  /** Identity of a pending entry (same keys as the Mac merge_pending). */
  function pendingKey(e) {
    const rel = e.relPath == null ? '' : String(e.relPath).normalize('NFC');
    return JSON.stringify([e.path ?? '', e.rootName ?? '', rel, e.size ?? null, e.quickHash ?? '', e.contentHash ?? '']);
  }

  /** Add entries to import.pending; an entry for the same file is merged (tags and dismissed labels unioned,
   * favorite OR-ed, 'organize' wins, newest `at`), so importing a document twice keeps one entry per file. */
  function mergePending(old, add) {
    const out = old.map((e) => ({ ...e }));
    const index = new Map(out.map((e, i) => [pendingKey(e), i]));
    for (const e of add) {
      const k = pendingKey(e);
      if (!index.has(k)) { index.set(k, out.length); out.push({ ...e }); continue; }
      const cur = out[index.get(k)];
      cur.tags = [...new Set([...(cur.tags || []), ...(e.tags || [])])];
      cur.dismissedLabels = [...new Set([...(cur.dismissedLabels || []), ...(e.dismissedLabels || [])])];
      cur.favorite = Boolean(cur.favorite) || Boolean(e.favorite);
      if (e.origin === 'organize') cur.origin = 'organize';
      cur.at = Math.max(Number(cur.at) || 0, Number(e.at) || 0);
    }
    return out.slice(-MAX_PENDING);
  }

  /** Find the file row for one entry: rootName + relPath, then size + quickHash / contentHash. Returns an id or null. */
  function matchEntry(d, e) {
    if (e.rootName && e.relPath) {
      const r = d.get("SELECT f.id FROM files f JOIN roots r ON r.id = f.root_id WHERE r.name = ? AND f.rel_path = ? AND f.status <> 'trashed'",
        [String(e.rootName), String(e.relPath).normalize('NFC')]);
      if (r) return r.id;
    }
    if (e.size != null && e.quickHash) {
      const r = d.get("SELECT id FROM files WHERE size = ? AND quick_hash = ? AND status <> 'trashed' ORDER BY id LIMIT 1", [Number(e.size), String(e.quickHash)]);
      if (r) return r.id;
    }
    if (e.size != null && e.contentHash) {
      const r = d.get("SELECT id FROM files WHERE size = ? AND content_hash = ? AND status <> 'trashed' ORDER BY id LIMIT 1", [Number(e.size), String(e.contentHash)]);
      if (r) return r.id;
    }
    return null;
  }

  function applyEntry(d, id, e, t) {
    const tags = Array.isArray(e.tags) ? e.tags.filter((x) => typeof x === 'string') : [];
    const ok = [];
    for (const n of tags) { try { ok.push(repo.validateTag(n)); } catch { /* skip bad names */ } }
    if (ok.length) repo.tagFiles(d, [id], ok, t);
    if (e.favorite) d.run('UPDATE files SET favorite = 1 WHERE id = ?', [id]);
    for (const l of Array.isArray(e.dismissedLabels) ? e.dismissedLabels : []) {
      if (typeof l !== 'string') continue;
      const ch = d.run('UPDATE file_labels SET dismissed = 1 WHERE file_id = ? AND label = ?', [id, l]).changes;
      if (!ch) d.run("INSERT OR IGNORE INTO file_labels(file_id, label, confidence, source, dismissed) VALUES (?, ?, 0, 'rule', 1)", [id, l]);
    }
    repo.setFlags(d, id);
  }

  /**
   * Synchronous import inside a writer transaction. mode 'import' (a user's file): unmatched import entries get
   * origin 'import' and at = now, organize entries keep their date; mode 'restore' (the journal copy after an index
   * rebuild): every entry keeps its origin and date, so the 30-day expiry does not restart. Settings are applied
   * where the current value is still the default (IMPORT_SETTINGS). Returns {matched, pending (this document's
   * unmatched entries), settings (true when a setting changed)}.
   */
  function importSync(d, doc, mode = 'import') {
    const t = now();
    for (const tg of Array.isArray(doc.tags) ? doc.tags : []) {
      if (!tg || typeof tg.name !== 'string') continue;
      let n;
      try { n = repo.validateTag(tg.name); } catch { continue; }
      d.run('INSERT OR IGNORE INTO tags(name, created_at) VALUES (?, ?)', [n, isNum(tg.createdAt) ? tg.createdAt : t]);
    }
    for (const s of Array.isArray(doc.savedSearches) ? doc.savedSearches : []) {
      if (!s || typeof s.name !== 'string' || typeof s.query !== 'string') continue;
      const name = s.name.trim().normalize('NFC');
      if (!name || name.length > 80 || s.query.length > 2000) continue;
      d.run('INSERT OR IGNORE INTO saved_searches(name, query, pinned, created_at) VALUES (?, ?, ?, ?)', [name, s.query, s.pinned === false ? 0 : 1, t]);
    }
    let matched = 0;
    const unmatched = [];
    for (const raw of Array.isArray(doc.files) ? doc.files : []) {
      const e = cleanEntry(raw);
      if (!e) continue;
      const id = matchEntry(d, e);
      if (id != null) { applyEntry(d, id, e, t); matched++; continue; }
      e.origin = e.origin || 'import';
      if (mode !== 'restore' && e.origin === 'import') e.at = t;
      else if (!isNum(e.at)) e.at = t;
      unmatched.push(e);
    }
    if (unmatched.length) repo.setSetting(d, 'import.pending', mergePending(readPending(d), unmatched));
    const settings = applySettings(d, doc.settings);
    return { matched, pending: unmatched.length, settings };
  }

  /** Backup settings where the current value is still the default (as mac UserData._apply_settings). */
  function applySettings(d, incoming) {
    if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) return false;
    const cur = readSettings(d);
    let changed = false;
    for (const k of IMPORT_SETTINGS) {
      if (!(k in incoming)) continue;
      const v = incoming[k];
      if (JSON.stringify(cur[k]) !== JSON.stringify(SETTINGS_DEFAULTS[k]) || JSON.stringify(v) === JSON.stringify(cur[k])) continue;
      if (!VALIDATORS[k](v)) continue;
      repo.setSetting(d, k, v);
      changed = true;
    }
    return changed;
  }

  function settingsChanged(out) {
    if (out && out.settings && o.onSettings) { try { o.onSettings(readSettings(db)); } catch { /* listener */ } }
    if (out) delete out.settings;
    return out;
  }

  async function importDoc(input) {
    const doc = checkDoc(input);
    const out = await writer.submit((d) => importSync(d, doc, 'import'), { urgent: true, weight: 50 });
    touched();
    return settingsChanged(out);
  }

  /** After each scan (§5.6): retry pending entries; import entries expire after 30 days, organize ones never. */
  async function retryPending() {
    if (!readPending(db).length) return { matched: 0, pending: 0 };
    const out = await writer.submit((d) => {
      const t = now();
      const keep = [];
      let matched = 0;
      const all = readPending(d);
      const before = all.length;
      for (const e of all) {
        if (e.origin !== 'organize' && isNum(e.at) && t - e.at > PENDING_DAYS * 86400) continue;
        const id = matchEntry(d, e);
        if (id != null) { applyEntry(d, id, e, t); matched++; } else keep.push(e);
      }
      if (matched || keep.length !== before) repo.setSetting(d, 'import.pending', keep);
      return { matched, pending: keep.length, dropped: before - keep.length - matched };
    });
    if (out.matched || out.dropped) touched();
    delete out.dropped;
    return out;
  }

  // ------------------------------------------------------------------ durable copy (journal userdata row)
  function writeSnapshot() {
    const doc = buildDoc();
    journal.run('INSERT INTO userdata(id, at, doc) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET at = excluded.at, doc = excluded.doc',
      [now(), JSON.stringify(doc)]);
    return doc;
  }

  function readSnapshot() {
    const r = journal.get('SELECT at, doc FROM userdata WHERE id = 1');
    if (!r) return null;
    try { return JSON.parse(r.doc); } catch { return null; }
  }

  /** A tag/favorite/saved/dismiss change happened: rewrite the userdata row in 5 s, the backup file in 60 s. */
  function touched() {
    const delay = Number((K.userdata && K.userdata.snapshotDebounceSec) ?? 5) * 1000;
    clearTimeout(snapTimer);
    snapTimer = setTimeout(() => { snapTimer = null; flushSnapshot().catch(() => {}); }, delay);
    scheduleBackup();
  }

  async function flushSnapshot() {
    clearTimeout(snapTimer);
    snapTimer = null;
    await writer.flush();
    return writeSnapshot();
  }

  /** Index rebuilt (§5.4): re-import the durable copy; entries match after the next scan through import.pending. */
  async function restoreAfterRebuild() {
    const doc = readSnapshot();
    if (!doc) return null;
    const out = await writer.submit((d) => importSync(d, doc, 'restore'), { urgent: true, weight: 50 });
    return settingsChanged(out);
  }

  // ------------------------------------------------------------------ auto backup file (Chromium, §10.8)
  function scheduleBackup() {
    let on = false;
    try { on = readSettings(db)['backup.autoExport'] === true; } catch { on = false; }
    if (!on) return;
    const delay = Number((K.web && K.web.autoBackupDebounceSec) ?? 60) * 1000;
    clearTimeout(backupTimer);
    backupTimer = setTimeout(() => { backupTimer = null; writeBackup().catch(() => {}); }, delay);
  }

  /** Rewrite the backup file. Returns 'written' | 'no_file' | 'needs_permission' | 'failed'. */
  async function writeBackup() {
    let h = null;
    try { h = await (o.idbGet || idbGet)('backup', 'file'); } catch { h = null; }
    if (!h) return 'no_file';
    try {
      const p = typeof h.queryPermission === 'function' ? await h.queryPermission({ mode: 'readwrite' }) : 'granted';
      if (p !== 'granted') {
        if (o.notice) o.notice({ id: 'backup_permission', level: 'warn', code: 'backup_permission', message: 'Sift needs your OK to keep updating the backup file.',
          action: { label: 'Allow', method: 'setSettings', args: [{ 'backup.autoExport': true }] } });
        return 'needs_permission';
      }
      const doc = buildDoc();
      const w = await h.createWritable();
      await w.write(new Blob([JSON.stringify(doc, null, 1)], { type: 'application/json' }));
      await w.close();
      lastBackup = now();
      if (o.clearNotice) { try { o.clearNotice('backup_permission'); } catch { /* listener */ } }
      return 'written';
    } catch { return 'failed'; }
  }

  function close() { clearTimeout(snapTimer); clearTimeout(backupTimer); }

  return { buildDoc, importDoc, importSync, retryPending, writeSnapshot, readSnapshot, touched, flushSnapshot,
    restoreAfterRebuild, writeBackup, scheduleBackup, close, get lastBackup() { return lastBackup; },
    get snapshotPending() { return snapTimer != null; } };
}

/** {persisted, usage, quota} (persisted() is readable from workers; persist() itself is window-only). */
export async function storageEstimate() {
  const out = { persisted: false, usage: 0, quota: 0 };
  try {
    if (navigator.storage && navigator.storage.estimate) {
      const e = await navigator.storage.estimate();
      out.usage = Number(e.usage || 0);
      out.quota = Number(e.quota || 0);
    }
    if (navigator.storage && navigator.storage.persisted) out.persisted = Boolean(await navigator.storage.persisted());
  } catch { /* not available */ }
  return out;
}

/** Leader half of the wipe (§5.5): everything Sift-named that workers can reach. */
export async function wipeWorkerSide({ close, pool } = {}) {
  const done = [];
  try { if (close) await close(); done.push('closed'); } catch { /* already closed */ }
  try { if (pool && pool.removeVfs) { await pool.removeVfs(); done.push('vfs'); } } catch { /* gone */ }
  try {
    const root = await navigator.storage.getDirectory();
    await root.removeEntry('sift', { recursive: true });
    done.push('opfs');
  } catch (e) { if (!e || e.name !== 'NotFoundError') { /* locked: retried by the page */ } }
  try {
    await new Promise((resolve) => {
      const r = indexedDB.deleteDatabase(IDB_NAME);
      r.onsuccess = r.onerror = r.onblocked = () => resolve();
    });
    done.push('idb');
  } catch { /* none */ }
  try {
    for (const k of await caches.keys()) if (k.startsWith('sift-')) await caches.delete(k);
    done.push('caches');
  } catch { /* no CacheStorage */ }
  return done;
}

/** Page half of the wipe (§5.5): only the registration of the app scope (exact `scope` href when given, else the
 * one ending with /file-organize/app/) and only `sift.` localStorage keys. */
export async function wipePageSide({ scope = null, scopeSuffix = '/file-organize/app/' } = {}) {
  const done = [];
  try {
    if (navigator.serviceWorker && navigator.serviceWorker.getRegistrations) {
      for (const r of await navigator.serviceWorker.getRegistrations()) {
        const mine = scope ? String(r.scope) === String(scope) : String(r.scope).endsWith(scopeSuffix);
        if (mine) { await r.unregister(); done.push('sw'); }
      }
    }
  } catch { /* none */ }
  try {
    const keys = [];
    for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k && k.startsWith('sift.')) keys.push(k); }
    for (const k of keys) localStorage.removeItem(k);
    done.push('localStorage');
  } catch { /* storage disabled */ }
  try {
    // boot.js's one-reload guard for cross-origin isolation: the next first install in this tab may reload again.
    // Only this key: the tab's sessionStorage is shared with whatever else runs on the origin (§10.9).
    sessionStorage.removeItem(COI_RELOAD_KEY);
    done.push('sessionStorage');
  } catch { /* storage disabled */ }
  // the page after the reload may still see the old guard (boot.js forgetGuardAfterWipe): tell it through the history entry
  try { history.replaceState({ ...(history.state && typeof history.state === 'object' ? history.state : {}), siftFresh: true }, ''); } catch { /* no history */ }
  try {
    for (const k of await caches.keys()) if (k.startsWith('sift-')) await caches.delete(k);
  } catch { /* none */ }
  try {
    const root = await navigator.storage.getDirectory();
    await root.removeEntry('sift', { recursive: true });
  } catch { /* already gone */ }
  return done;
}
