// image.js (P08) - image dimensions from the header bytes (no decode), EXIF orientation, and decoding with the
// browser's own decoder plus lazy same-origin fallbacks, all inside the extract worker (docs/SPEC.md §6.7, §7.5).
// Lifted from docs/spikes/web-formats/site/js/formats/media.js (header sizes) and docs/spikes/web-ocr/site/lib/
// decode-worker.js (native decode -> libheif-js for HEIC/HEIF, utif for TIFF; measured in Chromium/WebKit/Firefox).
//
//   await imageHeader(blob)   -> {format, width, height, orientation} | null    width/height as DISPLAYED (EXIF / irot
//                                applied). Fixed-offset headers come from the first 256 KiB; headers that can sit later
//                                are found by walking the file's own structure with small blob.slice() reads, never
//                                past HEADER_SCAN_MAX (16 MiB): JPEG markers by segment length up to SOFn (large
//                                APP/XMP/ICC segments first), the TIFF IFD at its offset, the HEIF/AVIF `meta` box
//                                after a leading `mdat`, the PNG inside an ICO entry
//   await decodeToBitmap(blob, {maxSide, maxPixels, format}) -> ImageBitmap | null  EXIF-rotated, scaled so the longer side
//                                is <= maxSide; null when the image is larger than maxPixels (never decoded), when its
//                                header cannot be read (never decoded: the size is unknown), or when no decoder in this
//                                browser can read it (SVG: workers cannot rasterise it)
//   await encodeCanvas(canvas, quality) -> {mime, bytes}    WebP, or JPEG where OffscreenCanvas cannot encode WebP (WebKit)
//
// The 100 MP rule (limits.webImageMaxPixels): a dedicated worker shares the tab's renderer process, so an
// out-of-memory decode would kill the UI too. Images over the limit are never decoded (names, EXIF and tags only), and
// neither are images whose dimensions cannot be read from the header: the guard must know the size BEFORE a decoder
// sees the bytes (createImageBitmap allocates the full bitmap before anything can check it).
const V = new URL('../../../vendor/', import.meta.url).href;
let heifP = null, utifP = null;
const heif = () => (heifP ??= import(V + 'libheif/libheif-bundle.mjs').then(async (m) => { const lib = m.default(); return lib && lib.then ? await lib : lib; }));
const utif = () => (utifP ??= import(V + 'utif.js').then((m) => m.default));

const be16 = (b, o) => (b[o] << 8) | b[o + 1];
const be32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const le16 = (b, o) => b[o] | (b[o + 1] << 8);
const le32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
const asc = (b, o, n) => String.fromCharCode(...b.subarray(o, Math.min(b.length, o + n)));

/** headers that can sit late in a file are looked for no further than this (and never past the file's end) */
export const HEADER_SCAN_MAX = 16 << 20;
const WINDOW = 64 << 10;

/** a byte window over a Blob, refilled by bounded blob.slice() reads: at(off, n) -> Uint8Array(n) | null (past EOF) */
function windowed(blob, head) {
  let buf = head;
  let base = 0;
  return {
    reads: 0,
    async at(off, n) {
      if (!(off >= 0) || !(n > 0) || off + n > blob.size) return null;
      if (off >= base && off + n <= base + buf.length) return buf.subarray(off - base, off - base + n);
      buf = new Uint8Array(await blob.slice(off, Math.min(blob.size, off + Math.max(n, WINDOW))).arrayBuffer());
      base = off;
      this.reads++;
      return buf.length >= n ? buf.subarray(0, n) : null;
    },
  };
}

