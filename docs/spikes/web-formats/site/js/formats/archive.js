// archive.js - member LISTINGS for archives without unpacking them (names are what you search for).
//   zip & friends : central directory only (zip.js)                       - any size, two small reads
//   tar           : walks the 512-byte headers with Blob.slice(), skipping file bodies  - any size
//   tar.gz / tgz  : streamed through DecompressionStream('gzip'), headers parsed on the fly, bodies discarded;
//                   bounded by a byte budget and a deadline (a 1 GiB-of-zeros bomb costs time, never memory)
//   gz            : original name from the header + a text preview of the first bytes
//   7z / rar      : optional vendor/optional/7zz.wasm (1.6 MB, lazy).  Their headers are LZMA-compressed - no cheap trick.
//   bz2 / xz / zst: no browser decoder -> recognised, not listed (documented gap)
import { readZipDirectory } from './zip.js';
import { Gunzip } from '../../vendor/fflate.js';
import { sniffText, decodeText } from './sniff.js';

const MAX_NAMES = 20000;
const finish = (names, total, extra = {}) => ({ text: names.join('\n'), title: null, meta: { entries: total, ...extra }, truncated: names.length < total || !!extra.partial });

export async function listZip(blob) {
  const dir = await readZipDirectory(blob, { maxEntries: 200000 });
  let size = 0, enc = 0; for (const e of dir.entries) { size += e.size; if (e.encrypted) enc++; }
  return finish(dir.entries.slice(0, MAX_NAMES).map((e) => e.name), dir.total, { uncompressedBytes: size, encrypted: enc, comment: dir.comment || undefined });
}

// ---- tar ------------------------------------------------------------------------------------------------------------
const tdec = new TextDecoder();
const cstr = (b, o, n) => { let e = o; while (e < o + n && b[e] !== 0) e++; return tdec.decode(b.subarray(o, e)); };
function tarSize(b) {
  if (b[124] & 0x80) { let v = 0; for (let i = 125; i < 136; i++) v = v * 256 + b[i]; return v; }                 // GNU base-256
  return parseInt(cstr(b, 124, 12).trim() || '0', 8) || 0;
}
/** incremental tar header parser: feed(bytes) repeatedly; it records names and tells how many body bytes to skip */
class TarScan {
  constructor() { this.names = []; this.total = 0; this.bytes = 0; this.skip = 0; this.buf = new Uint8Array(0); this.longName = null; this.done = false; this.wantBody = 0; this.bodyChunks = []; }
  header(h) {
    if (h.every((x) => x === 0)) { this.done = true; return 0; }
    const type = String.fromCharCode(h[156] || 48), size = tarSize(h);
    if (type === 'L' || type === 'x') { this.wantBody = size; this.bodyType = type; return (512 - (size % 512)) % 512; }    // GNU long name / pax header: body is the name
    let name = this.longName || (cstr(h, 257, 5) === 'ustar' && h[345] ? cstr(h, 345, 155) + '/' : '') + cstr(h, 0, 100);
    this.longName = null;
    if (type !== 'g') { this.total++; this.bytes += size; if (this.names.length < MAX_NAMES) this.names.push(type === '5' && !name.endsWith('/') ? name + '/' : name); }
    return Math.ceil(size / 512) * 512;
  }
  special(body) {
    if (this.bodyType === 'L') this.longName = cstr(body, 0, body.length);
    else { const m = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(tdec.decode(body)); if (m) this.longName = m[1]; }
  }
}

export async function listTar(blob) {
  const scan = new TarScan();
  const WINDOW = 256 << 10;
  let win = new Uint8Array(0), winOff = 0;
  const read = async (off, n) => { if (off < winOff || off + n > winOff + win.length) { win = new Uint8Array(await blob.slice(off, off + Math.max(n, WINDOW)).arrayBuffer()); winOff = off; } return win.subarray(off - winOff, off - winOff + n); };
  for (let off = 0; off + 512 <= blob.size && !scan.done;) {
    const h = await read(off, 512); if (h.length < 512) break;
    const skip = scan.header(h); off += 512;
    if (scan.wantBody) { scan.special(await read(off, scan.wantBody)); off += scan.wantBody + skip; scan.wantBody = 0; } else off += skip;
  }
  return finish(scan.names, scan.total, { uncompressedBytes: scan.bytes });
}

/** a web ReadableStream of the gunzipped bytes: native DecompressionStream, else fflate */
function gunzipStream(blob) {
  if (typeof DecompressionStream === 'function') return blob.stream().pipeThrough(new DecompressionStream('gzip'));
  const src = blob.stream().getReader();
  return new ReadableStream({ async pull(ctrl) {
    if (!this.gz) this.gz = new Gunzip((chunk) => ctrl.enqueue(chunk));
    const { done, value } = await src.read();
    if (done) { this.gz.push(new Uint8Array(0), true); ctrl.close(); } else this.gz.push(value, false);
  } });
}

