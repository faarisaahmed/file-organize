// meta.js (P08) - the browser `meta` stage's work inside the extract worker (docs/SPEC.md §7.1): deep detection plus
// metadata per kind, mirroring the Mac's sift.formats.media_meta (P03) so both engines fill the same columns:
//   image   width, height (as displayed), taken_at (EXIF DateTimeOriginal, local wall-clock time unless an offset tag
//           exists), gps (flag only: coordinates are never stored), camera, embedded_title (ImageDescription/XPTitle)
//   svg     width/height from the root element, <title>/<desc>
//   midi    duration, embedded_title; meta text (track names, lyrics, instruments, tempo, key ...: core/midi.js)
//   audio   duration, audio_tags (artist/album present), embedded_title; meta text (artist, album, genre, ...)
//   video   duration, width, height, audio_track, taken_at (container creation time); the first text subtitle track
//           (mp4 tx3g/mov_text via mp4box, Matroska S_TEXT via an EBML walker) -> cues -> transcript + subtitles=1;
//           an audio-only webm/mp4/mkv becomes kind 'audio' (content beats the extension)
//   font    embedded_title = full name (sfnt `name` table) + family/designer/manufacturer meta text
//
//   const m = createMeta(shared, formats)   formats = createFormats(shared) (registry.js) for detection
//   await m.meta(file, info) -> {kind, mime, lang, ext, fields:{files whitelist, snake_case}, metaText, cues, error}
// Never throws: damaged media keep their detection result (stays findable by name/date/tags), error = code.
import * as midi from '../../core/midi.js';
import { imageHeader } from './image.js';
import { metaTextOf, normCues, cleanTitle } from './registry.js';

const V = new URL('../../../vendor/', import.meta.url).href;
let exifrP = null;
const exifr = () => (exifrP ??= import(V + 'exifr.js').then((m) => m.default || m));

const META_KEYS = ['title', 'artist', 'album', 'albumartist', 'composer', 'genre', 'comment', 'description', 'camera',
  'lens', 'software', 'copyright', 'author', 'keywords', 'family', 'style', 'full_name', 'designer', 'manufacturer'];
const cleanStr = (v) => (v == null ? '' : String(v).replace(/[\x00\x02\x03]/g, ' ').replace(/\s+/g, ' ').trim());
const title = (v) => cleanTitle(v) || null;

/** files.camera: 'Apple' + 'iPhone 13' -> 'Apple iPhone 13'; 'Canon' + 'Canon EOS R5' -> 'Canon EOS R5' (Mac camera_name) */
export function cameraName(make, model) {
  make = cleanStr(make); model = cleanStr(model);
  if (make && model) {
    const first = make.split(' ')[0].toLowerCase();
    return (model.toLowerCase().startsWith(first) ? model : `${make} ${model}`).slice(0, 120);
  }
  const one = model || make;
  return one ? one.slice(0, 120) : null;
}