/** format from magic bytes (never the extension) */
export function sniffImage(b) {
  if (b.length < 4) return 'unknown';
  if (b[0] === 0xff && b[1] === 0xd8) return 'jpeg';
  if (b[0] === 0x89 && asc(b, 1, 3) === 'PNG') return 'png';
  if (asc(b, 0, 3) === 'GIF') return 'gif';
  if (asc(b, 0, 4) === 'RIFF' && asc(b, 8, 4) === 'WEBP') return 'webp';
  if (asc(b, 0, 2) === 'BM') return 'bmp';
  if (b.length >= 12 && asc(b, 4, 4) === 'ftyp') {
    const brands = [asc(b, 8, 4)];
    const len = Math.min(be32(b, 0), 64);
    for (let o = 16; o + 4 <= len; o += 4) brands.push(asc(b, o, 4));
    if (brands.some((x) => /^avi[fs]$/.test(x))) return 'avif';
    if (brands.some((x) => /^(heic|heix|hevc|hevx|heim|heis|mif1|msf1)$/.test(x))) return 'heic';
    return 'unknown';
  }
  if ((b[0] === 0x49 && b[1] === 0x49 && b[2] === 0x2a && b[3] === 0) || (b[0] === 0x4d && b[1] === 0x4d && b[2] === 0 && b[3] === 0x2a)) return 'tiff';
  if (b[0] === 0 && b[1] === 0 && b[2] === 1 && b[3] === 0) return 'ico';
  const s = asc(b, 0, 256);
  if (/<svg[\s>]/i.test(s) || /^\s*<\?xml[^>]*>\s*(<!--[\s\S]*?-->\s*)*(<!DOCTYPE svg|<svg)/i.test(s)) return 'svg';
  return 'unknown';
}

/** EXIF orientation (1-8) from a TIFF block (the APP1 payload after 'Exif\0\0', or a whole TIFF file) */
function tiffOrientation(t) {
  try {
    const le = t[0] === 0x49;
    const r16 = (o) => (le ? le16(t, o) : be16(t, o)), r32 = (o) => (le ? le32(t, o) : be32(t, o));
    const off = r32(4);
    if (off + 2 > t.length) return 1;
    const n = r16(off);
    for (let i = 0; i < n; i++) {
      const e = off + 2 + i * 12;
      if (e + 12 > t.length) break;
      if (r16(e) === 0x0112) { const v = r16(e + 8); return v >= 1 && v <= 8 ? v : 1; }
    }
  } catch { /* corrupt: no rotation */ }
  return 1;
}

/** TIFF IFD0 width/height/orientation; reads the IFD wherever it is */
async function tiffHeader(blob, head) {
  const le = head[0] === 0x49;
  const r16 = (b, o) => (le ? le16(b, o) : be16(b, o)), r32 = (b, o) => (le ? le32(b, o) : be32(b, o));
  const off = r32(head, 4);
  if (!(off >= 8) || off + 2 > blob.size) return null;
  let ifd = off + 2 <= head.length ? head.subarray(off) : null;
  if (!ifd || ifd.length < 2 || 2 + r16(ifd, 0) * 12 > ifd.length) {
    ifd = new Uint8Array(await blob.slice(off, off + 2 + 12 * 512).arrayBuffer());     // the IFD wherever it points
    if (ifd.length < 2) return null;
  }
  const n = r16(ifd, 0);
  let width = 0, height = 0, orientation = 1;
  for (let i = 0; i < n; i++) {
    const e = 2 + i * 12;
    if (e + 12 > ifd.length) break;
    const tag = r16(ifd, e), type = r16(ifd, e + 2);
    const val = type === 3 ? r16(ifd, e + 8) : r32(ifd, e + 8);
    if (tag === 256) width = val; else if (tag === 257) height = val; else if (tag === 274) orientation = val >= 1 && val <= 8 ? val : 1;
  }
  return width && height ? { width, height, orientation } : null;
}

