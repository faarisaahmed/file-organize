// ole.js (P08; lifted from docs/spikes/web-formats) - minimal reader for the OLE2 / Compound File Binary container used by legacy .doc .xls .ppt .msg .msi.
// Enough to list the streams and read one: header, DIFAT, FAT, directory, mini-FAT, mini-stream.  ~80 lines, no dependency
// (the `cfb` npm package does the same in 70 KB).  Input is the whole file as Uint8Array (callers cap the size).
export const OLE_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

export class OleError extends Error {}

export class Ole {
  /** @param {Uint8Array} u8 */
  constructor(u8) {
    if (u8.length < 512 || OLE_MAGIC.some((b, i) => u8[i] !== b)) throw new OleError('not an OLE compound file');
    const d = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    this.u8 = u8;
    const ss = this.ss = 1 << d.getUint16(30, true), mss = this.mss = 1 << d.getUint16(32, true);
    if (ss !== 512 && ss !== 4096) throw new OleError('bad sector size');
    this.miniCutoff = d.getUint32(56, true);
    const sectorOff = (s) => (s + 1) * ss;
    const max = Math.floor(u8.length / ss) + 1;
    // DIFAT: 109 entries in the header, then a chain of DIFAT sectors
    const fatSectors = [];
    for (let i = 0; i < 109; i++) { const s = d.getUint32(76 + i * 4, true); if (s < 0xfffffffa) fatSectors.push(s); }
    for (let s = d.getUint32(68, true), guard = 0; s < 0xfffffffa && guard++ < max; ) {
      const o = sectorOff(s); if (o + ss > u8.length) break;
      for (let i = 0; i < ss / 4 - 1; i++) { const f = d.getUint32(o + i * 4, true); if (f < 0xfffffffa) fatSectors.push(f); }
      s = d.getUint32(o + ss - 4, true);
    }
    const per = ss / 4;
    const fat = this.fat = new Uint32Array(fatSectors.length * per);
    fatSectors.forEach((s, k) => { const o = sectorOff(s); if (o + ss <= u8.length) for (let i = 0; i < per; i++) fat[k * per + i] = d.getUint32(o + i * 4, true); });
    const chain = (start, limit = max) => { const out = []; for (let s = start, g = 0; s < 0xfffffffa && s < fat.length && g++ < limit; s = fat[s]) out.push(s); return out; };
    const readChain = (start, size) => {
      const secs = chain(start), out = new Uint8Array(size === undefined ? secs.length * ss : size);
      let o = 0;
      for (const s of secs) { if (o >= out.length) break; const src = sectorOff(s); out.set(u8.subarray(src, Math.min(src + Math.min(ss, out.length - o), u8.length)), o); o += ss; }
      return out;
    };
    this._readChain = readChain;
    // directory
    const dir = readChain(d.getUint32(48, true)), dd = new DataView(dir.buffer);
    this.entries = [];
    for (let o = 0; o + 128 <= dir.length; o += 128) {
      const nameLen = dd.getUint16(o + 64, true), type = dir[o + 66];
      if (type === 0 || nameLen < 2 || nameLen > 64) continue;
      let name = ''; for (let i = 0; i < nameLen - 2; i += 2) name += String.fromCharCode(dd.getUint16(o + i, true));
      this.entries.push({ name, type, start: dd.getUint32(o + 116, true), size: dd.getUint32(o + 120, true) });   // type 1 storage, 2 stream, 5 root
    }
    const root = this.entries.find((x) => x.type === 5);
    this._mini = root ? readChain(root.start, root.size) : new Uint8Array(0);
    const mf = readChain(d.getUint32(60, true)); this.miniFat = new Uint32Array(mf.buffer, 0, mf.length >> 2);
  }

  names() { return this.entries.filter((e) => e.type === 2).map((e) => e.name); }

  /** @returns {Uint8Array|null} */
  stream(name, maxBytes = 256 << 20) {
    const e = this.entries.find((x) => x.type === 2 && x.name === name);
    if (!e) return null;
    if (e.size > maxBytes) throw new OleError(`stream ${name} is ${e.size} bytes`);
    if (e.size >= this.miniCutoff) return this._readChain(e.start, e.size);
    const out = new Uint8Array(e.size); let o = 0;
    for (let s = e.start, g = 0; s < 0xfffffffa && s < this.miniFat.length && o < e.size && g++ < this.miniFat.length; s = this.miniFat[s]) {
      out.set(this._mini.subarray(s * this.mss, Math.min(s * this.mss + Math.min(this.mss, e.size - o), this._mini.length)), o); o += this.mss;
    }
    return out;
  }
}

/** cheap sub-type sniff from the stream names: which Office app wrote this compound file? */
export function oleSubtype(names) {
  const has = (n) => names.includes(n);
  if (has('WordDocument')) return { ext: '.doc', kind: 'document', mime: 'application/msword' };
  if (has('Workbook') || has('Book')) return { ext: '.xls', kind: 'spreadsheet', mime: 'application/vnd.ms-excel' };
  if (has('PowerPoint Document')) return { ext: '.ppt', kind: 'presentation', mime: 'application/vnd.ms-powerpoint' };
  if (names.some((n) => n.startsWith('__substg1.0_'))) return { ext: '.msg', kind: 'email', mime: 'application/vnd.ms-outlook' };
  if (has('VisioDocument')) return { ext: '.vsd', kind: 'design', mime: 'application/vnd.visio' };
  if (names.some((n) => n === '\u0005SummaryInformation') && names.some((n) => /^[\u4840-\uffff]/.test(n))) return { ext: '.msi', kind: 'app', mime: 'application/x-msi' };
  return null;
}
