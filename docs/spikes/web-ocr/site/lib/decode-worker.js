// Image decode + thumbnail + EXIF worker (module worker).  new Worker(url, { type: 'module' })
//
// Request  { id, op: 'thumb', buf: ArrayBuffer, name, maxSide = 512, forceFallback = false }
// Response { ok: { format, decoder, width, height, thumb: Blob, thumbType, ms: {decode, thumb, exif}, exif } }
//
// Strategy (measured in tools/run-decode.mjs):
//   1. sniff the real format from magic bytes (never trust the extension)
//   2. try the browser's own decoder: createImageBitmap(Blob) - fast, hardware-backed, applies EXIF orientation
//      (JPEG/PNG/GIF/WebP/AVIF/BMP everywhere; HEIC and TIFF only in Safari)
//   3. if that throws, use a WASM/JS fallback that is loaded lazily, only the first time it is needed:
//        HEIC/HEIF/AVIF-in-HEIF -> libheif-js 1.23.7 (libheif-bundle.mjs, wasm embedded, 2.0 MB)
//        TIFF                   -> utif 3.1.0 (+pako 2.2.0 for deflate), bundled to ESM with esbuild (84 KB)
//        camera RAW (DNG/CR2/NEF/ARW/RAF/ORF/RW2) -> libraw-wasm 1.6.0 (1.4 MB wasm). Firefox is much faster when
//                                 crossOriginIsolated (shared WebAssembly.Memory) - see lib/coi.js
//   4. thumbnail: draw into an OffscreenCanvas at <= maxSide and encode WebP (JPEG where WebP encode is missing)
//   5. EXIF (date, camera, GPS, orientation) with exifr 7.1.3 - works on JPEG, HEIC, TIFF, DNG, AVIF, PNG, WebP
//   SVG is the exception: browsers refuse to decode SVG inside workers -> rasterise on the main thread (<img>).
const V = new URL('../vendor/decode/', import.meta.url).href;
let heifP, utifP, exifrP;                           // lazily imported modules (only fetched when needed)
const heif = () => heifP ??= import(V + 'libheif-bundle.mjs').then(async m => { const lib = m.default(); return lib.then ? await lib : lib; });
const utif = () => utifP ??= import(V + 'utif.mjs').then(m => m.default);
const exifr = () => exifrP ??= import(V + 'exifr.full.mjs').then(m => m.default);

export function sniff(u8) {                         // u8: first >= 64 bytes
  const s = (o, n) => String.fromCharCode(...u8.subarray(o, o + n));
  if (u8[0] === 0xFF && u8[1] === 0xD8) return 'jpeg';
  if (s(1, 3) === 'PNG') return 'png';
  if (s(0, 3) === 'GIF') return 'gif';
  if (s(0, 4) === 'RIFF' && s(8, 4) === 'WEBP') return 'webp';
  if (s(0, 2) === 'BM') return 'bmp';
  if (s(4, 4) === 'ftyp') {                         // ISO-BMFF: brand decides
    const brand = s(8, 4);
    if (/^avi[fs]$/.test(brand)) return 'avif';
    if (/^(heic|heix|hevc|hevx|heim|heis|mif1|msf1)$/.test(brand)) return 'heic';
    if (brand === 'crx ') return 'raw';             // Canon CR3
    return 'video';
  }
  if (s(0, 4) === 'FUJI') return 'raw';             // RAF
  if (s(0, 2) === 'II' || s(0, 2) === 'MM') {       // TIFF container: plain TIFF or a TIFF-based RAW
    if (u8[2] === 0x52 && u8[3] === 0x4F) return 'raw';       // ORF ("IIRO")
    if (u8[2] === 0x55) return 'raw';                         // RW2 ("IIU")
    if (s(8, 2) === 'CR') return 'raw';                       // CR2
    return 'tiff';                                  // DNG/NEF/ARW also land here -> refined by tiffIsRaw()
  }
  if (/<svg|<\?xml/i.test(s(0, 64))) return 'svg';
  return 'unknown';
}
// DNG/NEF/ARW are valid TIFFs; tell them apart with tags that only RAW files carry (DNGVersion, CFA pattern, maker IFD).
function tiffIsRaw(buf) {
  const dv = new DataView(buf); const le = dv.getUint8(0) === 0x49;
  const u16 = o => dv.getUint16(o, le), u32 = o => dv.getUint32(o, le);
  let off = u32(4), guard = 0;
  while (off && off < buf.byteLength - 2 && guard++ < 8) {
    const n = u16(off);
    for (let i = 0; i < n; i++) {
      const tag = u16(off + 2 + i * 12);
      if (tag === 50706 /*DNGVersion*/ || tag === 33422 /*CFAPattern*/ || tag === 0x927C /*MakerNote*/) return true;
      if (tag === 262 && u16(off + 2 + i * 12 + 8) === 32803 /*Photometric=CFA*/) return true;
    }
    off = u32(off + 2 + n * 12);
  }
  return false;
}