export async function listTarGz(blob, { maxBytes = 4 * 2 ** 30, deadline = Infinity } = {}) {
  const scan = new TarScan();
  const reader = gunzipStream(blob).getReader();
  let pending = new Uint8Array(0), skip = 0, seen = 0, partial = false, special = null;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      seen += value.length;
      let v = value;
      if (skip >= v.length) { skip -= v.length; v = null; } else if (skip > 0) { v = v.subarray(skip); skip = 0; }
      if (v) {
        if (pending.length) { const b = new Uint8Array(pending.length + v.length); b.set(pending); b.set(v, pending.length); v = b; pending = new Uint8Array(0); }
        let o = 0;
        while (!scan.done) {
          if (special !== null) { if (v.length - o < special.need) break; scan.special(v.subarray(o, o + scan.wantBody)); o += special.need; scan.wantBody = 0; special = null; continue; }
          if (v.length - o < 512) break;
          const s = scan.header(v.subarray(o, o + 512)); o += 512;
          if (scan.wantBody) { special = { need: scan.wantBody + s }; continue; }
          if (s > v.length - o) { skip = s - (v.length - o); o = v.length; break; }
          o += s;
        }
        if (o < v.length) pending = v.slice(o);
      }
      if (scan.done) break;
      if (seen > maxBytes || performance.now() > deadline) { partial = true; break; }
    }
  } finally { reader.cancel().catch(() => {}); }
  return finish(scan.names, scan.total, { uncompressedBytes: scan.bytes, inflatedBytes: seen, partial: partial || undefined });
}

/** .gz of a single file: header name + first bytes as text when they are text */
export async function previewGzip(blob, { previewBytes = 1 << 20 } = {}) {
  const head = new Uint8Array(await blob.slice(0, 1024).arrayBuffer());
  let name = null;
  if (head[3] & 8) { let o = 10; if (head[3] & 4) o += 2 + (head[10] | (head[11] << 8)); let e = o; while (e < head.length && head[e] !== 0) e++; name = new TextDecoder('windows-1252').decode(head.subarray(o, e)); }
  const reader = gunzipStream(blob).getReader();
  const chunks = []; let n = 0;
  try { while (n < previewBytes) { const { done, value } = await reader.read(); if (done) break; chunks.push(value); n += value.length; } } finally { reader.cancel().catch(() => {}); }
  const buf = new Uint8Array(Math.min(n, previewBytes)); let o = 0; for (const c of chunks) { const k = Math.min(c.length, buf.length - o); buf.set(c.subarray(0, k), o); o += k; if (o >= buf.length) break; }
  const sn = sniffText(buf, n >= previewBytes);
  return { text: (name ? name + '\n' : '') + (sn.isText ? decodeText(buf, sn.encoding) : ''), title: null, meta: { originalName: name, innerIsText: sn.isText }, truncated: n >= previewBytes };
}

/** 7z / rar listing through 7-Zip compiled to wasm.  The file is mounted read-only with WORKERFS (no copy into wasm memory). */
let sevenZipFactory = null;
export async function list7z(blob, name = 'archive.7z') {
  if (!sevenZipFactory) sevenZipFactory = (await import('../../vendor/optional/7zz.es6.js')).default;
  const lines = [], errs = [];
  const wasmUrl = new URL('../../vendor/optional/7zz.wasm', import.meta.url).href;
  const sz = await sevenZipFactory({ locateFile: () => wasmUrl, print: (l) => lines.push(l), printErr: (l) => errs.push(l) });
  sz.FS.mkdir('/in');
  sz.FS.mount(sz.WORKERFS, { blobs: [{ name: 'a', data: blob }] }, '/in');
  // -p: empty password, never prompt.  -bd: no progress (it is written with backspaces INTO the listing).  -bse1: errors to stdout.
  let exit = 0;
  try { exit = sz.callMain(['l', '-slt', '-ba', '-bd', '-bse1', '-p', '/in/a']) | 0; } catch (e) { exit = e && typeof e.status === 'number' ? e.status : 2; }
  const names = []; let total = 0, encrypted = false, isDir = false, cur = null;
  for (let l of lines) {
    const bs = l.lastIndexOf('\b'); if (bs >= 0) l = l.slice(bs + 1);
    if (l.startsWith('Path = ')) cur = l.slice(7); else if (l.startsWith('Folder = ')) isDir = l.endsWith('+'); else if (l.startsWith('Encrypted = +')) encrypted = true;
    else if (l === '' && cur !== null) { total++; if (names.length < MAX_NAMES) names.push(isDir ? cur + '/' : cur); cur = null; isDir = false; }
  }
  if (cur !== null) { total++; names.push(cur); }
  if (name === '__debug') return { lines, errs, exit };
  const all = lines.concat(errs).join('\n');
  if (total === 0 && /encrypted archive|Wrong password/i.test(all)) throw new Error('archive is encrypted (file names too)');
  if (total === 0 && exit !== 0) throw new Error('7-Zip could not open the archive (encrypted or damaged; exit ' + exit + ')');
  return finish(names, total, { encrypted: encrypted || undefined });
}
