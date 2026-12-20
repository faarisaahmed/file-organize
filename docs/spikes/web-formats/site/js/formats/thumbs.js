// thumbs.js - thumbnails made in the worker with OffscreenCanvas, cached in Cache Storage (same-origin, works offline).
//   image  : createImageBitmap(blob, {resizeWidth}) decodes + downsizes in one step off the main thread
//   pdf    : first page via pdf.js (pdfx.js)
//   audio  : embedded cover art (music-metadata)
//   docx/pptx/xlsx : docProps/thumbnail.jpeg when the author's app saved one;  iWork: preview.jpg;  epub: cover image
//   video  : needs a <video> element or WebCodecs -> done on the main thread (see demo.js videoThumb), then cached the same way
// Output: WebP blob (JPEG where WebP encoding is missing, i.e. Safari).
import { renderPdfPage } from './pdfx.js';
import { audioMeta } from './media.js';
import { iworkPreview } from './iwork.js';
import { openZip } from './zip.js';

const CACHE = 'sift-thumbs-v1';
const keyUrl = (key) => new URL('../../__thumb/' + encodeURIComponent(key), import.meta.url).href;   // never fetched from the network: Cache key only

async function encode(canvas) {
  let b = await canvas.convertToBlob({ type: 'image/webp', quality: 0.8 });
  if (b.type !== 'image/webp') b = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.82 });
  return b;
}
async function fromImage(blob, size) {
  // decode at reduced size: for a 24 MP JPEG this avoids holding a 96 MB bitmap
  const probe = await createImageBitmap(blob);
  const scale = Math.min(1, size / Math.max(probe.width, probe.height));
  const w = Math.max(1, Math.round(probe.width * scale)), h = Math.max(1, Math.round(probe.height * scale));
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext('2d'); ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(probe, 0, 0, w, h); probe.close();
  return canvas;
}

/** @returns {Promise<Blob|null>} null = no thumbnail possible in a worker for this file */
export async function makeThumbnail(blob, det, size = 256) {
  let canvas = null, embedded = null;
  if (det.kind === 'image' && det.mime !== 'image/svg+xml') canvas = await fromImage(blob, size);    // SVG cannot be decoded in a worker: main thread <img>
  else if (det.kind === 'pdf') canvas = await renderPdfPage(blob, 1, { width: size });
  else if (det.kind === 'audio') embedded = (await audioMeta(blob, det.mime)).picture;
  else if (det.container === 'zip') {
    if (['.pages', '.numbers', '.key'].includes(det.magicExt || det.ext)) embedded = await iworkPreview(blob);
    else {
      const zip = await openZip(blob);
      const name = ['docProps/thumbnail.jpeg', 'docProps/thumbnail.png', 'Thumbnails/thumbnail.png'].find((n) => zip.has(n)) || zip.entries.map((e) => e.name).find((n) => /(^|\/)cover\.(jpe?g|png)$/i.test(n));
      if (name) embedded = new Blob([await zip.bytes(name, 16 << 20)]);
    }
  }
  if (embedded) canvas = await fromImage(embedded, size);
  return canvas ? encode(canvas) : null;
}

/** cached variant: key should identify the file version, e.g. `${path}|${size}|${lastModified}` */
export async function cachedThumbnail(key, blob, det, size = 256) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(keyUrl(key));
  if (hit) return { blob: await hit.blob(), cached: true };
  const made = await makeThumbnail(blob, det, size);
  if (made) await cache.put(keyUrl(key), new Response(made, { headers: { 'Content-Type': made.type } }));
  return { blob: made, cached: false };
}
