// Page-side helpers the leader worker cannot do itself (docs/SPEC.md §10.2, §10.5, §10.8). Owner: P07.
//
// hostHandlers(engine)  rpc handlers the page serves to the leader (`host.call(method, params)` in the leader):
//   decodeAudio({file|bytes, maxSeconds?}) -> {sampleRate:16000, channels:1, duration, samples:Float32Array}
//                                            (Web Audio is window-only; samples transferred)
//   rasterizeSvg({file|bytes, size}) -> {mime:'image/png', bytes:Uint8Array}|null   (<img> + canvas: no scripts,
//                                            no external fetches inside an image)
//   persist() -> boolean                     navigator.storage.persist() (window-only)
//   battery() -> {charging, level}|null      navigator.getBattery() (window-only)
//   visible() -> boolean
// Page helpers used by WebEngine inside a click (user activation):
//   pickFolders() -> RootSource[]            showDirectoryPicker({mode:'read', id:'sift'}) or a hidden
//                                            <input type=file webkitdirectory multiple>
//   requestPermission(handle, mode) -> 'granted'|'denied'|'prompt'
//   pickBackupFile() -> FileSystemFileHandle|null
import { ERR, SiftError } from '../contract.js';
import { withTransfer } from '../rpc.js';
import { isWindows } from './platform.js';

const AUDIO_RATE = 16000;

async function bytesOf(p) {
  if (p && p.file) return new Uint8Array(await p.file.arrayBuffer());
  if (p && p.bytes) return p.bytes instanceof Uint8Array ? p.bytes : new Uint8Array(p.bytes);
  throw new SiftError(ERR.BAD_REQUEST, 'decodeAudio needs file or bytes');
}

/** Decode audio to 16 kHz mono Float32 (Web Audio resamples inside an OfflineAudioContext). */
export async function decodeAudio(p) {
  const OAC = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
  if (!OAC) throw new SiftError(ERR.UNSUPPORTED, 'Web Audio is not available');
  const u8 = await bytesOf(p);
  const ctx = new OAC(1, AUDIO_RATE, AUDIO_RATE);
  let buf;
  try {
    buf = await ctx.decodeAudioData(u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength));
  } catch (e) {
    throw new SiftError(ERR.CODEC, "couldn't decode this audio");
  }
  // decodeAudioData resamples to the context rate; mix down to mono
  const maxSamples = p && p.maxSeconds ? Math.floor(Number(p.maxSeconds) * buf.sampleRate) : buf.length;
  const n = Math.min(buf.length, maxSamples);
  const out = new Float32Array(n);
  for (let c = 0; c < buf.numberOfChannels; c++) {
    const ch = buf.getChannelData(c);
    for (let i = 0; i < n; i++) out[i] += ch[i];
  }
  if (buf.numberOfChannels > 1) for (let i = 0; i < n; i++) out[i] /= buf.numberOfChannels;
  return { sampleRate: buf.sampleRate, channels: 1, duration: buf.duration, samples: out };
}

/** Rasterise an SVG through <img> (scripts and external resources never run in image context). */
export async function rasterizeSvg(p) {
  const u8 = await bytesOf(p);
  const size = Math.max(16, Math.min(2048, Number((p && p.size) || 256)));
  const url = URL.createObjectURL(new Blob([u8], { type: 'image/svg+xml' }));
  try {
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
    await img.decode();
    const w = img.naturalWidth || size;
    const h = img.naturalHeight || size;
    const scale = Math.min(size / w, size / h, 8);
    const cw = Math.max(1, Math.round(w * scale));
    const ch = Math.max(1, Math.round(h * scale));
    const canvas = document.createElement('canvas');
    canvas.width = cw;
    canvas.height = ch;
    canvas.getContext('2d').drawImage(img, 0, 0, cw, ch);
    const blob = await new Promise((r) => canvas.toBlob(r, 'image/png'));
    if (!blob) return null;
    return { mime: 'image/png', bytes: new Uint8Array(await blob.arrayBuffer()) };
  } catch { return null; } finally { URL.revokeObjectURL(url); }
}

export async function persist() {
  try { return Boolean(navigator.storage && navigator.storage.persist && (await navigator.storage.persist())); } catch { return false; }
}

export async function battery() {
  try {
    if (typeof navigator.getBattery !== 'function') return null;
    const b = await navigator.getBattery();
    return { charging: b.charging, level: b.level };
  } catch { return null; }
}