/** '2024:03:03 10:11:12' (+ optional '+01:00') -> unix seconds; without an offset the wall-clock time is local time */
export function exifTime(s, offset) {
  const m = /^\s*(\d{4})[:-](\d{2})[:-](\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(String(s || ''));
  if (!m) return null;
  const [y, mo, d, h, mi, se] = m.slice(1).map((x) => Number(x || 0));
  if (y < 1900 || !(mo >= 1 && mo <= 12 && d >= 1 && d <= 31 && h < 24 && mi < 60 && se < 61)) return null;
  const om = /^([+-])(\d{2}):?(\d{2})$/.exec(String(offset || '').trim());
  if (om) {
    const delta = (om[1] === '+' ? 1 : -1) * (Number(om[2]) * 3600 + Number(om[3]) * 60);
    return Date.UTC(y, mo - 1, d, h, mi, Math.min(se, 59)) / 1000 - delta;
  }
  const t = new Date(y, mo - 1, d, h, mi, Math.min(se, 59)).getTime();
  return Number.isFinite(t) ? t / 1000 : null;
}

async function exifOf(blob) {
  try {
    const E = await exifr();
    const x = await E.parse(blob, {
      tiff: true, exif: true, gps: true, ifd0: true, ifd1: false, xmp: false, icc: false, iptc: false, jfif: false,
      reviveValues: false, translateValues: false, mergeOutput: true,
      pick: ['DateTimeOriginal', 'CreateDate', 'DateTimeDigitized', 'OffsetTimeOriginal', 'OffsetTime', 'Make', 'Model',
        'LensModel', 'Software', 'Orientation', 'ImageDescription', 'XPTitle', 'XPSubject', 'XPKeywords', 'Artist',
        'Copyright', 'GPSLatitude', 'GPSLongitude', 'latitude', 'longitude'],
    });
    return x || null;
  } catch { return null; }
}

const xpString = (v) => {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (Array.isArray(v) || v instanceof Uint8Array) {
    const u8 = v instanceof Uint8Array ? v : Uint8Array.from(v);
    return new TextDecoder('utf-16le').decode(u8).replace(/\0+$/, '');
  }
  return String(v);
};

async function imageMeta(blob) {
  const out = {};
  const h = await imageHeader(blob);
  if (h && h.width) { out.width = h.width; out.height = h.height; }
  const x = await exifOf(blob);
  if (x) {
    const date = x.DateTimeOriginal || x.CreateDate || x.DateTimeDigitized;
    const t = exifTime(date, x.OffsetTimeOriginal || x.OffsetTime);
    if (t) out.taken_at = t;
    const lat = x.latitude ?? x.GPSLatitude, lon = x.longitude ?? x.GPSLongitude;
    out.gps = lat != null && lon != null && !(Array.isArray(lat) && lat.every((v) => !v)) ? 1 : 0;
    const cam = cameraName(x.Make, x.Model);
    if (cam) out.camera = cam;
    out.meta = {
      camera: cam, lens: cleanStr(x.LensModel), software: cleanStr(x.Software), copyright: cleanStr(x.Copyright),
      artist: cleanStr(x.Artist), description: cleanStr(x.ImageDescription) || cleanStr(xpString(x.XPSubject)),
      title: cleanStr(xpString(x.XPTitle)), keywords: cleanStr(xpString(x.XPKeywords)),
    };
    out.title = out.meta.title || out.meta.description || null;
  }
  return out;
}

async function svgMeta(blob) {
  let raw = new Uint8Array(await blob.slice(0, 1 << 20).arrayBuffer());
  if (raw[0] === 0x1f && raw[1] === 0x8b && typeof DecompressionStream === 'function') {      // .svgz
    try {
      const r = new Blob([raw]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
      const parts = []; let n = 0;
      while (n < (1 << 20)) { const { done, value } = await r.read(); if (done) break; parts.push(value); n += value.length; }
      r.cancel().catch(() => {});
      raw = new Uint8Array(await new Blob(parts).arrayBuffer());
    } catch { return {}; }
  }
  const s = new TextDecoder().decode(raw);
  const out = { meta: {} };
  const unesc = (v) => v.replace(/<[^>]+>/g, ' ').replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-f]+);/gi, (m, e) => {
    const k = e.toLowerCase();
    if (k === 'lt') return '<'; if (k === 'gt') return '>'; if (k === 'amp') return '&'; if (k === 'quot') return '"'; if (k === 'apos') return "'";
    const cp = k[1] === 'x' ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
    try { return String.fromCodePoint(cp); } catch { return ' '; }
  });
  for (const [key, tag] of [['title', 'title'], ['description', 'desc']]) {
    const m = new RegExp(`<(?:\\w+:)?${tag}\\b[^>]*>([\\s\\S]*?)</(?:\\w+:)?${tag}\\s*>`, 'i').exec(s);
    if (m) { const v = cleanStr(unesc(m[1])); if (v) out.meta[key] = v.slice(0, 500); }
  }
  const root = /<svg\b[^>]*>/i.exec(s);
  if (root) {
    for (const k of ['width', 'height']) {
      const m = new RegExp(`\\b${k}\\s*=\\s*["']\\s*([\\d.]+)\\s*(px)?\\s*["']`).exec(root[0]);
      if (m) { const v = Math.floor(Number(m[1])); if (v > 0) out[k] = v; }
    }
  }
  out.title = out.meta.title || null;
  return out;
}

