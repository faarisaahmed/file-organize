// zip.js (P08; lifted from docs/spikes/web-formats) - ZIP reader that works on a Blob/File WITHOUT loading it: it reads the end-of-central-directory record and the
// central directory with Blob.slice(), so listing a 10 GB archive costs two small reads.  Zip64 is supported.
// Single members are inflated on demand with a hard output cap (zip-bomb safe): native DecompressionStream('deflate-raw')
// when the browser has it (Chrome 103, Safari 16.4, Firefox 113), otherwise fflate.
import { Inflate } from '../../../../vendor/fflate.js';

const u16 = (d, o) => d.getUint16(o, true), u32 = (d, o) => d.getUint32(o, true);
const u64 = (d, o) => d.getUint32(o, true) + d.getUint32(o + 4, true) * 4294967296;
const utf8 = new TextDecoder('utf-8', { fatal: true }), latin = new TextDecoder('windows-1252');
const dosDate = (date, time) => (date === 0 ? null : new Date(1980 + (date >> 9), ((date >> 5) & 15) - 1, date & 31, time >> 11, (time >> 5) & 63, (time & 31) * 2).getTime());

export class ZipError extends Error {}

/**
 * @param {Blob} blob
 * @param {{maxEntries?:number, maxDirectoryBytes?:number}} opt
 * @returns {Promise<{entries:{name:string,size:number,compressedSize:number,method:number,offset:number,isDir:boolean,encrypted:boolean,mtime:number|null}[], total:number, truncated:boolean, comment:string}>}
 */
export async function readZipDirectory(blob, { maxEntries = 100000, maxDirectoryBytes = 64 << 20 } = {}) {
  const tailLen = Math.min(blob.size, 65557 + 20);
  const tail = new DataView(await blob.slice(blob.size - tailLen).arrayBuffer());
  let e = -1;
  for (let i = tailLen - 22; i >= 0; i--) if (u32(tail, i) === 0x06054b50) { e = i; break; }
  if (e < 0) throw new ZipError('not a zip file (no end-of-central-directory record)');
  let total = u16(tail, e + 10), cdSize = u32(tail, e + 12), cdOffset = u32(tail, e + 16);
  const comment = latin.decode(new Uint8Array(tail.buffer, e + 22, Math.min(u16(tail, e + 20), tailLen - e - 22)));
  if (total === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {              // zip64
    const loc = e - 20;
    if (loc < 0 || u32(tail, loc) !== 0x07064b50) throw new ZipError('zip64 locator missing');
    const z = new DataView(await blob.slice(u64(tail, loc + 8), u64(tail, loc + 8) + 56).arrayBuffer());
    if (u32(z, 0) !== 0x06064b50) throw new ZipError('zip64 end record missing');
    total = u64(z, 32); cdSize = u64(z, 40); cdOffset = u64(z, 48);
  }
  if (cdOffset + cdSize > blob.size) throw new ZipError('central directory is outside the file (truncated zip?)');
  const d = new DataView(await blob.slice(cdOffset, cdOffset + Math.min(cdSize, maxDirectoryBytes)).arrayBuffer());
  const entries = [];
  let p = 0;
  while (p + 46 <= d.byteLength && entries.length < maxEntries) {
    if (u32(d, p) !== 0x02014b50) break;
    const flags = u16(d, p + 8), nameLen = u16(d, p + 28), extraLen = u16(d, p + 30), commentLen = u16(d, p + 32);
    if (p + 46 + nameLen + extraLen + commentLen > d.byteLength) break;
    let compressedSize = u32(d, p + 20), size = u32(d, p + 24), offset = u32(d, p + 42);
    const raw = new Uint8Array(d.buffer, d.byteOffset + p + 46, nameLen);
    let name;
    if (flags & 0x800) name = new TextDecoder().decode(raw); else { try { name = utf8.decode(raw); } catch { name = latin.decode(raw); } }
    for (let x = p + 46 + nameLen, end = x + extraLen; x + 4 <= end;) {                    // zip64 extended information
      const id = u16(d, x), len = u16(d, x + 2); let q = x + 4;
      if (id === 1) { if (size === 0xffffffff) { size = u64(d, q); q += 8; } if (compressedSize === 0xffffffff) { compressedSize = u64(d, q); q += 8; } if (offset === 0xffffffff) offset = u64(d, q); }
      x += 4 + len;
    }
    entries.push({ name, size, compressedSize, method: u16(d, p + 10), offset, isDir: name.endsWith('/'), encrypted: (flags & 1) === 1, mtime: dosDate(u16(d, p + 14), u16(d, p + 12)) });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return { entries, total, truncated: entries.length < total, comment };
}

/** inflate raw-deflate bytes, refusing to produce more than `cap` bytes */
const NATIVE_MIN = 256 << 10;   // measured: native wins 4x on multi-MB members, fflate wins on thousands of tiny ones
export async function inflateCapped(compressed, cap, forceFflate) {
  const chunks = []; let total = 0;
  if (forceFflate === false || (forceFflate === undefined && compressed.length >= NATIVE_MIN && typeof DecompressionStream === 'function')) {
    let ds;
    try { ds = new DecompressionStream('deflate-raw'); } catch { ds = null; }
    if (ds) {
      const reader = new Blob([compressed]).stream().pipeThrough(ds).getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > cap) { await reader.cancel(); throw new ZipError(`member inflates to more than ${cap} bytes`); }
        chunks.push(value);
      }
      return concat(chunks, total);
    }
  }
  const inf = new Inflate((chunk) => { total += chunk.length; if (total > cap) throw new ZipError(`member inflates to more than ${cap} bytes`); chunks.push(chunk); });
  for (let i = 0; i < compressed.length; i += 16384) inf.push(compressed.subarray(i, i + 16384), i + 16384 >= compressed.length);   // small pushes keep one step's output bounded
  return concat(chunks, total);
}
const concat = (chunks, total) => { if (chunks.length === 1) return chunks[0]; const out = new Uint8Array(total); let o = 0; for (const c of chunks) { out.set(c, o); o += c.length; } return out; };

