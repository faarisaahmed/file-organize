// legacy.js (P08; lifted from docs/spikes/web-formats) - text from the pre-2007 binary Office formats and RTF, in plain JS (no library, ~300 lines).
//   .doc  Word 97-2003: FIB -> CLX piece table in the table stream -> text pieces (cp1252 or UTF-16LE)
//   .xls  Excel 97-2003 (BIFF8, basic BIFF5): BOUNDSHEET names, SST shared strings (with CONTINUE splits), LABELSST/LABEL/NUMBER/RK/MULRK/FORMULA cells
//   .ppt  PowerPoint 97-2003: every TextCharsAtom / TextBytesAtom in the "PowerPoint Document" stream, master slides skipped
//   .rtf  group/destination aware: \'hh in the right code page (per-font charset), \uN, skips fonttbl/pict/fields...
// What this deliberately does NOT do: formatting, embedded objects, password-protected files (reported as an error),
// Word 6/95 and Works files, "fast-saved" ppt edit history.  For those the Mac app has textutil; the browser shows the
// file as recognised-but-not-indexed.  SheetJS (vendor/optional/xlsx.js) is the fallback for odd spreadsheets.
import { Ole } from './ole.js';

const CP = { 1250: 'windows-1250', 1251: 'windows-1251', 1252: 'windows-1252', 1253: 'windows-1253', 1254: 'windows-1254', 1255: 'windows-1255', 1256: 'windows-1256', 1257: 'windows-1257', 1258: 'windows-1258',
  874: 'windows-874', 932: 'shift_jis', 936: 'gbk', 949: 'euc-kr', 950: 'big5', 10000: 'macintosh', 65001: 'utf-8', 866: 'ibm866', 20866: 'koi8-r', 28591: 'windows-1252', 28592: 'iso-8859-2', 437: 'windows-1252', 850: 'windows-1252' };
const decoder = (cp) => { try { return new TextDecoder(CP[cp] || 'windows-1252'); } catch { return new TextDecoder('windows-1252'); } };
const utf16 = new TextDecoder('utf-16le');
const tidy = (s) => s.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();

/** title/author/subject/keywords from the \x05SummaryInformation property set, if present */
function summaryInfo(ole) {
  const meta = {};
  try {
    const b = ole.stream('\u0005SummaryInformation', 1 << 20);
    if (!b || b.length < 48) return meta;
    const d = new DataView(b.buffer, b.byteOffset, b.byteLength), sec = d.getUint32(44, true), count = d.getUint32(sec + 4, true);
    const props = new Map();
    for (let i = 0; i < count && sec + 8 + i * 8 + 8 <= b.length; i++) props.set(d.getUint32(sec + 8 + i * 8, true), sec + d.getUint32(sec + 12 + i * 8, true));
    let cp = 1252;
    if (props.has(1)) { const v = d.getUint16(props.get(1) + 4, true); cp = v === 0xfde9 ? 65001 : v; }
    const str = (id) => {
      const o = props.get(id); if (o === undefined || o + 8 > b.length) return null;
      const type = d.getUint32(o, true), len = d.getUint32(o + 4, true);
      if (type === 0x1e) return decoder(cp).decode(b.subarray(o + 8, o + 8 + len)).replace(/\0+$/, '') || null;
      if (type === 0x1f) return utf16.decode(b.subarray(o + 8, o + 8 + len * 2)).replace(/\0+$/, '') || null;
      return null;
    };
    for (const [k, id] of [['title', 2], ['subject', 3], ['author', 4], ['keywords', 5], ['modifiedBy', 8], ['application', 18]]) { const v = str(id); if (v) meta[k] = v; }
  } catch { /* metadata is optional */ }
  return meta;
}