/** The rpc handler table the page serves to the leader. */
export function hostHandlers(extra = {}) {
  return {
    decodeAudio: async ([p]) => {
      const out = await decodeAudio(p || {});
      return withTransfer(out, [out.samples.buffer]);
    },
    rasterizeSvg: async ([p]) => {
      const out = await rasterizeSvg(p || {});
      return out ? withTransfer(out, [out.bytes.buffer]) : null;
    },
    persist: async () => persist(),
    battery: async () => battery(),
    visible: async () => globalThis.document ? document.visibilityState === 'visible' : true,
    ...extra,
  };
}

// ------------------------------------------------------------------ page helpers (need a click)
/** Folder picker: FS Access where available, else a hidden webkitdirectory input. */
// R16 (measured on the pinned Chromium 143.0.7499.4, tests/web/engine/r16-blocklist.spec.mjs, docs/progress/P07.md):
// Chrome refuses the home folder, ~/Desktop, ~/Documents, ~/Downloads, ~/Library and everything inside it (including
// iCloud Drive, ~/Library/Mobile Documents), /, /Users and /Applications; sub-folders of Desktop/Documents/Downloads
// and ~/Pictures, ~/Movies, ~/Music are allowed. Chrome shows its own "can't open this folder" message; a refusal
// that reaches the page as SecurityError/NotAllowedError becomes E_PERMISSION {reason:'refused'} (§3.9 "folder
// blocked"); cancelling the picker (AbortError) is not an error.
export async function pickFolders({ doc = globalThis.document } = {}) {
  if (typeof globalThis.showDirectoryPicker === 'function') {
    try {
      const handle = await globalThis.showDirectoryPicker({ mode: 'read', id: 'sift' });
      return handle ? [{ source: 'handle', handle }] : [];
    } catch (e) {
      if (e && e.name === 'AbortError') return [];
      if (e && (e.name === 'SecurityError' || e.name === 'NotAllowedError')) {
        throw new SiftError(ERR.PERMISSION, `The browser won't share that folder. Pick a folder inside it${isWindows() ? '' : ', or use the Mac app'}.`, { reason: 'refused' });
      }
      throw new SiftError(ERR.INTERNAL, String((e && e.message) || e));
    }
  }
  return pickWithInput({ doc, directory: true });
}

/** Hidden <input type=file webkitdirectory>. Resolves [] when cancelled. */
export function pickWithInput({ doc = globalThis.document, directory = true } = {}) {
  return new Promise((resolve) => {
    const input = doc.createElement('input');
    input.type = 'file';
    input.multiple = true;
    if (directory) { input.webkitdirectory = true; input.setAttribute('webkitdirectory', ''); }
    input.hidden = true;
    let settled = false;
    const done = (v) => { if (settled) return; settled = true; input.remove(); resolve(v); };
    input.addEventListener('change', () => {
      const files = Array.from(input.files || []);
      if (!files.length) { done([]); return; }
      const w = files[0].webkitRelativePath || '';
      const name = w.includes('/') ? w.slice(0, w.indexOf('/')) : `Dropped files ${new Date().toISOString().slice(0, 10)}`;
      done([{ source: 'files', files, name }]);
    });
    input.addEventListener('cancel', () => done([]));
    doc.body.appendChild(input);
    input.click();
  });
}

/** requestPermission on a handle (inside a click). */
export async function requestPermission(handle, mode = 'read') {
  if (!handle || typeof handle.requestPermission !== 'function') return 'granted';
  try {
    const q = typeof handle.queryPermission === 'function' ? await handle.queryPermission({ mode }) : 'prompt';
    if (q === 'granted') return q;
    return await handle.requestPermission({ mode });
  } catch (e) {
    if (e && e.name === 'NotFoundError') return 'missing';
    return 'denied';
  }
}

/**
 * True when the folder behind a directory handle no longer exists (§7.6 NotFoundError on the root). Permission
 * queries do not check that: a deleted folder still answers 'granted', so the listing is what tells.
 */
export async function handleMissing(handle) {
  if (!handle || typeof handle.keys !== 'function') return false;
  try {
    const it = handle.keys();
    await it.next();
    if (typeof it.return === 'function') await it.return();
    return false;
  } catch (e) {
    return Boolean(e && e.name === 'NotFoundError');
  }
}

/** Chromium auto backup (§10.8): pick the backup file once (inside a click). */
export async function pickBackupFile() {
  if (typeof globalThis.showSaveFilePicker !== 'function') return null;
  try {
    return await globalThis.showSaveFilePicker({ suggestedName: 'Sift tags.sift.json',
      types: [{ description: 'Sift backup', accept: { 'application/json': ['.json'] } }] });
  } catch { return null; }
}
