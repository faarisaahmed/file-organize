// handlers.js (P08) - the extract worker's RPC handler table (docs/SPEC.md §6.7, §10.2, §10.3). worker.js serves it on
// `self`; tests can wrap it in their own worker module. Shared JSON (filetypes, languages, constants) is fetched once,
// same-origin, relative to this module (works under the /file-organize/ sub-path; the service worker caches it).
//
// Methods (params are positional, as engine/rpc.js sends them):
//   extract(file, info)               -> ExtractedJS (registry.js)
//   meta(file, info)                  -> {kind, mime, lang, ext, fields, metaText, cues, error} (meta.js)
//   renderThumb(file, info, size)     -> {mime, bytes:Uint8Array} | null   (bytes transferred)
//   renderPage(file, info, page, w)   -> {mime, bytes} | null
//   decodeImage(file, info, maxSide)  -> ImageBitmap | null                (transferred)
//   imageSize(file, info)             -> {width, height} | null
//   limits()                          -> the limits in effect (diagnostics, tests)
//   detect(file, name)                -> detection (formats/detect.js)
//   ping()                            -> {ok:true, languages:n}
//   configure(limits)                 -> {ok:true}  the leader's limits (K.limits), sent by client.js as the first
//                                        message to every worker it spawns; they win over constants.json (which is
//                                        only the fallback for keys the leader did not send)
import { withTransfer } from '../../rpc.js';
import { createFormats } from './registry.js';
import { createMeta } from './meta.js';
import { createRenderer } from './render.js';
import { imageHeader, decodeToBitmap } from './image.js';

const SHARED = new URL('../../../shared/', import.meta.url).href;

async function loadJson(name) {
  const res = await fetch(SHARED + name);
  if (!res.ok) throw new Error(`could not load ${name}: HTTP ${res.status}`);
  return res.json();
}

/** finite positive numbers only (anything else falls back to constants.json) */
function cleanLimits(limits) {
  const out = {};
  if (!limits || typeof limits !== 'object') return out;
  for (const [k, v] of Object.entries(limits)) if (typeof v === 'number' && Number.isFinite(v) && v > 0) out[k] = v;
  return out;
}

/** @param {{filetypes?:object, languages?:object, constants?:object, limits?:object}} [given] preloaded shared JSON
 *  and limits (tests) */
export function createHandlers(given = {}) {
  let state = null;
  let override = cleanLimits(given.limits);
  const ready = () => (state ??= (async () => {
    const [filetypes, languages, fileConstants] = await Promise.all([
      given.filetypes || loadJson('filetypes.json'), given.languages || loadJson('languages.json'),
      given.constants || loadJson('constants.json')]);
    const constants = { ...fileConstants, limits: { ...(fileConstants.limits || {}), ...override } };
    const shared = { filetypes, languages, constants };
    const formats = createFormats(shared);
    const maxPixels = Number((constants.limits || {}).webImageMaxPixels) || 100000000;
    return { shared, formats, meta: createMeta(shared, formats), render: createRenderer(formats, { maxPixels }), maxPixels };
  })());

  const bytesOut = (r) => (r && r.bytes ? withTransfer({ mime: r.mime, bytes: r.bytes }, [r.bytes.buffer]) : null);

  return {
    configure([limits]) {
      override = cleanLimits(limits);
      state = null;                     // rebuilt with these limits on the next call
      return { ok: true };
    },
    async ping() { const s = await ready(); return { ok: true, languages: Object.keys(s.shared.languages.languages || {}).length }; },
    async detect([file, name]) { const s = await ready(); return s.formats.detect(file, name); },
    async extract([file, info]) { const s = await ready(); return s.formats.extract(file, info || {}); },
    async meta([file, info]) { const s = await ready(); return s.meta.meta(file, info || {}); },
    async renderThumb([file, info, size]) { const s = await ready(); return bytesOut(await s.render.thumb(file, info || {}, size)); },
    async renderPage([file, info, page, width]) { const s = await ready(); return bytesOut(await s.render.page(file, info || {}, page, width)); },
    async imageSize([file]) {
      await ready();
      const h = await imageHeader(file);
      return h && h.width > 0 && h.height > 0 ? { width: h.width, height: h.height } : null;
    },
    async limits() { const s = await ready(); return { ...s.shared.constants.limits }; },
    async decodeImage([file, info, maxSide]) {
      const s = await ready();
      const bmp = await decodeToBitmap(file, { maxSide: Number(maxSide) || 4096, maxPixels: s.maxPixels });
      return bmp ? withTransfer(bmp, [bmp]) : null;
    },
  };
}
