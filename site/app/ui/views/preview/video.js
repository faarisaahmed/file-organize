// Preview: video (docs/SPEC.md §3.6). Owner: P11.
// <video> with poster = frame at the first hit; a moment strip of up to 8 hit frames (frameUrl(id, t)); a timeline
// mixing speech rows (♪) and on-screen text rows (T). Long browser videos without on-screen text get
// "Read on-screen text (≈ N min)" → prioritize([id], {include:['video']}). Seeks use a 1 s pre-roll.

import { canPlay, segmentRows, cantPlay, timeline, seek, firstHitT } from './_media.js';
import { constants } from './_common.js';

const MAX_MOMENTS = 8;

/** Up to 8 distinct hit times (seconds), in time order: matches with t first, then highlighted rows. */
export function momentTimes(matches, rows, max = MAX_MOMENTS) {
  const ts = [];
  const seen = new Set();
  const add = (t) => {
    if (t == null || !Number.isFinite(Number(t))) return;
    const k = Math.round(Number(t));
    if (seen.has(k)) return;
    seen.add(k); ts.push(Number(t));
  };
  for (const m of matches || []) add(m.t);
  for (const r of rows || []) if (r.hit) add(r.t);
  return ts.slice(0, max).sort((a, b) => a - b);
}

/** Rough minutes to read on-screen text of a long video (1 fps sampling, ≤ 600 OCR'd frames at ~1.5 s each). */
export function videoTextMinutes(durationSec, lim = {}) {
  const d = Math.max(0, Number(durationSec) || 0);
  const samples = Math.min(d, lim.videoMaxSamples || 1800);
  const ocr = Math.min(samples, lim.videoMaxOcr || 600);
  return Math.max(1, Math.round((samples * 0.1 + ocr * 1.5) / 60));
}

export async function render(api) {
  const { h, engine, file, caps, fmt, icon } = api;
  const parts = [];
  const playable = canPlay('video', file.mime);
  let url = null;
  if (playable) { try { url = await engine.mediaUrl(file.id); } catch { url = null; } }
  if (api.dead()) return { el: h('div') };

  // text rows: transcript (♪) + on-screen text (T)
  const rows = [];
  const stats = file.textStats || {};
  if (stats.transcript > 0) {
    const s = await engine.getText(file.id, { col: 'transcript', ...(api.q ? { q: api.q } : {}) });
    for (const r of segmentRows(s)) rows.push({ ...r, kind: 'speech' });
  }
  if (stats.ocr > 0) {
    const s = await engine.getText(file.id, { col: 'ocr', ...(api.q ? { q: api.q } : {}) });
    for (const r of segmentRows(s)) rows.push({ ...r, kind: 'ocr' });
  }
  rows.sort((a, b) => (a.t ?? 0) - (b.t ?? 0));
  if (api.dead()) return { el: h('div') };

  const t0 = firstHitT(api.matches, rows, file.reason);
  let video = null;
  const box = h('div', { class: 'pv-media pv-video' });
  if (playable && url) {
    video = h('video', { controls: true, preload: 'metadata', class: 'pv-player', playsinline: true });
    if (caps.frameExtraction && t0 != null) {
      try { const p = await engine.frameUrl(file.id, t0); if (p && !api.dead()) video.poster = api.track(p); } catch { /* no poster */ }
    }
    video.src = api.track(url);
    video.addEventListener('error', () => { if (video) { video.replaceWith(cantPlay(api, 'file')); video = null; } });
    box.appendChild(video);
  } else if (!playable) {
    box.appendChild(cantPlay(api, 'file'));
  } else box.classList.add('no-media');
  if (!video && caps.frameExtraction) {
    // no player: still show the frame at the first hit (or the start) as a still
    try {
      const p = await engine.frameUrl(file.id, t0 ?? 0);
      if (p && !api.dead()) {
        box.classList.remove('no-media');
        box.prepend(h('img', { class: 'pv-still', alt: '', src: api.track(p), draggable: 'false' }));
      }
    } catch { /* no still */ }
  }
  parts.push(box);

  let tl = null;
  // moment strip
  const times = caps.frameExtraction ? momentTimes(api.matches, rows) : [];
  if (times.length) {
    const strip = h('div', { class: 'pv-moments', role: 'list', 'aria-label': 'Moments' });
    for (const t of times) {
      const img = h('img', { alt: '', draggable: 'false' });
      const b = h('button', { type: 'button', class: 'pv-moment', role: 'listitem', 'data-t': String(t), 'aria-label': `Moment at ${fmt.duration(t)}` },
        img, h('span', { class: 'pv-moment-t' }, fmt.duration(t)));
      b.addEventListener('click', () => {
        if (video) seek(video, Math.max(0, t - 1), true);
        if (tl) tl.jumpT(t);
      });
      strip.appendChild(b);
      Promise.resolve().then(() => engine.frameUrl(file.id, t)).then((u) => { if (u && !api.dead()) img.src = api.track(u); }).catch(() => {});
    }
    parts.push(strip);
  }

  if (rows.length) {
    tl = timeline(api, rows, {
      label: 'What was said and shown', play: Boolean(video),
      onPick: (r) => { if (video) seek(video, Math.max(0, (r.t || 0) - 1), true); tl.jumpT(r.t || 0); },
    });
    parts.push(h('div', { class: 'pv-subhead' }, 'Timeline'), tl.el);
    if (video) video.addEventListener('timeupdate', () => tl.playing(video.currentTime));
  }

  // long browser videos: on-screen text on request (§3.6)
  const c = await constants();
  const lim = (c && c.limits) || {};
  const maxWeb = lim.videoTextMaxSecWeb || 1200;
  const engineKind = api.info && api.info.engine;
  const videoStage = (file.stages || {}).video;
  if (engineKind === 'web' && caps.videoText && (file.duration || 0) > maxWeb && !(stats.ocr > 0) && videoStage !== 'done' && videoStage !== 'running') {
    const n = videoTextMinutes(file.duration, lim);
    const btn = h('button', { type: 'button', class: 'pv-readvideo' }, icon('text'), `Read on-screen text (≈ ${n} min)`);
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try { await engine.prioritize([file.id], { include: ['video'] }); btn.lastChild.textContent = 'Reading on-screen text…'; } catch { btn.disabled = false; }
    });
    parts.push(h('div', { class: 'pv-note' }, btn));
  }

  if (video && t0 != null) seek(video, Math.max(0, t0 - 1), false);

  return {
    el: h('div', { class: 'pv-kind-video' }, parts),
    media: () => video,
    step: (dir) => (tl ? tl.step(dir) : false),
    jump(m) {
      if (!m || m.t == null) return false;
      if (video) seek(video, Math.max(0, m.t - 1), true);
      if (tl) tl.jumpT(m.t);
      return true;
    },
  };
}