async function viaHeif(buf) {                       // -> ImageData
  const lib = await heif();
  const images = new lib.HeifDecoder().decode(new Uint8Array(buf));
  if (!images?.length) throw new Error('libheif: no image');
  const img = images[0]; const width = img.get_width(), height = img.get_height();
  const out = new ImageData(width, height);
  await new Promise((res, rej) => img.display(out, d => d ? res() : rej(new Error('libheif: display failed'))));
  for (const i of images) i.free?.();
  return out;
}
async function viaUtif(buf) {
  const UTIF = await utif();
  const ifds = UTIF.decode(buf); const page = ifds[0];
  UTIF.decodeImage(buf, page, ifds);
  const rgba = UTIF.toRGBA8(page);                  // handles 1/8/16-bit, palette, CMYK, LZW/deflate/packbits/JPEG
  return new ImageData(new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.byteLength), page.width, page.height);
}
async function viaLibraw(buf) {
  const { default: LibRaw } = await import(V + 'libraw/index.js');
  const raw = new LibRaw();
  try {
    // halfSize: 2x faster demosaic and we only want a thumbnail anyway; 8-bit sRGB output
    // PITFALL: libraw-wasm TRANSFERS (detaches) the buffer it is given -> hand it a copy, we still need buf for EXIF
    // PITFALL: its Emscripten build uses shared WebAssembly.Memory + pthread workers. Measured on a 2400x1600 DNG:
    // Chromium 0.35 s and WebKit 0.33 s un-isolated; Firefox 8.3 s un-isolated vs 2.9 s crossOriginIsolated (lib/coi.js),
    // and a full-size (no halfSize) decode in un-isolated Firefox did not finish in 15 s -> always use a timeout.
    const timeout = (p, ms = 20000) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`libraw timeout ${ms} ms` + (self.crossOriginIsolated ? '' : ' (not crossOriginIsolated)'))), ms))]);
    await timeout(raw.open(new Uint8Array(buf.slice(0)), { halfSize: true, useCameraWb: true, outputBps: 8 }));
    const meta = await timeout(raw.metadata());              // camera make/model/timestamp/ISO/shutter - exifr misses these on some RAWs
    const im = await timeout(raw.imageData());               // {width, height, data: RGB(3 bytes/px)}
    const { width, height } = im; const src = im.data; const out = new ImageData(width, height);
    for (let i = 0, j = 0; i < width * height; i++, j += 3) { out.data[i * 4] = src[j]; out.data[i * 4 + 1] = src[j + 1]; out.data[i * 4 + 2] = src[j + 2]; out.data[i * 4 + 3] = 255; }
    out.rawMeta = { make: meta?.camera_make || null, model: meta?.camera_model || null, date: meta?.timestamp?.toISOString?.() ?? null };
    return out;
  } finally { raw.dispose(); }
}

