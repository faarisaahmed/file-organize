// Browser organize primitives over File System Access handles (docs/SPEC.md §11.6, §11.7). Owner: P10.
//
// Everything here works on a root FileSystemDirectoryHandle and '/'-separated paths relative to it. Lifted from
// docs/spikes/web-storage/site/fs.js (moveFile, trashFile, emptyTrash) and changed for v1:
//   - no copy + delete fallback: Sift never unlinks a user file (§11.7). Without FileSystemFileHandle.move() the op
//     fails and the file stays where it was;
//   - no overwrite: the destination is probed first (getFileHandle must throw NotFoundError). When move() itself
//     would overwrite an existing file (R2, measured per root by probeMoveOverwrites), the file is first moved to a
//     unique temp name in the destination folder, the final name is probed again, then the final move runs. The
//     time-of-check race between that last probe and the final move is the residual risk the preview footnote names;
//   - the only removals are Sift's own temp/probe entries and, on typed confirmation, `_Sift Trash/<batch>` folders.
import { ERR, SiftError } from '../../contract.js';
import { nameKey } from '../../core/naming.js';
import { childHandle } from '../names.js';

export const TRASH_DIR = '_Sift Trash';
export const JOURNAL_DIR = 'journal';
const PROBE_PREFIX = '.sift-probe-';
/** A batch id: a ULID (26 Crockford base32 characters, the form journal.ulid() writes). */
export const BATCH_ID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
export const isBatchId = (name) => typeof name === 'string' && BATCH_ID_RE.test(name);

const nfc = (s) => String(s).normalize('NFC');

/** ['a/b', 'c.txt'] for 'a/b/c.txt'; ['', 'c.txt'] for 'c.txt'. */
export function splitRel(rel) {
  const s = String(rel || '');
  const i = s.lastIndexOf('/');
  return i < 0 ? ['', s] : [s.slice(0, i), s.slice(i + 1)];
}

/** Join path parts, dropping empty ones. */
export function joinRel(...parts) {
  return parts.map((p) => String(p || '').replace(/^\/+|\/+$/g, '')).filter(Boolean).join('/');
}

/** The folder that holds the trashed copy of `rel` for one batch. */
export function trashRel(batchId, rel) { return joinRel(TRASH_DIR, batchId, rel); }

export function journalRel(batchId) { return joinRel(TRASH_DIR, JOURNAL_DIR, `${batchId}.json`); }

export function isInTrash(rel) {
  const first = String(rel || '').split('/')[0];
  return nameKey(first) === nameKey(TRASH_DIR);
}

/** Map a DOMException from the FS Access API to a SiftError. */
export function fsErr(e, what = 'That file') {
  if (e instanceof SiftError) return e;
  const n = e && e.name;
  if (n === 'NotFoundError') return new SiftError(ERR.NOT_FOUND, `${what} was moved or deleted`, { reason: 'missing' });
  if (n === 'NotAllowedError' || n === 'SecurityError') {
    return new SiftError(ERR.PERMISSION, 'Sift needs permission to change files in this folder.', { reason: 'readwrite_denied' });
  }
  if (n === 'NoModificationAllowedError') return new SiftError(ERR.PERMISSION, `${what} is locked by another program`, { reason: 'locked' });
  // Windows: a file that is open in another program cannot be renamed or moved (Chromium: InvalidStateError). It concerns
  // that one file, not the folder: a batch goes on with the others.
  if (n === 'InvalidStateError') return new SiftError(ERR.IO, `${what} is open in another program`, { reason: 'open_elsewhere' });
  if (n === 'TypeError') return new SiftError(ERR.BAD_REQUEST, `The browser does not allow the name of ${what === 'That folder' ? 'that folder' : 'that file'}`, { reason: 'bad_name' });
  if (n === 'QuotaExceededError') return new SiftError(ERR.NO_SPACE, 'The disk is full');
  if (n === 'InvalidModificationError' || n === 'TypeMismatchError') {
    return new SiftError(ERR.CONFLICT, `${what}: the name is taken`, { reason: 'name_exists' });
  }
  return new SiftError(ERR.IO, `${what}: ${(e && e.message) || 'could not be changed'}`.slice(0, 300));
}