/** ISO-BMFF (HEIC/AVIF): the largest `ispe` in meta/iprp/ipco and the first `irot` */
function heifHeader(b) {
  let best = null, rot = 0;
  const walk = (start, end, depth) => {
    for (let p = start; p + 8 <= end && depth < 8;) {
      let size = be32(b, p);
      const type = asc(b, p + 4, 4);
      let hdr = 8;
      if (size === 1) { if (p + 16 > end) return; size = be32(b, p + 8) * 4294967296 + be32(b, p + 12); hdr = 16; }
      else if (size === 0) size = end - p;
      if (size < hdr || p + size > end + 0x100000) return;
      const boxEnd = Math.min(end, p + size);
      if (type === 'meta') walk(p + hdr + 4, boxEnd, depth + 1);
      else if (type === 'iprp' || type === 'ipco') walk(p + hdr, boxEnd, depth + 1);
      else if (type === 'ispe' && p + hdr + 12 <= boxEnd) {
        const w = be32(b, p + hdr + 4), h = be32(b, p + hdr + 8);
        if (!best || w * h > best.width * best.height) best = { width: w, height: h };
      } else if (type === 'irot' && p + hdr < boxEnd && !rot) rot = b[p + hdr] & 3;
      p += size;
    }
  };
  walk(0, b.length, 0);
  if (!best) return null;
  return rot === 1 || rot === 3 ? { width: best.height, height: best.width, orientation: 1, rotated: rot } : { ...best, orientation: 1 };
}

/** JPEG: walk the markers by segment length (incremental reads) until the first SOFn; EXIF orientation on the way */
async function jpegHeader(blob, head) {
  const w = windowed(blob, head);
  const limit = Math.min(blob.size, HEADER_SCAN_MAX);
  let orientation = 1;
  let p = 2;
  for (let steps = 0; p + 4 <= limit && steps < 1048576; steps++) {
    const m4 = await w.at(p, 4);
    if (!m4) return null;
    if (m4[0] !== 0xff) { p++; continue; }                     // garbage between segments: resynchronise
    const m = m4[1];
    if (m === 0xff) { p++; continue; }                         // fill byte
    if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { p += 2; continue; }
    if (m === 0xd9 || m === 0xda) return null;                 // end of image / scan data before any frame header
    const len = be16(m4, 2);
    if (len < 2) return null;
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      const sof = await w.at(p, 9);
      return sof ? { height: be16(sof, 5), width: be16(sof, 7), orientation } : null;
    }
    if (m === 0xe1) {
      const seg = await w.at(p, 2 + len);
      if (seg && asc(seg, 4, 4) === 'Exif') orientation = tiffOrientation(seg.subarray(10));
    }
    p += 2 + len;
  }
  return null;
}

/** HEIF/AVIF: the `meta` box from the first bytes, else found by walking the top-level boxes (it may follow mdat) */
async function heifTop(blob, head) {
  const r = heifHeader(head);
  if (r || blob.size <= head.length) return r;
  const w = windowed(blob, head);
  let p = 0;
  for (let i = 0; i < 4096 && p + 8 <= blob.size; i++) {
    const h = (await w.at(p, 16)) || (await w.at(p, 8));
    if (!h) return null;
    let size = be32(h, 0);
    const type = asc(h, 4, 4);
    if (size === 1) { if (h.length < 16) return null; size = be32(h, 8) * 4294967296 + be32(h, 12); } else if (size === 0) size = blob.size - p;
    if (size < 8) return null;
    if (type === 'meta') {
      if (size > HEADER_SCAN_MAX) return null;
      const box = await w.at(p, Math.min(size, blob.size - p));
      return box ? heifHeader(box) : null;
    }
    p += size;
  }
  return null;
}

/** ICO: the largest entry; an entry stored as PNG (sizes >= 256 are recorded as 0) is measured by its own IHDR */
async function icoHeader(blob, head) {
  const w = windowed(blob, head);
  const n = Math.min(le16(head, 4), 256);
  let best = null;
  for (let i = 0; i < n; i++) {
    const e = await w.at(6 + i * 16, 16);
    if (!e) break;
    let width = e[0] || 256, height = e[1] || 256;
    const off = le32(e, 12);
    const png = await w.at(off, 24);
    if (png && png[0] === 0x89 && asc(png, 1, 3) === 'PNG') { width = be32(png, 16); height = be32(png, 20); }
    if (!best || width * height > best.width * best.height) best = { width, height, orientation: 1 };
  }
  return best;
}