async function encodeThumb(source, w, h, maxSide) {   // source: ImageBitmap | ImageData
  const k = Math.min(1, maxSide / Math.max(w, h)); const tw = Math.max(1, Math.round(w * k)), th = Math.max(1, Math.round(h * k));
  const bmp = source instanceof ImageData ? await createImageBitmap(source) : source;
  const c = new OffscreenCanvas(tw, th); const ctx = c.getContext('2d');
  ctx.imageSmoothingQuality = 'high'; ctx.drawImage(bmp, 0, 0, tw, th); bmp.close?.();
  let blob = await c.convertToBlob({ type: 'image/webp', quality: 0.8 });
  if (blob.type !== 'image/webp') blob = await c.convertToBlob({ type: 'image/jpeg', quality: 0.82 });  // Safari: no WebP encoder
  return blob;
}

async function readExif(buf) {
  try {
    const E = await exifr();
    const x = await E.parse(buf, { tiff: true, exif: true, gps: true, ifd1: false, xmp: false, icc: false, iptc: false,
      pick: ['DateTimeOriginal', 'CreateDate', 'ModifyDate', 'Make', 'Model', 'Orientation', 'latitude', 'longitude', 'GPSLatitude', 'GPSLongitude', 'GPSLatitudeRef', 'GPSLongitudeRef'] });
    if (!x) return null;
    const d = x.DateTimeOriginal || x.CreateDate || x.ModifyDate;
    return { date: d instanceof Date ? d.toISOString() : d ?? null, make: x.Make ?? null, model: x.Model ?? null,
             lat: x.latitude ?? null, lon: x.longitude ?? null, orientation: x.Orientation ?? null };
  } catch (e) { return { error: String(e.message || e) }; }
}

async function thumb({ buf, maxSide = 512, forceFallback = false }) {
  const ms = {}; let t = performance.now();
  let format = sniff(new Uint8Array(buf, 0, Math.min(256, buf.byteLength)));
  if (format === 'tiff' && tiffIsRaw(buf)) format = 'raw';
  if (format === 'svg') throw new Error('svg: decode on the main thread (workers cannot rasterise SVG)');
  let decoder, src, w, h, nativeError = null;
  if (!forceFallback && format !== 'raw') {
    try { src = await createImageBitmap(new Blob([buf])); w = src.width; h = src.height; decoder = 'native'; }
    catch (e) { nativeError = String(e.message || e).slice(0, 120); }
  }
  if (!src) {
    const f = { heic: viaHeif, avif: viaHeif, tiff: viaUtif, raw: viaLibraw }[format];
    if (!f) throw new Error(`no decoder for ${format}` + (nativeError ? ` (native: ${nativeError})` : ''));
    src = await f(buf); w = src.width; h = src.height; decoder = { heic: 'libheif', avif: 'libheif', tiff: 'utif', raw: 'libraw' }[format];
  }
  ms.decode = Math.round(performance.now() - t); t = performance.now();
  const blob = await encodeThumb(src, w, h, maxSide);
  ms.thumb = Math.round(performance.now() - t); t = performance.now();
  let exif = await readExif(buf);
  if (src.rawMeta) exif = { ...exif, make: exif?.make ?? src.rawMeta.make, model: exif?.model ?? src.rawMeta.model, date: exif?.date ?? src.rawMeta.date };
  ms.exif = Math.round(performance.now() - t);
  return { format, decoder, nativeError, width: w, height: h, thumb: blob, thumbType: blob.type, thumbBytes: blob.size, ms, exif };
}

self.onmessage = async ({ data }) => {
  try {
    if (data.op === 'thumb') self.postMessage({ id: data.id, ok: await thumb(data) });
    else if (data.op === 'sniff') self.postMessage({ id: data.id, ok: sniff(new Uint8Array(data.buf, 0, Math.min(256, data.buf.byteLength))) });
    else throw new Error('unknown op ' + data.op);
  } catch (e) { self.postMessage({ id: data.id, err: String(e.message || e) }); }
};