/** Directory handle at `rel` ('' = the root). `create` makes missing folders. Throws NotFound as SiftError. */
export async function dirAt(root, rel, { create = false } = {}) {
  let d = root;
  for (const part of String(rel || '').split('/').filter(Boolean)) {
    // an existing folder first (also under another Unicode normalisation of its name), then a new one
    try { d = await childHandle(d, part, 'directory'); } catch (e) {
      if (!(create && e && e.name === 'NotFoundError')) throw fsErr(e, 'That folder');
      try { d = await d.getDirectoryHandle(part, { create: true }); } catch (e2) { throw fsErr(e2, 'That folder'); }
    }
  }
  return d;
}

/** Directory handle or null when it does not exist. */
export async function maybeDir(root, rel) {
  try { return await dirAt(root, rel); } catch (e) { if (e.code === ERR.NOT_FOUND || e.code === ERR.CONFLICT) return null; throw e; }
}

/** File handle at `rel`, or null when nothing (or a folder) is there. */
export async function fileAt(root, rel) {
  const [dir, name] = splitRel(rel);
  if (!name) return null;
  const d = await maybeDir(root, dir);
  if (!d) return null;
  try { return await childHandle(d, name, 'file'); } catch (e) {
    if (e && (e.name === 'NotFoundError' || e.name === 'TypeMismatchError')) return null;
    throw fsErr(e);
  }
}

/** Is any entry (file or folder) called `name` in `dir`? Case-insensitive where the file system is. */
export async function entryExists(dir, name) {
  try { await dir.getFileHandle(name); return true; } catch (e) {
    if (e && e.name === 'TypeMismatchError') return true;
    if (!e || e.name !== 'NotFoundError') throw fsErr(e);
  }
  try { await dir.getDirectoryHandle(name); return true; } catch (e) {
    if (e && e.name === 'TypeMismatchError') return true;
    if (!e || e.name !== 'NotFoundError') throw fsErr(e);
  }
  return false;
}

/** {size, lastModified} of the file at `rel`, or null when it is gone. */
export async function statAt(root, rel) {
  const fh = await fileAt(root, rel);
  if (!fh) return null;
  try {
    const f = await fh.getFile();
    return { size: f.size, lastModified: f.lastModified };
  } catch (e) {
    if (e && e.name === 'NotFoundError') return null;
    throw fsErr(e);
  }
}

/** pre/post identity in milliseconds: post_json has lastModified (ms), plan-time pre has mtime (s). */
export function preMs(pre) {
  if (!pre) return NaN;
  if (pre.lastModified != null) return Number(pre.lastModified);
  return Math.round(Number(pre.mtime) * 1000);
}

/** Same file by (size, lastModified) (§11.8 browser identity). */
export function sameIdentity(stat, pre) {
  if (!stat || !pre) return false;
  return Number(stat.size) === Number(pre.size) && Math.abs(Number(stat.lastModified) - preMs(pre)) <= 1;
}

/**
 * The same file at a place Sift itself moved it to (a journaled temp or result path). On Windows the browser marks every
 * file it moves as downloaded from the internet, and that dates it now: there the size must match and the date is the old
 * one or not before `since` (ms, the start of the batch).
 */
export function movedIdentity(stat, pre, { windows = false, since = Infinity } = {}) {
  if (sameIdentity(stat, pre)) return true;
  return Boolean(windows && stat && pre) && Number(stat.size) === Number(pre.size) && Number(stat.lastModified) >= since - 2000;
}

/** name keys (casefold + NFC) of every entry in `dir` (§11.6 step 3; the browser assumes case-insensitive). */
export async function listKeys(dir) {
  const out = new Set();
  if (!dir) return out;
  try {
    for await (const name of dir.keys()) out.add(nameKey(nfc(name)));
  } catch (e) { throw fsErr(e, 'That folder'); }
  return out;
}

export async function listKeysAt(root, rel) { return listKeys(await maybeDir(root, rel)); }

/** The folders of the path `rel` that are not there yet, outermost first. `known`: name keys of folders that are (updated). */
export async function missingDirs(root, rel, known = new Set()) {
  const parts = String(rel || '').split('/').filter(Boolean);
  const out = [];
  for (let i = 1; i <= parts.length; i++) {
    const p = parts.slice(0, i).join('/');
    if (!known.has(nameKey(p)) && (out.length || !(await maybeDir(root, p)))) out.push(p);
    known.add(nameKey(p));
  }
  return out;
}

/** Is there anything in this folder? */
export async function isEmptyDir(dir) {
  try { for await (const name of dir.keys()) { void name; return false; } } catch (e) { throw fsErr(e, 'That folder'); }
  return true;
}