/**
 * Dimensions from the header only (no decode). Width/height are as displayed (EXIF orientation 5-8 swaps them).
 * @returns {Promise<{format:string, width:number, height:number, orientation:number}|null>}
 */
export async function imageHeader(blob) {
  const b = new Uint8Array(await blob.slice(0, 256 << 10).arrayBuffer());
  const format = sniffImage(b);
  let r = null;
  if (format === 'png' && b.length >= 24) r = { width: be32(b, 16), height: be32(b, 20), orientation: 1 };
  else if (format === 'gif' && b.length >= 10) r = { width: le16(b, 6), height: le16(b, 8), orientation: 1 };
  else if (format === 'bmp' && b.length >= 26) r = { width: le32(b, 18), height: Math.abs(le32(b, 22) | 0), orientation: 1 };
  else if (format === 'ico' && b.length >= 8) r = await icoHeader(blob, b);
  else if (format === 'webp') {
    const f = asc(b, 12, 4);
    if (f === 'VP8X') r = { width: 1 + (b[24] | (b[25] << 8) | (b[26] << 16)), height: 1 + (b[27] | (b[28] << 8) | (b[29] << 16)), orientation: 1 };
    else if (f === 'VP8 ') r = { width: le16(b, 26) & 0x3fff, height: le16(b, 28) & 0x3fff, orientation: 1 };
    else if (f === 'VP8L') { const v = le32(b, 21); r = { width: (v & 0x3fff) + 1, height: ((v >> 14) & 0x3fff) + 1, orientation: 1 }; }
  } else if (format === 'jpeg') r = await jpegHeader(blob, b);
  else if (format === 'tiff') r = await tiffHeader(blob, b);
  else if (format === 'heic' || format === 'avif') r = await heifTop(blob, b);
  if (!r || !(r.width > 0) || !(r.height > 0)) return format === 'unknown' ? null : (format === 'svg' ? { format, width: 0, height: 0, orientation: 1 } : null);
  if (r.orientation >= 5) [r.width, r.height] = [r.height, r.width];
  return { format, width: r.width, height: r.height, orientation: r.orientation || 1 };
}

async function viaHeif(blob) {
  const lib = await heif();
  const images = new lib.HeifDecoder().decode(new Uint8Array(await blob.arrayBuffer()));
  if (!images || !images.length) throw new Error('libheif: no image');
  const img = images[0];
  const width = img.get_width(), height = img.get_height();
  const out = new ImageData(width, height);
  await new Promise((res, rej) => img.display(out, (d) => (d ? res() : rej(new Error('libheif: display failed')))));
  for (const i of images) { try { i.free && i.free(); } catch { /* freed */ } }
  return out;
}

async function viaUtif(blob) {
  const UTIF = await utif();
  const buf = await blob.arrayBuffer();
  const ifds = UTIF.decode(buf);
  const page = ifds[0];
  UTIF.decodeImage(buf, page, ifds);
  const rgba = UTIF.toRGBA8(page);
  return new ImageData(new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.byteLength), page.width, page.height);
}

/** apply EXIF orientation 2-8 to a decoded source while scaling it into a canvas (ImageData from fallbacks is never
 *  auto-rotated by the browser) */
