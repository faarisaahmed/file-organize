// media.js (P08; lifted from docs/spikes/web-formats) - metadata for images, audio and video, all inside the worker.
// Changes from the spike: duration is computed (full scan) for files up to 64 MiB; mp4 cues carry their end time and
// mp4Meta returns the container creation time (Matroska cue ends come from the next cue, registry.normCues).
//   images : width/height straight from the header bytes (PNG, JPEG, GIF, WebP, BMP) + a few EXIF fields from JPEG;
//            other formats fall back to createImageBitmap() when the browser can decode them
//   audio  : music-metadata (vendor/music-metadata.js, 294 KB): ID3v1/2, MP4/iTunes, Vorbis comments (FLAC/OGG/Opus), RIFF, AIFF...
//   video  : mp4box.js (vendor/mp4box.js, 201 KB) for mp4/mov/m4v: duration, tracks, codec, embedded text tracks;
//            music-metadata for Matroska/WebM duration + track list.  (HTMLVideoElement is main-thread only: see demo.js.)
const be16 = (b, o) => (b[o] << 8) | b[o + 1], be32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const le16 = (b, o) => b[o] | (b[o + 1] << 8), le32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
const asc = (b, o, n) => String.fromCharCode(...b.subarray(o, o + n));

/** a handful of EXIF tags from a TIFF block (enough for search: camera, date taken, GPS, orientation) */
function exif(t) {
  const le = t[0] === 0x49, r16 = (o) => (le ? le16(t, o) : be16(t, o)), r32 = (o) => (le ? le32(t, o) : be32(t, o));
  const out = {};
  const str = (o, n) => asc(t, o, n).replace(/\0.*$/, '').trim();
  const rat = (o) => r32(o) / (r32(o + 4) || 1);
  const ifd = (off, gps) => {
    if (off + 2 > t.length) return;
    const n = r16(off);
    for (let i = 0; i < n; i++) {
      const e = off + 2 + i * 12; if (e + 12 > t.length) return;
      const tag = r16(e), type = r16(e + 2), count = r32(e + 4), val = e + 8, ptr = r32(val);
      const sAt = count > 4 ? ptr : val;
      if (!gps) {
        if (tag === 0x010f) out.make = str(sAt, count); else if (tag === 0x0110) out.model = str(sAt, count); else if (tag === 0x0112) out.orientation = r16(val);
        else if (tag === 0x0132 && !out.date) out.date = str(sAt, count); else if (tag === 0x9003) out.date = str(sAt, count);
        else if (tag === 0x8769) ifd(ptr, false); else if (tag === 0x8825) ifd(ptr, true); else if (tag === 0x010e) out.description = str(sAt, count);
      } else if (type === 5 && count === 3 && ptr + 24 <= t.length) {
        const deg = rat(ptr) + rat(ptr + 8) / 60 + rat(ptr + 16) / 3600;
        if (tag === 2) out.lat = deg; else if (tag === 4) out.lon = deg;
      } else if (tag === 1) out.latRef = asc(t, val, 1); else if (tag === 3) out.lonRef = asc(t, val, 1);
    }
  };
  try { ifd(r32(4), false); } catch { /* corrupt EXIF: ignore */ }
  if (out.lat !== undefined && out.latRef === 'S') out.lat = -out.lat;
  if (out.lon !== undefined && out.lonRef === 'W') out.lon = -out.lon;
  delete out.latRef; delete out.lonRef;
  if (out.date) out.date = out.date.replace(/^(\d{4}):(\d{2}):(\d{2})/, '$1-$2-$3');
  return out;
}

/** @returns {Promise<{width?:number,height?:number,[k:string]:any}>} */
export async function imageMeta(blob) {
  const b = new Uint8Array(await blob.slice(0, 256 << 10).arrayBuffer());
  if (b[0] === 0x89 && b[1] === 0x50) return { width: be32(b, 16), height: be32(b, 20) };
  if (b[0] === 0x47 && b[1] === 0x49) return { width: le16(b, 6), height: le16(b, 8) };
  if (b[0] === 0x42 && b[1] === 0x4d) return { width: le32(b, 18), height: Math.abs(le32(b, 22) | 0) };
  if (asc(b, 0, 4) === 'RIFF' && asc(b, 8, 4) === 'WEBP') {
    const f = asc(b, 12, 4);
    if (f === 'VP8X') return { width: 1 + (b[24] | (b[25] << 8) | (b[26] << 16)), height: 1 + (b[27] | (b[28] << 8) | (b[29] << 16)) };
    if (f === 'VP8 ') return { width: le16(b, 26) & 0x3fff, height: le16(b, 28) & 0x3fff };
    if (f === 'VP8L') { const v = le32(b, 21); return { width: (v & 0x3fff) + 1, height: ((v >> 14) & 0x3fff) + 1 }; }
  }
  if (b[0] === 0xff && b[1] === 0xd8) {
    const out = {};
    for (let p = 2; p + 4 < b.length;) {
      if (b[p] !== 0xff) { p++; continue; }
      const m = b[p + 1], len = be16(b, p + 2);
      if (m === 0xe1 && asc(b, p + 4, 4) === 'Exif') Object.assign(out, exif(b.subarray(p + 10, p + 2 + len)));
      else if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) { out.height = be16(b, p + 5); out.width = be16(b, p + 7); return out; }
      p += 2 + len;
    }
    return out;
  }
  if (typeof createImageBitmap === 'function') { try { const bm = await createImageBitmap(blob); const r = { width: bm.width, height: bm.height }; bm.close(); return r; } catch { /* not decodable here (HEIC/TIFF outside Safari, RAW, PSD) */ } }
  return {};
}

