// Preview: video (docs/SPEC.md §3.6, docs/V2-PLAN.md §3.5.8). Owner: W2-PREVIEW.
// <video> with poster = frame at the first hit and Sift's own player bar (ticks at the matches); a strip of up to 8 hit moments (frameUrl(id, t), 128 × 72); a timeline
// mixing what was said and what was on screen. The element is always mounted: canPlayType() is wrong about QuickTime
// in Chrome, so the "can't play" note (with the frame as a still) appears only on the element's error event. Long
// browser videos without on-screen text get "Read on-screen text (≈ N min)". Playing a match starts 2 s before it; the
// still film of a match on screen stands at the match itself, so the words that were found are in the picture.
// In Quick Look (api.large) only the player is shown, sized by api.fit(width, height).

import { segmentRows, cantPlay, timeline, seek, firstHitT, hitTimes, player, PRE_ROLL } from './_media.js';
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

/** Where the film waits: at a match on screen, 2 s before one that is said. null: at the start. */
export function cueTime(t, rows) {
  if (t == null) return null;
  const onScreen = (rows || []).some((r) => r.kind === 'ocr' && r.hit && Math.abs((r.t ?? 0) - t) < 0.5);
  return Math.max(0, onScreen ? t : t - PRE_ROLL);
}

export async function render(api) {
  const { h, engine, file, caps, fmt, icon } = api;
  const parts = [];
  let url = null;
  try { url = await engine.mediaUrl(file.id); } catch { url = null; }
  if (url) api.track(url);
  if (api.dead()) { api.release(url); return { el: h('div') }; }

  // text rows: what was said + on-screen text
  const rows = [];
  const stats = file.textStats || {};
  for (const [col, kind] of [['transcript', 'speech'], ['ocr', 'ocr']]) {
    if (!(stats[col] > 0)) continue;
    const s = await engine.getText(file.id, { col, ...(api.q ? { q: api.q } : {}) });
    for (const r of segmentRows(s)) rows.push({ ...r, kind });
  }
  rows.sort((a, b) => (a.t ?? 0) - (b.t ?? 0));
  if (api.dead()) return { el: h('div') };

  const t0 = firstHitT(api.matches, rows, file.reason);
  let video = null;
  let ctl = null;
  const box = h('div', { class: 'pv-media pv-video' });
  const frame = async (t) => {
    if (!caps.frameExtraction) return null;
    try { const p = await engine.frameUrl(file.id, t); if (p && !api.dead()) return api.track(p); } catch { /* no frame */ }
    return null;
  };
  /** No player: the frame at the first hit (or the start) as a still. */
  async function still() {
    const p = await frame(t0 ?? 0);
    if (!p || video) return;
    const im = h('img', { class: 'pv-still', alt: '', draggable: 'false' });
    if (api.fit) im.addEventListener('load', () => api.fit(im.naturalWidth, im.naturalHeight));
    im.src = p;
    box.classList.remove('no-media');
    box.prepend(im);
  }
  if (url) {
    video = h('video', { preload: 'metadata', class: 'pv-player', playsinline: true, 'aria-label': file.name });
    if (file.width && file.height) { video.width = file.width; video.height = file.height; }
    video.addEventListener('error', () => {
      if (!video) return;
      const gone = video;
      video = null;
      ctl.destroy();
      ctl.el.remove();
      gone.replaceWith(cantPlay(api, 'file'));
      box.classList.add('cant');
      still();
    });
    video.addEventListener('loadedmetadata', () => {
      if (!video || !video.videoWidth) return;
      video.width = video.videoWidth; video.height = video.videoHeight;
      if (api.fit) api.fit(video.videoWidth, video.videoHeight);
    });
    ctl = player(api, video, { duration: file.duration, ticks: hitTimes(api.matches, rows), video: true });
    video.addEventListener('click', () => { if (!video.controls) ctl.toggle(); });
    for (const t of ['play', 'pause', 'ended']) video.addEventListener(t, () => box.classList.toggle('is-playing', Boolean(video) && !video.paused && !video.ended));
    box.append(video, ctl.el);
    video.src = url;
    frame(t0 ?? Math.min(1, (file.duration || 0) / 2)).then((p) => { if (p && video && video.paused) video.poster = p; });
  } else {
    box.classList.add('no-media');
    await still();
  }
  parts.push(box);

  let tl = null;
  if (!api.large) {
    // moments strip
    const times = caps.frameExtraction ? momentTimes(api.matches, rows) : [];
    if (times.length) {
      const strip = h('div', { class: 'pv-moments', role: 'list', 'aria-label': 'Moments' });
      for (const t of times) {
        const img = h('img', { alt: '', draggable: 'false', width: '128', height: '72' });
        const b = h('button', { type: 'button', class: 'pv-moment', 'data-t': String(t), 'aria-label': `Moment at ${fmt.duration(t)}` },
          img, h('span', { class: 'pv-moment-t' }, fmt.duration(t)));
        b.addEventListener('click', () => {
          if (video) seek(video, Math.max(0, t - PRE_ROLL), true);
          if (tl) tl.jumpT(t);
        });
        strip.appendChild(h('div', { role: 'listitem' }, b));
        frame(t).then((u) => { if (u) img.src = u; });
      }
      parts.push(strip);
    }

    if (rows.length) {
      tl = timeline(api, rows, {
        label: 'What was said and shown', play: Boolean(video),
        onPick: (r) => { if (video) seek(video, Math.max(0, r.t || 0), true); tl.jumpT(r.t || 0); },
      });
      parts.push(h('section', { class: 'pv-sec pv-kindsec' }, h('h3', { class: 'pv-h pv-subhead' }, 'Timeline'), tl.el));
      if (video) video.addEventListener('timeupdate', () => { if (video) tl.playing(video.currentTime); });
    }

    // long browser videos: on-screen text on request (§3.6)
    const c = await constants();
    const lim = (c && c.limits) || {};
    const maxWeb = lim.videoTextMaxSecWeb || 1200;
    const engineKind = api.info && api.info.engine;
    const videoStage = (file.stages || {}).video;
    if (engineKind === 'web' && caps.videoText && (file.duration || 0) > maxWeb && !(stats.ocr > 0) && videoStage !== 'done' && videoStage !== 'running') {
      const n = videoTextMinutes(file.duration, lim);
      const label = h('span', null, `Read on-screen text (≈ ${n} min)`);
      const btn = h('button', { type: 'button', class: 'btn pv-readvideo' }, icon('text'), label);
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try { await engine.prioritize([file.id], { include: ['video'] }); label.textContent = 'Reading on-screen text…'; } catch { btn.disabled = false; }
      });
      parts.push(h('div', { class: 'pv-note' }, btn));
    }
  }

  if (video && t0 != null) seek(video, cueTime(t0, rows), false);

  return {
    el: h('div', { class: 'pv-kind-video' }, parts),
    media: () => video,
    destroy() { if (ctl) ctl.destroy(); },
    step: (dir) => (tl ? tl.step(dir) : false),
    jump(m) {
      if (!m || m.t == null) return false;
      if (video) seek(video, Math.max(0, m.t - PRE_ROLL), true);
      if (tl) tl.jumpT(m.t);
      return true;
    },
  };
}