function drawOriented(src, sw, sh, orientation, maxSide) {
  const swap = orientation >= 5;
  const dw0 = swap ? sh : sw, dh0 = swap ? sw : sh;
  const k = Math.min(1, maxSide / Math.max(dw0, dh0));
  const dw = Math.max(1, Math.round(dw0 * k)), dh = Math.max(1, Math.round(dh0 * k));
  const c = new OffscreenCanvas(dw, dh);
  const ctx = c.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  const w = swap ? dh : dw, h = swap ? dw : dh;      // size of the image before rotation
  switch (orientation) {
    case 2: ctx.transform(-1, 0, 0, 1, dw, 0); break;
    case 3: ctx.transform(-1, 0, 0, -1, dw, dh); break;
    case 4: ctx.transform(1, 0, 0, -1, 0, dh); break;
    case 5: ctx.transform(0, 1, 1, 0, 0, 0); break;
    case 6: ctx.transform(0, 1, -1, 0, dw, 0); break;
    case 7: ctx.transform(0, -1, -1, 0, dw, dh); break;
    case 8: ctx.transform(0, -1, 1, 0, 0, dh); break;
    default: break;
  }
  ctx.drawImage(src, 0, 0, w, h);
  return c;
}

/**
 * Decode to an ImageBitmap no larger than maxSide on its longer side, EXIF-rotated.
 * @param {Blob} blob
 * @param {{maxSide?:number, maxPixels?:number, header?:object}} [opt]
 * @returns {Promise<ImageBitmap|null>}
 */
export async function decodeToBitmap(blob, { maxSide = 4096, maxPixels = 100000000, header } = {}) {
  const h = header || await imageHeader(blob);
  // §7.5: the size must be known before any decoder sees the bytes. No readable header (unknown format, or a raster
  // format whose dimensions could not be found within HEADER_SCAN_MAX) -> never decoded.
  if (!h || !(h.width > 0) || !(h.height > 0)) return null;
  if (h.width * h.height > maxPixels) return null;                                      // never decoded (§7.5)
  const format = h.format;
  if (format === 'svg') return null;                                                    // workers cannot rasterise SVG
  // 1. the browser's own decoder (applies EXIF orientation itself: imageOrientation 'from-image' is the default)
  {
    try {
      let bmp;
      if (Math.max(h.width, h.height) > maxSide) {
        const k = maxSide / Math.max(h.width, h.height);
        bmp = await createImageBitmap(blob, { resizeWidth: Math.max(1, Math.round(h.width * k)), resizeHeight: Math.max(1, Math.round(h.height * k)), resizeQuality: 'high' });
      } else {
        bmp = await createImageBitmap(blob);
        if (bmp.width * bmp.height > maxPixels) { bmp.close(); return null; }
        if (Math.max(bmp.width, bmp.height) > maxSide) {
          const c = drawOriented(bmp, bmp.width, bmp.height, 1, maxSide);
          bmp.close();
          bmp = c.transferToImageBitmap();
        }
      }
      return bmp;
    } catch { /* not decodable natively in this browser: try a fallback */ }
  }
  // 2. lazy fallbacks (HEIC everywhere but Safari, TIFF outside Safari)
  let data = null;
  try {
    if (format === 'heic' || format === 'avif') data = await viaHeif(blob);
    else if (format === 'tiff') data = await viaUtif(blob);
  } catch { data = null; }
  if (!data) return null;
  if (data.width * data.height > maxPixels) return null;
  const src = await createImageBitmap(data);
  const orientation = format === 'tiff' ? h.orientation : 1;          // libheif applies irot/imir itself
  const c = drawOriented(src, src.width, src.height, orientation, maxSide);
  src.close();
  return c.transferToImageBitmap();
}

/** encode a canvas: WebP, or JPEG where OffscreenCanvas has no WebP encoder (WebKit returns PNG for webp) */
export async function encodeCanvas(canvas, quality = 0.82) {
  let blob = await canvas.convertToBlob({ type: 'image/webp', quality });
  if (blob.type !== 'image/webp') blob = await canvas.convertToBlob({ type: 'image/jpeg', quality });
  return { mime: blob.type, bytes: new Uint8Array(await blob.arrayBuffer()) };
}

/** ImageBitmap -> canvas (for encoding) */
export function bitmapToCanvas(bmp) {
  const c = new OffscreenCanvas(bmp.width, bmp.height);
  c.getContext('2d').drawImage(bmp, 0, 0);
  return c;
}