/** Remove one folder, only while it is empty (never recursive: the browser refuses any other). False when it was not removed. */
export async function removeEmptyDir(root, rel) {
  const [parentRel, name] = splitRel(rel);
  if (!name || isInTrash(rel)) return false;
  try {
    const parent = await maybeDir(root, parentRel);
    const dir = parent && (await childHandle(parent, name, 'directory'));
    if (!dir || !(await isEmptyDir(dir))) return false;
    await parent.removeEntry(dir.name);
    return true;
  } catch { return false; }
}

/** Temp name for the two-step moves: hidden, ends in .tmp (the scan skips both), ≤ 255 UTF-8 bytes. `maxUnits`: at most
 *  this long (Windows path limit); the file's own name is what gets cut. */
export function tempName(name, opId, maxUnits = Infinity) {
  const enc = new TextEncoder();
  let base = String(name);
  const tail = `.sift-${opId}.tmp`;
  while (base && (enc.encode(`.${base}${tail}`).length > 255 || base.length + tail.length + 1 > maxUnits)) base = Array.from(base).slice(0, -1).join('');
  return base ? `.${base}${tail}` : tail;
}

/** Windows makes no folder whose path is longer than the limit minus this (room for a short file name in it). */
export const FOLDER_SPARE = 12;

export const isOpenElsewhere = (e) => Boolean(e && ((e.details && e.details.reason === 'open_elsewhere') || e.name === 'InvalidStateError'));

/** Windows virus scanners and thumbnail makers open a file for a moment right after it changed: try again a little later. */
async function patiently(fn, waits) {
  for (let i = 0; ; i++) {
    try { return await fn(); } catch (e) {
      if (!isOpenElsewhere(e) || i >= waits.length) throw e;
      await new Promise((r) => setTimeout(r, waits[i]));
    }
  }
}

async function moveHandle(fh, srcDir, destDir, name) {
  if (typeof fh.move !== 'function') {
    throw new SiftError(ERR.UNSUPPORTED, 'This browser cannot move files (FileSystemFileHandle.move is missing).');
  }
  let same = false;
  try { same = await srcDir.isSameEntry(destDir); } catch { same = false; }
  if (same) await fh.move(name); else await fh.move(destDir, name);
}

/**
 * Move one file: srcRel → `name` inside destRel, never over an existing entry.
 * `overwrites` (R2): true when this file system's move() replaces an existing destination; then the file goes to
 * `temp` first (in `tempDir`, by default the destination folder), `name` is probed again, and the final move runs. `onConflict(name)` is called when the final name
 * turned out to be taken (by a file that appeared after the decision); it returns the next name to try (the caller
 * journals it first) or null to give up. `onTemp(tempName)` (test builds) runs while the file sits at the temp name.
 * Returns {name} (the final basename).
 */