let mm = null;
/** audio tags + technical info.  @returns {{title:string|null, meta:object, picture:Blob|null}} */
export async function audioMeta(blob, mime) {
  mm ??= await import('../../../../vendor/music-metadata.js');
  const r = await mm.parseBlob(mime ? new Blob([blob], { type: mime }) : blob, { duration: blob.size <= (64 << 20), skipCovers: false });
  const c = r.common, f = r.format, meta = {};
  for (const k of ['title', 'artist', 'album', 'albumartist', 'year', 'date', 'composer', 'comment']) if (c[k] != null && c[k] !== '') meta[k] = Array.isArray(c[k]) ? c[k].map((x) => x.text ?? x).join('; ') : c[k];
  if (c.genre?.length) meta.genre = c.genre.join(', ');
  if (c.track?.no) meta.track = c.track.no;
  if (c.lyrics?.length) meta.lyrics = c.lyrics.map((l) => l.text || '').join('\n').slice(0, 20000);
  for (const k of ['duration', 'codec', 'container', 'sampleRate', 'bitrate', 'numberOfChannels', 'lossless']) if (f[k] != null) meta[k] = typeof f[k] === 'number' ? Math.round(f[k] * 1000) / 1000 : f[k];
  if (f.trackInfo?.length) meta.tracks = f.trackInfo.map((t) => ({ type: t.type, codec: t.codecName, language: t.language, width: t.video?.pixelWidth ?? t.video?.displayWidth, height: t.video?.pixelHeight ?? t.video?.displayHeight }));
  const pic = c.picture?.[0];
  return { title: meta.title || null, meta, picture: pic ? new Blob([pic.data], { type: pic.format }) : null };
}

let mp4 = null;
/** MP4/MOV: duration, tracks, and the text of embedded subtitle tracks (tx3g / mov_text).  Reads only what mp4box asks for. */
export async function mp4Meta(blob, { subtitles = true, maxBytes = 64 << 20 } = {}) {
  mp4 ??= await import('../../../../vendor/mp4box.js');
  const file = mp4.createFile();
  let info = null; const cues = [];
  file.onReady = (i) => { info = i; };
  file.onError = () => {};
  const CH = 1 << 20;
  let off = 0, read = 0;
  const feed = async () => { const buf = await blob.slice(off, off + CH).arrayBuffer(); if (buf.byteLength === 0) return false; buf.fileStart = off; read += buf.byteLength; const next = file.appendBuffer(buf); off = typeof next === 'number' && next > off ? next : off + buf.byteLength; return true; };
  while (!info && off < blob.size && read < maxBytes) if (!(await feed())) break;          // mp4box tells us where the next box is, so a huge mdat before moov is skipped, not read
  if (!info) throw new Error('no moov box found (not an MP4/MOV, or damaged)');
  const meta = { duration: info.timescale ? Math.round((info.duration / info.timescale) * 1000) / 1000 : null, brands: info.brands, tracks: [] };
  for (const t of info.tracks) {
    const tr = { type: t.type, codec: t.codec, language: t.language };
    if (t.video) { tr.width = t.video.width; tr.height = t.video.height; meta.width ??= t.video.width; meta.height ??= t.video.height; }
    if (t.audio) { tr.sampleRate = t.audio.sample_rate; tr.channels = t.audio.channel_count; }
    meta.tracks.push(tr);
  }
  const textTracks = info.tracks.filter((t) => t.type === 'subtitles' || t.type === 'text' || /^(tx3g|text|wvtt|stpp)/.test(t.codec || ''));
  if (subtitles && textTracks.length) {
    const dec = new TextDecoder();
    file.onSamples = (id, user, samples) => { for (const s of samples) { const d = s.data; if (!d || d.length < 2) continue; const n = (d[0] << 8) | d[1]; const t = dec.decode(d.subarray(2, 2 + n)).trim(); if (t) cues.push({ start: s.cts / s.timescale, end: s.duration ? (s.cts + s.duration) / s.timescale : undefined, text: t }); } };
    for (const t of textTracks) file.setExtractionOptions(t.id, null, { nbSamples: 5000 });
    file.start();
    off = 0; read = 0;
    const wanted = textTracks.reduce((a, t) => a + t.nb_samples, 0);
    while (cues.length < wanted && off < blob.size && read < maxBytes) if (!(await feed())) break;
    file.flush();
  }
  const title = info.title || null;
  return { title, meta, cues, created: info.created instanceof Date ? info.created : null };
}

