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
//                                                      'sift.*' (page; these APIs are window-only)
// Never localStorage.clear(), never another cache, database or registration: the origin is shared (§10.9).
import { ERR, SETTINGS_KEYS, SiftError } from '../contract.js';
import { IDB_NAME, idbGet } from './fs.js';

export const SETTINGS_DEFAULTS = Object.freeze({
  'ui.sort': 'relevance', 'ui.window': null, 'ui.firstRunAt': null, 'ui.closeHintShown': false,
  'home.examplesDismissed': false, 'reading.ocrLanguages': ['eng'], 'reading.pauseOnBattery': false,
  'reading.videoTextAuto': true, 'privacy.sensitiveDefaults': true, 'helpers.cardDismissed': false,
  'queue.paused': false, 'queue.pausedUntil': null, 'history.keepDays': 90, 'backup.autoExport': false,
  'log.level': 'info',
});
export const INTERNAL_KEYS = Object.freeze(['import.pending', 'roots.attention', 'schema.fts_tokenizer_version', 'session.clean', 'session.id', 'userdata.dirty']);

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isBool = (v) => typeof v === 'boolean';
const VALIDATORS = {
  'ui.sort': (v) => v === 'relevance' || v === 'newest',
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
  const out = { ...SETTINGS_DEFAULTS, 'reading.ocrLanguages': [...SETTINGS_DEFAULTS['reading.ocrLanguages']] };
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

const PENDING_DAYS = 30;

/**
 * @param {{db:object, journal:object, writer:object, repo:object, constants:object, now?:()=>number,
 *   emit?:Function, notice?:Function, setTimeout?:Function}} o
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
    const s = readSettings(db);
    const settings = {};
    for (const k of ['ui.sort', 'home.examplesDismissed', 'reading.videoTextAuto', 'privacy.sensitiveDefaults', 'history.keepDays', 'helpers.cardDismissed']) settings[k] = s[k];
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

  /** Find the file row for one entry: rootName + relPath, then size + quickHash. Returns an id or null. */
  /** Identity of a pending import entry (the fields matchEntry uses). */
  function pendingKey(e) {
    const rel = e.relPath == null ? '' : String(e.relPath).normalize('NFC');
    return JSON.stringify([e.rootName ?? '', rel, e.size ?? null, e.quickHash ?? '', e.contentHash ?? '']);
  }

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

  /** Synchronous import inside a writer transaction. */
  function importSync(d, doc, origin = 'import') {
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
    // pending entries keyed by file identity: importing the same document again replaces its entries (newest data
    // and date) instead of appending duplicates
    const pending = repo.getSetting(d, 'import.pending', []) || [];
    const index = new Map(pending.map((p, i) => [pendingKey(p), i]));
    for (const e of Array.isArray(doc.files) ? doc.files : []) {
      if (!e || typeof e !== 'object') continue;
      const id = matchEntry(d, e);
      if (id != null) { applyEntry(d, id, e, t); matched++; continue; }
      const entry = { ...e, origin: e.origin || origin, at: t };
      const k = pendingKey(entry);
      if (index.has(k)) pending[index.get(k)] = entry;
      else { index.set(k, pending.length); pending.push(entry); }
    }
    repo.setSetting(d, 'import.pending', pending);
    return { matched, pending: pending.length };
  }

  async function importDoc(input) {
    const doc = checkDoc(input);
    const out = await writer.submit((d) => importSync(d, doc), { urgent: true, weight: 50 });
    touched();
    return out;
  }

  /** After each scan (§5.6): retry pending entries; import entries expire after 30 days, organize ones never. */
  async function retryPending() {
    const pending = repo.getSetting(db, 'import.pending', []) || [];
    if (!pending.length) return { matched: 0, pending: 0 };
    const out = await writer.submit((d) => {
      const t = now();
      const keep = [];
      let matched = 0;
      for (const e of repo.getSetting(d, 'import.pending', []) || []) {
        if (e.origin !== 'organize' && isNum(e.at) && t - e.at > PENDING_DAYS * 86400) continue;
        const id = matchEntry(d, e);
        if (id != null) { applyEntry(d, id, e, t); matched++; } else keep.push(e);
      }
      repo.setSetting(d, 'import.pending', keep);
      return { matched, pending: keep.length };
    });
    if (out.matched) touched();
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
    return writer.submit((d) => importSync(d, doc, 'import'), { urgent: true, weight: 50 });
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
    try { h = await idbGet('backup', 'file'); } catch { h = null; }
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
    for (const k of await caches.keys()) if (k.startsWith('sift-')) await caches.delete(k);
  } catch { /* none */ }
  try {
    const root = await navigator.storage.getDirectory();
    await root.removeEntry('sift', { recursive: true });
  } catch { /* already gone */ }
  return done;
}