export async function moveNoOverwrite(root, srcRel, destRel, name, { overwrites = true, temp = null, tempDir = destRel, onConflict = null, onTemp = null } = {}) {
  const [srcDirRel, srcName] = splitRel(srcRel);
  const srcDir = await dirAt(root, srcDirRel);
  let fh;
  try { fh = await childHandle(srcDir, srcName, 'file'); } catch (e) { throw fsErr(e); }
  const destDir = await dirAt(root, destRel, { create: true });
  const caseOnly = srcDirRel === destRel && nameKey(srcName) === nameKey(name) && srcName !== name;
  let want = name;
  const nextName = async () => {
    const n = onConflict ? await onConflict(want) : null;
    if (!n) throw new SiftError(ERR.CONFLICT, 'No free name in the destination folder', { reason: 'name_exists' });
    want = n;
  };
  if (!caseOnly) {
    // probe: the destination name must be free (getFileHandle must throw NotFoundError)
    for (let i = 0; i < 100 && (await entryExists(destDir, want)); i++) await nextName();
  }
  if (!overwrites && !caseOnly) {
    for (let i = 0; i < 100; i++) {
      try { await patiently(() => moveHandle(fh, srcDir, destDir, want), [150]); return { name: want }; } catch (e) {
        if (e instanceof SiftError) throw e;
        if (e && (e.name === 'InvalidModificationError' || e.name === 'TypeMismatchError') && (await entryExists(destDir, want))) { await nextName(); continue; }
        throw fsErr(e);
      }
    }
    throw new SiftError(ERR.CONFLICT, 'No free name in the destination folder', { reason: 'name_exists' });
  }
  // two steps: src → temp → final
  const t = temp || tempName(want, Date.now().toString(36));
  const midDir = tempDir === destRel ? destDir : await dirAt(root, tempDir, { create: true });
  const already = srcDirRel === tempDir && srcName === t;
  if (already) {
    // the file already sits at the journaled temp name (finishing an interrupted two-step move)
  } else {
    if (await entryExists(midDir, t)) throw new SiftError(ERR.CONFLICT, 'Sift temp name is taken', { reason: 'name_exists' });
    try { await patiently(() => moveHandle(fh, srcDir, midDir, t), [150]); } catch (e) { throw fsErr(e); }
  }
  if (onTemp) await onTemp(t);                       // test builds: fault point with the file at its temp name
  try {
    let th;
    try { th = await midDir.getFileHandle(t); } catch (e) { throw fsErr(e); }
    for (let i = 0; i < 100; i++) {
      // re-probe: the old name of a case-only rename is free now (the file sits at the temp name)
      if (await entryExists(destDir, want)) { await nextName(); continue; }
      try { await patiently(() => (midDir === destDir ? th.move(want) : moveHandle(th, midDir, destDir, want)), [100, 300, 900]); return { name: want }; } catch (e) {
        if (e && (e.name === 'InvalidModificationError' || e.name === 'TypeMismatchError') && (await entryExists(destDir, want))) { await nextName(); continue; }
        throw fsErr(e);
      }
    }
    throw new SiftError(ERR.CONFLICT, 'No free name in the destination folder', { reason: 'name_exists' });
  } catch (e) {
    // the final step failed with the file at its temp name: back to the source name (no overwrite), as the Mac
    // executor does. When it cannot go back (or it came from that temp name), the caller is told where it is, so
    // the op stays recoverable instead of ending 'failed' with the file hidden at a temp name.
    const se = fsErr(e);
    if (!already && (await moveBack(midDir, t, srcDir, srcName))) throw se;
    se.details = { ...(se.details || {}), atTemp: true, temp: joinRel(tempDir, t) };
    throw se;
  }
}

/** Rollback of a two-step move: the file at `t` in `dir` back to `name` in `srcDir`, never over an entry. */
async function moveBack(dir, t, srcDir, name) {
  try {
    if (await entryExists(srcDir, name)) return false;
    const th = await dir.getFileHandle(t);
    await patiently(() => moveHandle(th, dir, srcDir, name), [100, 300, 900]);
    return true;
  } catch {
    return false;
  }
}

/** Write a small JSON file (Sift's own journal copy) with createWritable(). */
export async function writeJson(root, rel, obj) {
  const [dirRel, name] = splitRel(rel);
  const dir = await dirAt(root, dirRel, { create: true });
  try {
    const fh = await dir.getFileHandle(name, { create: true });
    await patiently(async () => {
      const w = await fh.createWritable();
      try { await w.write(JSON.stringify(obj)); } catch (e) { try { await w.abort(); } catch { /* aborted */ } throw e; }
      await w.close();
    }, [100, 300, 900]);
  } catch (e) { throw fsErr(e, 'The Sift journal file'); }
}

/** Every parseable `_Sift Trash/journal/*.json` document of a root (works with read permission only). */
export async function readJournalFiles(root) {
  const dir = await maybeDir(root, joinRel(TRASH_DIR, JOURNAL_DIR));
  if (!dir) return [];
  const out = [];
  for await (const [name, h] of dir.entries()) {
    if (h.kind !== 'file' || !/\.json$/i.test(name)) continue;
    try {
      const doc = JSON.parse(await (await h.getFile()).text());
      if (doc && doc.format === 'sift-journal' && doc.batch && typeof doc.batch.id === 'string') out.push(doc);
    } catch { /* not ours / damaged: ignored */ }
  }
  return out;
}

async function sizeOf(dir) {
  let files = 0;
  let bytes = 0;
  for await (const [, h] of dir.entries()) {
    if (h.kind === 'file') { files++; try { bytes += (await h.getFile()).size; } catch { /* vanished */ } } else {
      const s = await sizeOf(h);
      files += s.files; bytes += s.bytes;
    }
  }
  return { files, bytes };
}

/**
 * {batchId: {files, bytes}} of the batch folders in `_Sift Trash`: folders named like a batch id (ULID) only, and,
 * when `known(id)` is given, only those it accepts. Anything else in there (the journal, probe folders, a folder the
 * user made or put there) is never listed, so it is never removed (§11.7).
 */
export async function trashFolders(root, { known = null } = {}) {
  const trash = await maybeDir(root, TRASH_DIR);
  const out = new Map();
  if (!trash) return out;
  for await (const [name, h] of trash.entries()) {
    if (h.kind !== 'directory' || !isBatchId(name)) continue;
    if (known && !known(name)) continue;
    out.set(name, await sizeOf(h));
  }
  return out;
}