/** sfnt `name` table (English names): ttf/otf/ttc (Mac font_meta) */
export function fontNames(u8) {
  const d = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const s4 = (o) => String.fromCharCode(u8[o], u8[o + 1], u8[o + 2], u8[o + 3]);
  let offsets = [0];
  if (s4(0) === 'ttcf') { const n = Math.min(d.getUint32(8), 16); offsets = []; for (let i = 0; i < n; i++) offsets.push(d.getUint32(12 + 4 * i)); }
  const names = new Map();
  const be16dec = new TextDecoder('utf-16be'), mac = new TextDecoder('macintosh');
  for (const base of offsets) {
    if (base + 12 > u8.length) continue;
    const num = d.getUint16(base + 4);
    for (let i = 0; i < Math.min(num, 64); i++) {
      const rec = base + 12 + 16 * i;
      if (rec + 16 > u8.length || s4(rec) !== 'name') continue;
      const off = d.getUint32(rec + 8);
      if (off + 6 > u8.length) continue;
      const count = d.getUint16(off + 2), strOff = d.getUint16(off + 4);
      for (let j = 0; j < Math.min(count, 2000); j++) {
        const r = off + 6 + 12 * j;
        if (r + 12 > u8.length) break;
        const pid = d.getUint16(r), lid = d.getUint16(r + 4), nid = d.getUint16(r + 6), ln = d.getUint16(r + 8), o = d.getUint16(r + 10);
        if (![0, 1, 2, 4, 8, 9].includes(nid) || !((pid === 3 && lid === 0x409) || pid === 0 || (pid === 1 && lid === 0))) continue;
        const a = off + strOff + o;
        if (a + ln > u8.length) continue;
        const str = (pid === 0 || pid === 3 ? be16dec : mac).decode(u8.subarray(a, a + ln)).trim();
        if (!str) continue;
        if (!names.has(nid)) names.set(nid, []);
        if (!names.get(nid).includes(str)) names.get(nid).push(str);
      }
    }
  }
  const key = { 0: 'copyright', 1: 'family', 2: 'style', 4: 'full_name', 8: 'manufacturer', 9: 'designer' };
  const out = {};
  for (const [k, v] of names) out[key[k]] = v.length === 1 ? v[0] : v;
  const t = (names.get(4) || names.get(1) || [null])[0];
  if (t) out.title = t;
  return out;
}

async function fontMeta(blob) {
  const u8 = new Uint8Array(await blob.slice(0, 40 << 20).arrayBuffer());
  const sig = String.fromCharCode(...u8.subarray(0, 4));
  if (!(sig === 'ttcf' || sig === 'OTTO' || sig === 'true' || (u8[0] === 0 && u8[1] === 1 && u8[2] === 0 && u8[3] === 0))) return {};
  const meta = fontNames(u8);
  return { meta, title: meta.title || null };
}

async function audioMetaOf(blob, mime) {
  const { audioMeta } = await import('./formats/media.js');
  return audioMeta(blob, mime);
}

const MP4ISH = new Set(['video/mp4', 'video/quicktime', 'video/3gpp', 'audio/mp4', 'video/x-m4v']);

async function videoMeta(blob, det) {
  const media = await import('./formats/media.js');
  const out = { meta: {} };
  let cues = [];
  if (MP4ISH.has(det.mime) || ['mp4', 'm4v', 'mov', '3gp', 'm4a'].includes(det.ext)) {
    const r = await media.mp4Meta(blob);
    const m = r.meta || {};
    if (m.duration > 0) out.duration = m.duration;
    if (m.width) { out.width = m.width; out.height = m.height; }
    const tracks = m.tracks || [];
    out.hasVideo = tracks.some((t) => t.type === 'video');
    out.hasAudio = tracks.some((t) => t.type === 'audio');
    cues = r.cues || [];
    if (r.created instanceof Date) { const t = r.created.getTime() / 1000; if (t > 631152000) out.taken_at = t; }
    out.title = r.title || null;
  } else {
    const r = await media.audioMeta(blob, det.mime);
    const m = r.meta || {};
    if (m.duration > 0) out.duration = m.duration;
    const tracks = m.tracks || [];
    const vt = tracks.find((t) => t.type === 1 || t.type === 'video');
    out.hasVideo = tracks.length ? Boolean(vt) : true;
    out.hasAudio = tracks.length ? tracks.some((t) => t.type === 2 || t.type === 'audio') : true;
    if (vt && vt.width) { out.width = vt.width; out.height = vt.height; }
    for (const k of ['title', 'artist', 'album', 'comment', 'genre']) if (m[k]) out.meta[k] = m[k];
    out.title = r.title || null;
    if (/matroska|webm/i.test(`${m.container || ''} ${det.mime || ''}`)) {          // S_TEXT tracks (EBML walker)
      try { cues = (await media.mkvSubtitles(blob)).cues || []; } catch { cues = []; }
    }
  }
  out.cues = cues;
  return out;
}

