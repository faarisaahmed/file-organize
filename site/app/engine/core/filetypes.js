// File name (+ optional head bytes) -> {ext, kind, mime, group, lang} (docs/SPEC.md §6.10.3). Owner: P00.
// Port of mac/sift/core/filetypes.py (vectors: tests/vectors/filetypes.json). `shared` = {filetypes, languages, …}.
import { createDetector, langId } from './lang.js';

/** Magic numbers for files whose extension says nothing: [bytes, kind, mime, ext]. */
export const MAGIC = [
  [[0x25, 0x50, 0x44, 0x46, 0x2d], 'pdf', 'application/pdf', 'pdf'],
  [[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'image', 'image/png', 'png'],
  [[0xff, 0xd8, 0xff], 'image', 'image/jpeg', 'jpg'],
  [[0x47, 0x49, 0x46, 0x38, 0x37, 0x61], 'image', 'image/gif', 'gif'],
  [[0x47, 0x49, 0x46, 0x38, 0x39, 0x61], 'image', 'image/gif', 'gif'],
  [[0x50, 0x4b, 0x03, 0x04], 'archive', 'application/zip', 'zip'],
  [[0x1f, 0x8b], 'archive', 'application/gzip', 'gz'],
  [[0x49, 0x44, 0x33], 'audio', 'audio/mpeg', 'mp3'],
  [[0x66, 0x4c, 0x61, 0x43], 'audio', 'audio/flac', 'flac'],
  [[0x4f, 0x67, 0x67, 0x53], 'audio', 'application/ogg', 'ogg'],
  [[0x1a, 0x45, 0xdf, 0xa3], 'video', 'video/x-matroska', 'mkv'],
  [[0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x20, 0x66, 0x6f, 0x72, 0x6d, 0x61, 0x74, 0x20, 0x33, 0x00], 'data', 'application/vnd.sqlite3', 'sqlite'],
];
const TEXTUAL = ['code', 'data', 'text'];
const detectors = new WeakMap();

function detectorFor(languages) {
  let d = detectors.get(languages);
  if (!d) { d = createDetector(languages); detectors.set(languages, d); }
  return d;
}

/** Lower-case extension without the dot; compound extensions first; '' for dotfiles and names without a dot. */
export function splitExt(name, shared) {
  const ft = shared.filetypes;
  const base = String(name || '').replace(/\\/g, '/').split('/').pop().toLowerCase();
  for (const c of ft.compound_exts) if (base.endsWith(c) && base.length > c.length) return c.slice(1);
  const i = base.lastIndexOf('.');
  return i > 0 ? base.slice(i + 1) : '';
}

export function groupOf(kind, shared) {
  for (const [g, info] of Object.entries(shared.filetypes.groups)) if (info.kinds.includes(kind)) return g;
  return 'other';
}

export function kindsOfGroup(group, shared) {
  const g = shared.filetypes.groups[group];
  return g ? [...g.kinds] : [];
}

function startsWith(u8, sig) {
  if (u8.length < sig.length) return false;
  for (let i = 0; i < sig.length; i++) if (u8[i] !== sig[i]) return false;
  return true;
}

function decodeHead(u8) {
  if (!u8) return null;
  const n = Math.min(u8.length, 8000);
  for (let i = 0; i < n; i++) if (u8[i] === 0) return null;
  return new TextDecoder('utf-8', { fatal: false }).decode(u8);
}

/**
 * @param {string} name
 * @param {Uint8Array|null} head first bytes of the file (optional)
 * @param {{filetypes:object, languages:object}} shared
 * @returns {{ext:string, kind:string, mime:string|null, group:string, lang:string|null}}
 */
export function classify(name, head, shared) {
  const ft = shared.filetypes;
  const ext = splitExt(name, shared);
  const dotted = ext ? '.' + ext : '';
  let kind = ext ? (ft.ext_kind[dotted] ?? null) : null;
  let mime = ext ? (ft.ext_mime[dotted] ?? null) : null;
  if (ext && ext.includes('.')) {
    const last = '.' + ext.split('.').pop();
    kind = kind || (ft.ext_kind[last] ?? null);
    mime = mime || (ft.ext_mime[last] ?? null);
  }
  let lang = null;
  const u8 = head ? (head instanceof Uint8Array ? head : new Uint8Array(head)) : null;
  if (u8 && kind === null) {
    for (const [sig, k, m] of MAGIC) {
      if (startsWith(u8, sig)) { kind = k; mime = mime || m; break; }
    }
  }
  const text = decodeHead(u8);
  if (kind === null || TEXTUAL.includes(kind)) {
    const det = detectorFor(shared.languages).detect(name, text);
    if (det && TEXTUAL.includes(det.kind)) {
      if (kind === null) kind = det.kind;
      lang = langId(shared.languages, det.language);
    }
  }
  if (kind === null) kind = 'other';
  return { ext, kind, mime, group: groupOf(kind, shared), lang };
}