// ------------------------------------------------------------------------------------------------ .doc
export function extractDoc(u8) {
  const ole = new Ole(u8);
  const wd = ole.stream('WordDocument');
  if (!wd || wd.length < 0x1aa) throw new Error('no WordDocument stream (Word 6/95 or not a Word file)');
  const d = new DataView(wd.buffer, wd.byteOffset, wd.byteLength);
  if (d.getUint16(0, true) !== 0xa5ec) throw new Error('unsupported Word version');
  const flags = d.getUint16(0x0a, true);
  if (flags & 0x0100) throw new Error('document is password-protected');
  const table = ole.stream(flags & 0x0200 ? '1Table' : '0Table');
  if (!table) throw new Error('table stream missing');
  const fcClx = d.getUint32(0x01a2, true), lcbClx = d.getUint32(0x01a6, true);
  const t = new DataView(table.buffer, table.byteOffset, table.byteLength);
  let p = fcClx; const end = Math.min(fcClx + lcbClx, table.length);
  while (p < end && table[p] === 1) p += 3 + t.getUint16(p + 1, true);                           // skip Prc (property modifiers)
  if (p >= end || table[p] !== 2) throw new Error('piece table not found');
  const lcb = t.getUint32(p + 1, true), base = p + 5, n = Math.floor((lcb - 4) / 12);
  const cp1252 = new TextDecoder('windows-1252');
  const parts = [];
  for (let i = 0; i < n; i++) {
    const cpStart = t.getUint32(base + i * 4, true), cpEnd = t.getUint32(base + (i + 1) * 4, true);
    const fc = t.getUint32(base + (n + 1) * 4 + i * 8 + 2, true), count = cpEnd - cpStart;
    if (count <= 0) continue;
    if (fc & 0x40000000) { const off = (fc & 0x3fffffff) >>> 1; parts.push(cp1252.decode(wd.subarray(off, Math.min(off + count, wd.length)))); } else parts.push(utf16.decode(wd.subarray(fc, Math.min(fc + count * 2, wd.length))));
  }
  // control characters: 0D paragraph, 07 cell/row mark, 0B line break, 0C page break, 13..14 field code (dropped), 14..15 field result (kept)
  const raw = parts.join('');
  let out = '', field = 0;
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    if (c === 0x13) { field++; continue; }
    if (c === 0x14) { if (field > 0) field--; continue; }
    if (c === 0x15) continue;
    if (field > 0) continue;
    if (c === 0x0d || c === 0x0b || c === 0x0c) out += '\n';
    else if (c === 0x07) out += '\t';
    else if (c === 0x1e || c === 0x1f) out += c === 0x1e ? '-' : '';
    else if (c === 0xa0) out += ' ';
    else if (c >= 0x20 || c === 0x09) out += raw[i];
  }
  const meta = summaryInfo(ole);
  return { text: tidy(out.replace(/\t+\n/g, '\n')), title: meta.title || null, meta };
}

