// iwork.js (P08; lifted from docs/spikes/web-formats) - Apple Pages / Numbers / Keynote (2013+ "IWA" bundles, which are zip files).
// What a browser can realistically get out of them:
//   1. the PREVIEW the app saved inside the bundle (preview.jpg / preview-web.jpg / preview-micro.jpg, and for
//      iWork '09 files QuickLook/Thumbnail.jpg + QuickLook/Preview.pdf) -> thumbnail, and OCR/pdf.js text as a fallback
//   2. the TEXT, by decoding Index/*.iwa: Snappy-compressed (Apple framing, no CRC) streams of protobuf "archives".
//      We do not ship Apple's schemas; we only need two message types:
//        2001 TSWP.StorageArchive  -> field 3 = repeated string (body text, text boxes, slide text, table cell rich text)
//        6005 TST.TableDataList    -> field 3 = entries, entry field 3 = string (the string cells of a table)
//      Numbers values other than strings (numbers/dates) live in packed cell storage: use SheetJS (optional/xlsx.js) for those.
// This is undocumented-format territory: it works on the files tested (see FINDINGS.md) and fails soft (text = '').
import { openZip } from './zip.js';

/** raw Snappy block -> bytes */
function snappy(src, pos, end, out) {
  let len = 0, shift = 0, b;
  do { b = src[pos++]; len |= (b & 0x7f) << shift; shift += 7; } while (b & 0x80);
  const start = out.length; out.length += 0;
  const dst = new Uint8Array(len); let d = 0;
  while (pos < end && d < len) {
    const tag = src[pos++], t = tag & 3;
    if (t === 0) {
      let n = tag >> 2;
      if (n >= 60) { const k = n - 59; n = 0; for (let i = 0; i < k; i++) n |= src[pos++] << (8 * i); }
      n += 1; dst.set(src.subarray(pos, pos + n), d); pos += n; d += n;
    } else {
      let n, off;
      if (t === 1) { n = ((tag >> 2) & 7) + 4; off = ((tag >> 5) << 8) | src[pos++]; } else if (t === 2) { n = (tag >> 2) + 1; off = src[pos] | (src[pos + 1] << 8); pos += 2; } else { n = (tag >> 2) + 1; off = (src[pos] | (src[pos + 1] << 8) | (src[pos + 2] << 16) | (src[pos + 3] << 24)) >>> 0; pos += 4; }
      if (off === 0 || off > d) throw new Error('bad snappy copy');
      for (let i = 0; i < n; i++, d++) dst[d] = dst[d - off];
    }
  }
  return dst;
}
/** an .iwa file: chunks of [0x00][3-byte LE length][snappy block] */
function unIwa(u8) {
  const parts = []; let total = 0;
  for (let p = 0; p + 4 <= u8.length;) {
    if (u8[p] !== 0) throw new Error('not an IWA stream');
    const len = u8[p + 1] | (u8[p + 2] << 8) | (u8[p + 3] << 16);
    const part = snappy(u8, p + 4, p + 4 + len, []); parts.push(part); total += part.length; p += 4 + len;
  }
  const out = new Uint8Array(total); let o = 0; for (const x of parts) { out.set(x, o); o += x.length; }
  return out;
}
// --- minimal protobuf reading ---
function varint(b, p) { let v = 0, m = 1, c; do { c = b[p.i++]; v += (c & 0x7f) * m; m *= 128; } while (c & 0x80); return v; }
/** iterate fields of a message: cb(fieldNo, wireType, valueOrSubarray) */
function fields(b, start, end, cb) {
  const p = { i: start };
  while (p.i < end) {
    const key = varint(b, p), f = Math.floor(key / 8), w = key & 7;
    if (w === 0) cb(f, 0, varint(b, p)); else if (w === 2) { const n = varint(b, p); cb(f, 2, b.subarray(p.i, p.i + n)); p.i += n; } else if (w === 1) p.i += 8; else if (w === 5) p.i += 4; else throw new Error('bad wire type');
  }
}
const utf8 = new TextDecoder();

/** text strings from one decoded IWA stream */
function iwaStrings(b, out) {
  const p = { i: 0 };
  while (p.i < b.length) {
    const infoLen = varint(b, p), infoEnd = p.i + infoLen;
    const msgs = [];
    fields(b, p.i, infoEnd, (f, w, v) => { if (f === 2 && w === 2) { const mi = { type: 0, length: 0 }; fields(v, 0, v.length, (f2, w2, v2) => { if (f2 === 1) mi.type = v2; else if (f2 === 3) mi.length = v2; }); msgs.push(mi); } });
    p.i = infoEnd;
    for (const mi of msgs) {
      const s = p.i, e = s + mi.length;
      if (mi.type === 2001) fields(b, s, e, (f, w, v) => { if (f === 3 && w === 2) out.push(utf8.decode(v)); });
      else if (mi.type === 6005) fields(b, s, e, (f, w, v) => { if (f === 3 && w === 2) fields(v, 0, v.length, (f2, w2, v2) => { if (f2 === 3 && w2 === 2) out.push(utf8.decode(v2)); }); });
      p.i = e;
    }
  }
}

const PREVIEWS = ['preview.jpg', 'preview-web.jpg', 'QuickLook/Thumbnail.jpg', 'QuickLook/Thumbnail.png', 'preview-micro.jpg'];

export async function extractIwork(blob) {
  const zip = await openZip(blob);
  const names = zip.entries.map((e) => e.name);
  const meta = { preview: PREVIEWS.find((n) => zip.has(n)) || null, previewPdf: zip.has('QuickLook/Preview.pdf') };
  const strings = [];
  let failed = 0;
  // Document.iwa first (main text), then the rest (slides, tables, ...) in name order
  const iwas = names.filter((n) => n.startsWith('Index/') && n.endsWith('.iwa') && !/Stylesheet|Metadata|ViewState|AnnotationAuthor|CalculationEngine/.test(n));
  iwas.sort((a, b) => (a === 'Index/Document.iwa' ? -1 : b === 'Index/Document.iwa' ? 1 : a < b ? -1 : 1));
  for (const n of iwas) { try { iwaStrings(unIwa(await zip.bytes(n, 64 << 20)), strings); } catch { failed++; } }
  if (zip.has('index.xml') || zip.has('index.apxl')) meta.format = "iWork '09 (XML)";                    // old format: text is plain XML, previews always present
  meta.iwaFiles = iwas.length; if (failed) meta.iwaFailed = failed;
  // U+FFFC object placeholders, U+0004/U+0005 section marks etc. are layout noise
  const text = strings.map((s) => s.replace(/[\ufffc\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ').trim()).filter((s) => s.length > 0).join('\n');
  return { text, title: null, meta, needsOcr: text.length === 0 && !!meta.preview };
}

/** the embedded preview image (JPEG bytes) for thumbnails, or null */
export async function iworkPreview(blob) {
  const zip = await openZip(blob);
  for (const n of PREVIEWS) if (zip.has(n)) return new Blob([await zip.bytes(n, 16 << 20)], { type: n.endsWith('.png') ? 'image/png' : 'image/jpeg' });
  return null;
}