const INT = new Set(['width', 'height', 'gps', 'audio_tags', 'audio_track', 'subtitles', 'pages']);
const POS = new Set(['duration', 'taken_at']);
function put(fields, kv) {
  for (const [k, v0] of Object.entries(kv)) {
    if (v0 == null || v0 === '') continue;
    let v = v0;
    if (INT.has(k)) { v = Math.trunc(Number(v)); if (!Number.isFinite(v)) continue; }
    else if (POS.has(k)) { v = Number(v); if (!Number.isFinite(v) || v <= 0) continue; v = Math.round(v * 1000) / 1000; }
    fields[k] = v;
  }
}

/**
 * @param {{filetypes, languages, constants}} shared
 * @param {{detect:Function}} formats  registry from createFormats(shared)
 */
export function createMeta(shared, formats) {
  /** @returns {Promise<{kind, mime, lang, ext, fields, metaText, embeddedTitle, cues, error, method}>} */
  async function meta(file, info = {}) {
    const name = (info && info.name) || file.name || '';
    let det;
    try { det = await formats.detect(file, name); } catch (e) {
      return { kind: info.kind || 'other', mime: info.mime || null, lang: null, ext: info.ext || '', fields: {}, metaText: '', cues: [], error: 'E_IO', method: 'detect' };
    }
    const res = { kind: det.kind, mime: det.mime, lang: det.lang, ext: det.ext, fields: {}, metaText: '', cues: [], error: null, method: det.kind };
    const fields = res.fields;
    let m = {};
    try {
      const svg = det.mime === 'image/svg+xml' || det.ext === 'svg' || det.ext === 'svgz';
      if (det.kind === 'image' && svg) {
        const r = await svgMeta(file);
        put(fields, { width: r.width, height: r.height, embedded_title: title(r.title) });
        m = r.meta || {};
      } else if (det.kind === 'image') {
        const r = await imageMeta(file);
        put(fields, { width: r.width, height: r.height, taken_at: r.taken_at, gps: r.gps, camera: r.camera, embedded_title: title(r.title) });
        m = r.meta || {};
      } else if (det.mime === midi.MIME) {
        const info = midi.parse(new Uint8Array(await file.slice(0, midi.MAX_BYTES + 1).arrayBuffer()));
        if (info) {
          put(fields, { duration: info.durationMs ? info.durationMs / 1000 : null, audio_tags: 0, embedded_title: info.title });
          res.metaText = midi.metaText(info);
        }
        return res;
      } else if (det.kind === 'audio') {
        const r = await audioMetaOf(file, det.mime);
        const am = r.meta || {};
        const tracks = am.tracks || [];
        const hasVideoTrack = tracks.some((t) => (t.type === 1 || t.type === 'video') && t.codec && !/^(?:mjpeg|png|V_MJPEG)/i.test(t.codec));
        if (hasVideoTrack && /matroska|webm|mp4/i.test(am.container || '')) {
          // a video file named like audio: let the video branch below handle it
          det.kind = 'video'; res.kind = 'video';
        } else {
          put(fields, { duration: am.duration, audio_tags: am.artist || am.album || am.albumartist ? 1 : 0, embedded_title: title(r.title) });
          m = am;
        }
      }
      if (det.kind === 'video') {
        const r = await videoMeta(file, det);
        put(fields, { duration: r.duration, width: r.width, height: r.height, taken_at: r.taken_at, embedded_title: title(r.title) });
        if (!r.hasVideo && r.hasAudio) {
          // an audio-only WebM/MP4/Matroska ("voice note.webm") is audio: content beats the extension (as the Mac)
          res.kind = 'audio';
          if (res.mime && res.mime.startsWith('video/')) res.mime = 'audio/' + res.mime.split('/')[1];
          delete fields.width; delete fields.height;
        } else {
          fields.audio_track = r.hasAudio ? 1 : 0;
        }
        const cues = normCues(r.cues || []);
        if (cues.length) { res.cues = cues; fields.subtitles = 1; } else if (res.kind === 'video') fields.subtitles = 0;
        m = r.meta || {};
      } else if (det.kind === 'font') {
        const r = await fontMeta(file);
        put(fields, { embedded_title: title(r.title) });
        m = r.meta || {};
      }
    } catch (e) {
      // damaged media: the file keeps its detection result and stays findable by name/date/tags
      m = {};
      res.error = null;
      res.damaged = String((e && e.message) || e).slice(0, 160);
    }
    res.metaText = metaTextOf(m, META_KEYS);
    return res;
  }
  return { meta };
}