/** read one member (stored or deflated) as bytes; throws ZipError if it is encrypted, too large, or uses another method.
 *  `src` is the Blob, or a Uint8Array holding the whole archive (see openZip). */
export async function readZipEntry(src, entry, maxBytes = 64 << 20, forceFflate) {
  if (entry.encrypted) throw new ZipError('member is encrypted');
  if (entry.size > maxBytes) throw new ZipError(`member is ${entry.size} bytes (limit ${maxBytes})`);
  let data;
  if (src instanceof Uint8Array) {
    const h = new DataView(src.buffer, src.byteOffset + entry.offset, Math.min(30, src.length - entry.offset));
    if (h.byteLength < 30 || u32(h, 0) !== 0x04034b50) throw new ZipError('bad local header');
    const start = entry.offset + 30 + u16(h, 26) + u16(h, 28);
    data = src.subarray(start, start + entry.compressedSize);
  } else {
    // ONE read for header + data in the common case: every Blob read is an IPC round trip (~0.25 ms measured in Chromium)
    const guess = 30 + 256 + entry.compressedSize;
    let buf = new Uint8Array(await src.slice(entry.offset, entry.offset + guess).arrayBuffer());
    const h = new DataView(buf.buffer);
    if (h.byteLength < 30 || u32(h, 0) !== 0x04034b50) throw new ZipError('bad local header');
    const skip = 30 + u16(h, 26) + u16(h, 28);
    if (skip + entry.compressedSize > buf.length) buf = new Uint8Array(await src.slice(entry.offset, entry.offset + skip + entry.compressedSize).arrayBuffer());
    data = buf.subarray(skip, skip + entry.compressedSize);
  }
  if (data.length < entry.compressedSize) throw new ZipError('member data is truncated');
  if (entry.method === 0) return data;
  if (entry.method === 8) return inflateCapped(data, maxBytes, forceFflate);
  throw new ZipError('unsupported compression method ' + entry.method);
}

/**
 * convenience: open a zip and get { entries, map, has(name), bytes(name,max), text(name,max) }.
 * Archives up to `bufferBelow` bytes (default 32 MiB - every office document) are read into memory ONCE, because a
 * docx/pptx/epub needs dozens of members and per-member Blob reads dominate otherwise.  Larger ones stay on disk.
 */
export async function openZip(blob, opt = {}) {
  const dir = await readZipDirectory(blob, opt);
  const map = new Map(dir.entries.map((x) => [x.name, x]));
  const src = blob.size <= (opt.bufferBelow ?? 32 << 20) ? new Uint8Array(await blob.arrayBuffer()) : blob;
  const bytes = async (name, max) => { const en = map.get(name); if (!en) return null; return readZipEntry(src, en, max, opt.forceFflate); };
  return { ...dir, map, has: (n) => map.has(n), bytes, text: async (name, max) => { const b = await bytes(name, max); return b === null ? null : new TextDecoder().decode(b); } };
}