// ---------------------------------------------------------------- Matroska / WebM embedded text subtitles
// music-metadata lists the tracks but not their content.  This is a ~60-line EBML walker: it descends Segment -> Tracks /
// Cluster -> (SimpleBlock | BlockGroup -> Block), keeps blocks that belong to S_TEXT/* tracks and SKIPS everything else by
// moving the file position - video and audio payloads are never read (windowed Blob.slice reads, default 256 KB).
const EBML_MASTER = new Set([0x18538067 /* Segment */, 0x1654ae6b /* Tracks */, 0xae /* TrackEntry */, 0x1f43b675 /* Cluster */, 0xa0 /* BlockGroup */]);
export async function mkvSubtitles(blob, { maxChars = 2 << 20, softMs = 8000, windowBytes = 256 << 10 } = {}) {
  const deadline = performance.now() + softMs, dec = new TextDecoder();
  let buf = new Uint8Array(0), base = 0, pos = 0, reads = 0;
  const need = async (n) => {                                   // make bytes [pos, pos+n) available in buf
    if (pos >= base && pos + n <= base + buf.length) return true;
    if (pos + n > blob.size) return false;
    buf = new Uint8Array(await blob.slice(pos, Math.min(blob.size, pos + Math.max(n, windowBytes))).arrayBuffer()); base = pos; reads++;
    return true;
  };
  const vint = async (keepMarker) => {                          // EBML variable-length integer (id: keep marker bits, size: strip them)
    if (!(await need(1))) return null;
    const first = buf[pos - base]; let len = 1; while (len <= 8 && !(first & (0x80 >> (len - 1)))) len++;
    if (len > 8 || !(await need(len))) return null;
    let v = keepMarker ? first : first & (0xff >> len), ones = (first | (0xff << (8 - len)) & 0xff) === 0xff && !keepMarker;
    for (let i = 1; i < len; i++) { const b = buf[pos - base + i]; v = v * 256 + b; if (b !== 0xff) ones = false; }
    pos += len; return { v, unknown: !keepMarker && ones && (first & (0xff >> len)) === (0xff >> len) };
  };
  const tracks = new Map(), cues = []; let cur = null, chars = 0, truncated = false, clusterTime = 0, timescale = 1e6;
  const block = (data) => {                                     // Block/SimpleBlock payload: track vint, int16 timecode, flags, frame
    let len = 1; while (len <= 4 && !(data[0] & (0x80 >> (len - 1)))) len++;
    let tn = data[0] & (0xff >> len); for (let i = 1; i < len; i++) tn = tn * 256 + data[i];
    const t = tracks.get(tn); if (!t || !t.text) return;
    const rel = (data[len] << 8 | data[len + 1]) << 16 >> 16;
    let text = dec.decode(data.subarray(len + 3));
    if (/ASS|SSA/.test(t.codec)) text = text.split(',').slice(8).join(',').replace(/\{[^}]*\}/g, '').replace(/\\[Nn]/g, '\n');   // ASS: 8 fields, then the text
    text = text.replace(/<[^>]+>/g, '').trim();
    if (text) { cues.push({ start: Math.round((clusterTime + rel) * timescale / 1e6) / 1000, text, track: tn }); chars += text.length; }
  };
  while (pos < blob.size) {
    if (performance.now() > deadline || chars > maxChars) { truncated = true; break; }
    const id = await vint(true); if (!id) break;
    const size = await vint(false); if (!size) break;
    if (EBML_MASTER.has(id.v)) { if (id.v === 0xae) { cur = {}; } continue; }                       // descend (also handles unknown-size Segment/Cluster)
    if (size.unknown) break;
    const small = size.v <= 4096 || id.v === 0xa3 || id.v === 0xa1;
    if (id.v === 0xa3 || id.v === 0xa1) {                                                         // SimpleBlock / Block: peek 4 bytes to learn the track
      if (!(await need(Math.min(size.v, 4)))) break;
      const tn = buf[pos - base] & 0x7f;                                                           // track numbers < 127 use a 1-byte vint
      if (tracks.get(tn)?.text && size.v < (1 << 20) && (await need(size.v))) block(buf.subarray(pos - base, pos - base + size.v));
    } else if (small && (await need(size.v))) {
      const d = buf.subarray(pos - base, pos - base + size.v), uint = () => d.reduce((a, b) => a * 256 + b, 0);
      if (id.v === 0xd7 && cur) { cur.number = uint(); tracks.set(cur.number, cur); }             // TrackNumber
      else if (id.v === 0x83 && cur) cur.type = uint();                                            // TrackType (0x11 = subtitle)
      else if (id.v === 0x86 && cur) { cur.codec = dec.decode(d); cur.text = cur.codec.startsWith('S_TEXT/'); }   // CodecID
      else if (id.v === 0x22b59c && cur) cur.language = dec.decode(d);                             // Language
      else if (id.v === 0xe7) clusterTime = uint();                                                // Cluster Timecode
      else if (id.v === 0x2ad7b1) timescale = uint();                                              // TimecodeScale (ns)
    }
    pos += size.v;
    if (id.v === 0x1654ae6b + 0) continue;
  }
  return { cues, tracks: [...tracks.values()].filter((t) => t.type === 0x11), truncated, reads };
}