// ------------------------------------------------------------------------------------------------ .xls
const BUILTIN_DATE = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47]);
const isDateFormat = (code) => /[dmyhs]/i.test(code.replace(/"[^"]*"|\[[^\]]*\]|\\./g, '')) && !/^[#0?,. %E+-]+$/i.test(code) && !/general/i.test(code);
function xlSerial(v, d1904) {
  const dt = new Date(Math.round((v + (d1904 ? 1462 : 0) - 25569) * 86400000));
  if (isNaN(dt)) return String(v);
  const iso = dt.toISOString();
  return v % 1 === 0 ? iso.slice(0, 10) : iso.slice(0, 19).replace('T', ' ');
}
const num = (v) => (Number.isInteger(v) ? String(v) : String(Math.round(v * 1e10) / 1e10));

export function extractXls(u8, { maxCells = 2000000 } = {}) {
  const ole = new Ole(u8);
  const wb = ole.stream('Workbook') || ole.stream('Book');
  if (!wb) throw new Error('no Workbook stream');
  const d = new DataView(wb.buffer, wb.byteOffset, wb.byteLength);
  const sst = [], sheets = [], xfs = [], formats = new Map();
  let biff8 = true, d1904 = false, codepage = 1252;
  const bytesDec = () => decoder(codepage);
  /** read a BIFF8 unicode string that may be split over CONTINUE records. segs = [[start,end],...]; pos = {s,o} cursor */
  const readStr = (segs, pos, cch, lenBytes) => {
    const flags = wb[pos.o++]; let high = flags & 1; const rich = flags & 8, ext = flags & 4;
    let runs = 0, extLen = 0;
    if (rich) { runs = d.getUint16(pos.o, true); pos.o += 2; }
    if (ext) { extLen = d.getUint32(pos.o, true); pos.o += 4; }
    let s = '', left = cch;
    while (left > 0) {
      const avail = segs[pos.s][1] - pos.o;
      if (avail <= 0) { if (++pos.s >= segs.length) break; pos.o = segs[pos.s][0]; high = wb[pos.o++] & 1; continue; }   // a CONTINUE restarts with its own "wide?" flag
      const take = Math.min(left, high ? avail >> 1 : avail);
      if (take === 0) { pos.o = segs[pos.s][1]; continue; }
      s += high ? utf16.decode(wb.subarray(pos.o, pos.o + take * 2)) : String.fromCharCode.apply(null, wb.subarray(pos.o, pos.o + take));
      pos.o += high ? take * 2 : take; left -= take;
    }
    let skip = runs * 4 + extLen;
    while (skip > 0 && pos.s < segs.length) { const avail = segs[pos.s][1] - pos.o; const k = Math.min(skip, avail); pos.o += k; skip -= k; if (skip > 0) { if (++pos.s >= segs.length) break; pos.o = segs[pos.s][0]; } }
    return s;
  };
  const shortStr = (o, lenSize) => {                                     // string inside one record
    const cch = lenSize === 1 ? wb[o] : d.getUint16(o, true); o += lenSize;
    if (!biff8) return bytesDec().decode(wb.subarray(o, o + cch));
    return readStr([[o, wb.length]], { s: 0, o }, cch);
  };
  const out = [];
  let sheetIdx = -1, depth = 0, row = -1, lastCol = -1, cells = 0, pendingFormula = null, seenGlobals = false;
  const put = (r, c, text) => {
    if (text === '' || cells >= maxCells) return;
    if (r !== row) { if (row !== -1) out.push('\n'); row = r; lastCol = -1; } else out.push('\t');
    out.push(text); lastCol = c; cells++;
  };
  const rk = (v) => { let x = v & 2 ? v >> 2 : (() => { const b = new DataView(new ArrayBuffer(8)); b.setUint32(4, v & 0xfffffffc, true); return b.getFloat64(0, true); })(); if (v & 1) x /= 100; return x; };
  const fmtNum = (v, xf) => { const f = xfs[xf]; const isDate = f !== undefined && (formats.has(f) ? isDateFormat(formats.get(f)) : BUILTIN_DATE.has(f)); return isDate && v > 0 ? xlSerial(v, d1904) : num(v); };
  for (let p = 0; p + 4 <= wb.length;) {
    const id = d.getUint16(p, true), len = d.getUint16(p + 2, true), o = p + 4;
    if (o + len > wb.length) break;
    switch (id) {
      case 0x0809:                                                                                                         // BOF: workbook globals first, then one substream per sheet
        depth++;
        if (!seenGlobals) { seenGlobals = true; biff8 = d.getUint16(o, true) >= 0x0600; } else if (depth === 1) { sheetIdx++; row = -1; out.push(`\n# ${sheets[sheetIdx] ?? 'Sheet' + (sheetIdx + 1)}\n`); }
        break;
      case 0x000a: depth--; break;                                                                                         // EOF
      case 0x002f: throw new Error('workbook is password-protected');                                                       // FILEPASS
      case 0x0042: codepage = d.getUint16(o, true); break;
      case 0x0022: d1904 = d.getUint16(o, true) === 1; break;
      case 0x0085: sheets.push(shortStr(o + 6, 1)); break;                                                                  // BOUNDSHEET
      case 0x00e0: xfs.push(d.getUint16(o + 2, true)); break;                                                               // XF -> number format id
      case 0x041e: formats.set(d.getUint16(o, true), shortStr(o + 2, 2)); break;                                            // FORMAT
      case 0x00fc: {                                                                                                         // SST (+ CONTINUE records)
        const segs = [[o, o + len]]; let q = o + len;
        while (q + 4 <= wb.length && d.getUint16(q, true) === 0x003c) { const l = d.getUint16(q + 2, true); segs.push([q + 4, q + 4 + l]); q += 4 + l; }
        const unique = d.getUint32(o + 4, true), pos = { s: 0, o: o + 8 };
        for (let i = 0; i < unique && pos.s < segs.length; i++) {
          if (segs[pos.s][1] - pos.o < 3) { if (++pos.s >= segs.length) break; pos.o = segs[pos.s][0]; }
          const cch = d.getUint16(pos.o, true); pos.o += 2;
          sst.push(readStr(segs, pos, cch));
        }
        break;
      }
      case 0x00fd: put(d.getUint16(o, true), d.getUint16(o + 2, true), sst[d.getUint32(o + 6, true)] ?? ''); break;        // LABELSST
      case 0x0204: put(d.getUint16(o, true), d.getUint16(o + 2, true), shortStr(o + 6, 2)); break;                          // LABEL
      case 0x0203: put(d.getUint16(o, true), d.getUint16(o + 2, true), fmtNum(d.getFloat64(o + 6, true), d.getUint16(o + 4, true))); break;   // NUMBER
      case 0x027e: put(d.getUint16(o, true), d.getUint16(o + 2, true), fmtNum(rk(d.getUint32(o + 6, true)), d.getUint16(o + 4, true))); break; // RK
      case 0x00bd: { const r = d.getUint16(o, true); let c = d.getUint16(o + 2, true); for (let q = o + 4; q + 6 <= o + len - 2; q += 6, c++) put(r, c, fmtNum(rk(d.getUint32(q + 2, true)), d.getUint16(q, true))); break; }   // MULRK
      case 0x0006: {                                                                                                         // FORMULA: cached result
        const r = d.getUint16(o, true), c = d.getUint16(o + 2, true);
        if (d.getUint16(o + 12, true) === 0xffff) { if (wb[o + 6] === 0) pendingFormula = [r, c]; else if (wb[o + 6] === 1) put(r, c, wb[o + 8] ? 'TRUE' : 'FALSE'); } else put(r, c, fmtNum(d.getFloat64(o + 6, true), d.getUint16(o + 4, true)));
        break;
      }
      case 0x0207: if (pendingFormula) { put(pendingFormula[0], pendingFormula[1], shortStr(o, 2)); pendingFormula = null; } break;   // STRING result of the formula before it
      default: break;
    }
    p = o + len;
  }
  const meta = summaryInfo(ole); meta.sheets = sheets; meta.cells = cells;
  return { text: tidy(out.join('')), title: meta.title || null, meta, truncated: cells >= maxCells };
}

// ------------------------------------------------------------------------------------------------ .ppt
export function extractPpt(u8) {
  const ole = new Ole(u8);
  const s = ole.stream('PowerPoint Document');
  if (!s) throw new Error('no "PowerPoint Document" stream');
  if (ole.names().includes('EncryptedSummary')) throw new Error('presentation is password-protected');
  const d = new DataView(s.buffer, s.byteOffset, s.byteLength);
  const out = [];
  const latin1 = new TextDecoder('windows-1252');
  let slides = 0;
  const walk = (start, end, depth) => {
    for (let p = start; p + 8 <= end;) {
      const ver = d.getUint16(p, true) & 0xf, type = d.getUint16(p + 2, true), len = d.getUint32(p + 4, true), body = p + 8, next = body + len;
      if (next > end) break;
      if (type === 4000) out.push(utf16.decode(s.subarray(body, next)), '\n');                    // TextCharsAtom
      else if (type === 4008) out.push(latin1.decode(s.subarray(body, next)), '\n');              // TextBytesAtom
      else if (type === 1016) { /* MainMaster: placeholder prompts like "Click to edit Master title style" - skip */ } else if ((ver === 0xf || type === 0xf00d) && depth < 32) { if (type === 1006) { slides++; out.push(`\n# Slide ${slides}\n`); } else if (type === 1008) out.push('Notes: '); walk(body, next, depth + 1); }
      p = next;
    }
  };
  walk(0, s.length, 0);
  const meta = summaryInfo(ole); if (slides) meta.slides = slides;
  return { text: tidy(out.join('').replace(/[\r\u000b]/g, '\n')), title: meta.title || null, meta };
}

// ------------------------------------------------------------------------------------------------ .rtf
const RTF_SKIP = new Set(['fonttbl', 'colortbl', 'stylesheet', 'pict', 'object', 'themedata', 'colorschememapping', 'latentstyles', 'datastore', 'generator', 'listtable', 'listoverridetable', 'rsidtbl', 'xmlnstbl', 'mmathPr', 'fldinst', 'filetbl', 'revtbl', 'bkmkstart', 'bkmkend', 'nonshppict', 'expandedcolortbl', 'pgdsctbl', 'wgrffmtfilter', 'xe', 'tc', 'private', 'panose', 'falt', 'operator', 'company', 'manager', 'category', 'doccomm', 'hlinkbase', 'keywords', 'subject', 'comment', 'author', 'title', 'creatim', 'revtim', 'printim', 'buptim', 'userprops', 'template', 'passwordhash', 'ud']);
const RTF_INFO = new Set(['title', 'author', 'subject', 'keywords', 'company']);
const RTF_CHAR = { par: '\n', line: '\n', sect: '\n', page: '\n', row: '\n', tab: '\t', cell: '\t', emdash: '\u2014', endash: '\u2013', lquote: '\u2018', rquote: '\u2019', ldblquote: '\u201c', rdblquote: '\u201d', bullet: '\u2022', emspace: ' ', enspace: ' ', qmspace: ' ' };
const CHARSET_CP = { 0: 1252, 2: 1252, 77: 10000, 128: 932, 129: 949, 134: 936, 136: 950, 161: 1253, 162: 1254, 163: 1258, 177: 1255, 178: 1256, 186: 1257, 204: 1251, 222: 874, 238: 1250 };

/** @param {Uint8Array} u8 */
export function extractRtf(u8) {
  // RTF is 7-bit ASCII with escapes; read it byte-wise as latin1 so \'hh bytes can be re-decoded in the right code page
  let src = '';
  for (let i = 0; i < u8.length; i += 32768) src += String.fromCharCode.apply(null, u8.subarray(i, i + 32768));
  if (!src.startsWith('{\\rtf')) throw new Error('not RTF');
  const out = [], meta = {}, fonts = new Map();
  let defaultCp = 1252;
  const stack = [];
  let st = { skip: false, uc: 1, cp: 0, dest: '', font: null };                // cp 0 = document default
  let pendingBytes = [], pendingCp = 0, ucSkip = 0, infoKey = null, infoBuf = '';
  const emit = (s) => { if (st.skip) { if (infoKey && st.dest === infoKey) infoBuf += s; return; } out.push(s); };
  const flush = () => { if (pendingBytes.length) { const s = decoder(pendingCp || defaultCp).decode(Uint8Array.from(pendingBytes)); pendingBytes = []; emit(s); } };
  const n = src.length;
  for (let i = 0; i < n;) {
    const c = src[i];
    if (c === '{') { flush(); stack.push(st); st = { ...st }; i++; continue; }
    if (c === '}') {
      flush();
      if (infoKey && st.dest === infoKey && stack.length && stack[stack.length - 1].dest !== infoKey) { if (infoBuf.trim()) meta[infoKey] = infoBuf.trim(); infoKey = null; infoBuf = ''; }
      if (st.dest === 'fonttbl' && st.font !== null && st.fcs !== undefined) fonts.set(st.font, CHARSET_CP[st.fcs] || 0);
      st = stack.pop() || st; i++; continue;
    }
    if (c === '\\') {
      const nx = src[i + 1];
      if (nx === "'") {                                                          // \'hh : one byte in the current code page
        const b = parseInt(src.substr(i + 2, 2), 16); i += 4;
        if (ucSkip > 0) { ucSkip--; continue; }
        if (!isNaN(b)) { const cp = st.cp || defaultCp; if (pendingBytes.length && cp !== pendingCp) flush(); pendingCp = cp; pendingBytes.push(b); }
        continue;
      }
      if (!/[A-Za-z]/.test(nx)) {                                                // control symbol
        flush(); i += 2;
        if (nx === '*') { st.skip = true; st.dest = '*'; } else if (nx === '~') emit('\u00a0'); else if (nx === '_') emit('-'); else if (nx === '{' || nx === '}' || nx === '\\') { if (ucSkip > 0) ucSkip--; else emit(nx); } else if (nx === '\n' || nx === '\r') emit('\n');
        continue;
      }
      let j = i + 1; while (j < n && /[A-Za-z]/.test(src[j])) j++;
      const word = src.slice(i + 1, j);
      let k = j; if (src[k] === '-') k++; while (k < n && src.charCodeAt(k) >= 48 && src.charCodeAt(k) <= 57) k++;
      const param = k > j ? parseInt(src.slice(j, k), 10) : null;
      i = src[k] === ' ' ? k + 1 : k;
      if (word === 'u' && param !== null) { flush(); emit(String.fromCharCode(param < 0 ? param + 65536 : param)); ucSkip = st.uc; continue; }
      flush();
      if (word === 'bin' && param) { i += param; continue; }
      if (word === 'uc' && param !== null) st.uc = param;
      else if (word === 'ansicpg' && param) defaultCp = param;
      else if (word === 'mac') defaultCp = 10000;
      else if (word === 'f' && param !== null) { if (st.dest === 'fonttbl') st.font = param; else st.cp = fonts.get(param) || 0; } else if (word === 'fcharset' && st.dest === 'fonttbl') st.fcs = param;
      else if (RTF_SKIP.has(word)) { if (RTF_INFO.has(word) && st.dest === 'info') { infoKey = word; infoBuf = ''; } st.skip = true; st.dest = word; } else if (word === 'info') { st.skip = true; st.dest = 'info'; } else if (RTF_CHAR[word] !== undefined) emit(RTF_CHAR[word]);
      continue;
    }
    if (c === '\r' || c === '\n') { i++; continue; }
    if (ucSkip > 0) { ucSkip--; i++; continue; }
    // run of plain text
    let j = i + 1; while (j < n) { const ch = src[j]; if (ch === '\\' || ch === '{' || ch === '}' || ch === '\r' || ch === '\n') break; j++; }
    flush(); emit(src.slice(i, j)); i = j;
  }
  flush();
  return { text: tidy(out.join('').replace(/\t+\n/g, '\n')), title: meta.title || null, meta };
}