/** Batch ids that have a journal file in `_Sift Trash/journal/` (names only; nothing is parsed). */
export async function journalFileIds(root) {
  const out = new Set();
  const dir = await maybeDir(root, joinRel(TRASH_DIR, JOURNAL_DIR));
  if (!dir) return out;
  for await (const [name, h] of dir.entries()) {
    const m = h.kind === 'file' && /^(.+)\.json$/i.exec(name);
    if (m && isBatchId(m[1])) out.add(m[1]);
  }
  return out;
}

/** Permanently remove `_Sift Trash/<batch>` folders (only after the typed confirmation, §11.7). Names that are not
 *  batch ids are refused (never removed), whoever asks. */
export async function removeTrashFolders(root, batchIds) {
  const trash = await maybeDir(root, TRASH_DIR);
  if (!trash) return [];
  const removed = [];
  for (const id of batchIds) {
    if (!isBatchId(id)) continue;
    try { await trash.removeEntry(id, { recursive: true }); removed.push(id); } catch (e) {
      if (e && e.name === 'NotFoundError') continue;
      throw fsErr(e, 'Sift Trash');
    }
  }
  return removed;
}

/** Remove Sift's own journal file of a batch (after its trash folder was emptied). */
export async function removeJournalFile(root, batchId) {
  const dir = await maybeDir(root, joinRel(TRASH_DIR, JOURNAL_DIR));
  if (!dir) return;
  try { await dir.removeEntry(`${batchId}.json`); } catch (e) { if (!e || e.name !== 'NotFoundError') throw fsErr(e, 'The Sift journal file'); }
}

/**
 * R2: does move() replace an existing destination on this file system? Measured once per root with two Sift-owned
 * probe files in `_Sift Trash/.sift-probe-<rand>/` (removed afterwards). Returns true/false, or null when the probe
 * could not run (callers then assume true and use the two-step move).
 */
export async function probeMoveOverwrites(root) {
  const name = PROBE_PREFIX + Math.random().toString(36).slice(2, 10);
  let trash = null;
  try {
    trash = await dirAt(root, TRASH_DIR, { create: true });
    const dir = await trash.getDirectoryHandle(name, { create: true });
    const write = async (n, body) => {
      const fh = await dir.getFileHandle(n, { create: true });
      const w = await fh.createWritable();
      await w.write(body);
      await w.close();
      return fh;
    };
    const a = await write('a', 'a');
    await write('b', 'bb');
    if (typeof a.move !== 'function') return null;
    let overwrites;
    try { await a.move('b'); overwrites = true; } catch { overwrites = false; }
    if (overwrites) {
      // confirm by content: 'b' now holds a's single byte
      const f = await (await dir.getFileHandle('b')).getFile();
      overwrites = f.size === 1;
    }
    return overwrites;
  } catch {
    return null;
  } finally {
    if (trash) { try { await trash.removeEntry(name, { recursive: true }); } catch { /* best effort */ } }
  }
}

/**
 * Windows: how long a path inside this folder may be. The browser cannot use a path of more than 259 characters and never
 * says how long the folder's own path is, so it is measured with empty Sift-owned files of growing names in
 * `_Sift Trash/.sift-probe-<rand>/` (removed afterwards). Returns the longest relative path in UTF-16 units, Infinity when
 * there is no such limit, or null when it could not be measured.
 */
export async function probePathLimit(root) {
  const name = PROBE_PREFIX + Math.random().toString(36).slice(2, 10).padEnd(8, '0');
  let trash = null;
  try {
    trash = await dirAt(root, TRASH_DIR, { create: true });
    const dir = await trash.getDirectoryHandle(name, { create: true });
    const base = joinRel(TRASH_DIR, name).length + 1;
    const fits = async (n) => { try { await dir.getFileHandle('p'.repeat(n), { create: true }); return true; } catch { return false; } };
    const TOP = 240;                                       // well past the limit for any folder, below the 255 of one name
    if (!(await fits(1))) return null;
    if (await fits(TOP)) return Infinity;
    let lo = 1;
    let hi = TOP;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (await fits(mid)) lo = mid; else hi = mid; }
    return base + lo;
  } catch {
    return null;
  } finally {
    if (trash) { try { await trash.removeEntry(name, { recursive: true }); } catch { /* best effort */ } }
  }
}
