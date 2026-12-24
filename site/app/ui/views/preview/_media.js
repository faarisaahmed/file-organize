// Media helpers for the audio and video previews (docs/SPEC.md §3.6, docs/V2-PLAN.md §3.5.8). Owner: W2-PREVIEW.
// canPlay() is only a hint: the element is always mounted and the "can't play" note appears on its error event
// (Chrome plays the QuickTime fixture although canPlayType('video/quicktime') is '').

import { stepper, reveal } from './doc.js';
import { addPlayer, openFile } from './_common.js';

/** Media starts this many seconds before a match, so the words are heard in context. */
export const PRE_ROLL = 2;
const MAX_TICKS = 200;

/** canPlayType as a HINT (never a reason not to mount the element). No mime → true. */
export function canPlay(tag, mime) {
  if (!mime) return true;
  try { return document.createElement(tag).canPlayType(String(mime)) !== ''; } catch { return false; }
}

/** Segments of a TextSlice as rows {t, tEnd, text, charStart, charEnd, hit, marks(relative)}. */
export function segmentRows(slice, dom) {
  const text = slice.text || '';
  const marks = slice.marks || [];
  const cps = Array.from(text);
  return (slice.segments || []).filter((s) => s.charEnd > s.charStart).map((s) => {
    const rel = marks.filter(([a, b]) => b > s.charStart && a < s.charEnd).map(([a, b]) => [Math.max(a, s.charStart) - s.charStart, Math.min(b, s.charEnd) - s.charStart]);
    return { t: s.t, tEnd: s.tEnd, page: s.page, box: s.box, charStart: s.charStart, charEnd: s.charEnd,
      text: cps.slice(s.charStart, s.charEnd).join(''), hit: rel.length > 0, marks: rel, dom };
  });
}

/** Distinct match times in seconds, ascending: matches with t, then highlighted rows. */
export function hitTimes(matches, rows, max = MAX_TICKS) {
  const seen = new Set();
  const out = [];
  const add = (t) => {
    if (t == null || !Number.isFinite(Number(t))) return;
    const k = Math.round(Number(t) * 2);
    if (seen.has(k)) return;
    seen.add(k); out.push(Number(t));
  };
  for (const m of matches || []) add(m.t);
  for (const r of rows || []) if (r.hit) add(r.t);
  return out.sort((a, b) => a - b).slice(0, max);
}

/** "This file can't play here. [Open in your player]" (§3.6, §3.9 "Can't play here"). */
export function cantPlay(api, kindWord) {
  const { h, icon } = api;
  const b = h('button', { type: 'button', class: 'btn sm pv-openplayer', onclick: () => openFile(api.ctx, api.file.id, api.file).catch(() => {}) }, 'Open in your player');
  return h('div', { class: 'pv-cantplay', role: 'note' }, icon('info'), h('span', null, `This ${kindWord} can't play here.`), ' ', b);
}

/**
 * Timeline: one button per row (timestamp, optional kind glyph, text). Rows overlapping a mark are highlighted; a
 * click calls onPick(row).
 * @returns {{el, rows:HTMLElement[], step(dir), jumpT(t), playing(t)}}
 */
export function timeline(api, rows, opts = {}) {
  const { h, dom, fmt, icon } = api;
  const list = h('div', { class: 'pv-timeline pv-scrollbox', role: 'list', 'aria-label': opts.label || 'Transcript' });
  const els = rows.map((r) => {
    const body = h('span', { class: 'pv-seg-text' });
    body.appendChild(dom.markedNodes(r.text, r.marks));
    const b = h('button', {
      type: 'button', class: ['pv-seg', r.hit && 'hit', r.kind && `seg-${r.kind}`], 'data-t': r.t != null ? String(r.t) : '',
      'aria-label': `${opts.play ? 'Play from' : 'Go to'} ${fmt.duration(r.t || 0)}: ${r.text}`,
    },
    h('span', { class: 'pv-seg-t' }, fmt.duration(r.t || 0)),
    r.kind ? h('span', { class: 'pv-seg-kind', title: r.kind === 'ocr' ? 'On screen' : 'Said' }, icon(r.kind === 'ocr' ? 'text' : 'waveform')) : null,
    body);
    b.addEventListener('click', () => opts.onPick && opts.onPick(r, b));
    list.appendChild(h('div', { role: 'listitem', class: 'pv-seg-li' }, b));
    return b;
  });
  if (rows.some((r) => r.kind)) list.classList.add('has-kinds');
  const hitEls = els.filter((_, i) => rows[i].hit);
  const st = stepper(hitEls.length ? hitEls : els, (hitEls.length ? rows.filter((r) => r.hit) : rows).map((r) => r.charStart));
  let playingI = -1;
  return {
    el: list,
    rows: els,
    step: (dir) => st.step(dir),
    /** Highlight the row containing t (or the nearest before it). */
    jumpT(t) {
      let best = -1;
      rows.forEach((r, i) => { if (r.t != null && r.t <= t + 0.01) best = i; });
      if (best < 0) best = 0;
      const el = els[best];
      if (!el) return false;
      els.forEach((x) => x.classList.remove('current'));
      el.classList.add('current');
      reveal(el);
      return true;
    },
    playing(t) {
      let cur = -1;
      rows.forEach((r, i) => { if (r.t != null && r.t <= t + 0.05) cur = i; });
      if (cur === playingI) return;
      if (els[playingI]) els[playingI].classList.remove('playing');
      if (els[cur]) els[cur].classList.add('playing');
      playingI = cur;
    },
  };
}

/** Seek a media element to t seconds (once metadata is known) and optionally play. */
export function seek(media, t, play) {
  if (!media) return;
  const go = () => {
    try { media.currentTime = Math.max(0, t); } catch { /* not seekable yet */ }
    if (play) { const p = media.play(); if (p && p.catch) p.catch(() => {}); }
  };
  if (media.readyState >= 1) go(); else media.addEventListener('loadedmetadata', go, { once: true });
}

/** First hit time: from matches with t, else the first highlighted row, else the hit reason. */
export function firstHitT(matches, rows, reason) {
  const m = (matches || []).find((x) => x.t != null);
  if (m) return m.t;
  const r = (rows || []).find((x) => x.hit && x.t != null);
  if (r) return r.t;
  if (reason && reason.t != null) return reason.t;
  return null;
}

/** Sound on/off and full screen, for a video without the browser's controls. */
function videoButtons({ h, icon }, video) {
  const mute = h('button', { type: 'button', class: 'icon-btn pv-mute' });
  const sound = () => {
    const label = video.muted ? 'Turn sound on' : 'Turn sound off';
    mute.replaceChildren(icon(video.muted ? 'volume-off' : 'volume'));
    mute.title = label; mute.setAttribute('aria-label', label);
  };
  mute.addEventListener('click', () => { video.muted = !video.muted; });
  video.addEventListener('volumechange', sound);
  sound();
  const own = () => { video.controls = document.fullscreenElement === video; };
  video.addEventListener('fullscreenchange', own);
  const enter = () => {
    if (video.requestFullscreen) { const p = video.requestFullscreen(); if (p && p.catch) p.catch(() => {}); } else video.webkitEnterFullscreen();
  };
  const can = (document.fullscreenEnabled && video.requestFullscreen) || video.webkitEnterFullscreen;
  const full = can ? h('button', { type: 'button', class: 'icon-btn pv-full', title: 'Full screen', 'aria-label': 'Full screen', onclick: enter }, icon('fullscreen')) : null;
  return h('div', { class: 'pv-ctl-more' }, mute, full);
}

/**
 * The custom audio and video player (§3.5.8): a 36 px play button, a 4 px scrubber with a tick at every match, the time. The
 * native element stays in the page, hidden, as the source. The scrubber is a slider: ←/→ 5 s, Home/End; J/K/L come
 * from the preview's shortcuts.
 * @param {HTMLMediaElement} media @param {{duration?:number, ticks?:number[]}} opts duration = the index's value, used
 *   until (or when) the element does not know a finite one
 * For video, opts.video adds sound on/off and full screen (there the browser's own controls take over).
 * @returns {{el:HTMLElement, sync():void, destroy():void}}
 */
export function player(api, media, opts = {}) {
  const { h, fmt, dom, icon } = api;
  const total = () => (Number.isFinite(media.duration) && media.duration > 0 ? media.duration : Number(opts.duration) || 0);
  const play = h('button', { type: 'button', class: 'pv-play', 'aria-label': 'Play', title: 'Play or pause (K)' }, icon('play'));
  const prog = h('span', { class: 'pv-prog' });
  const knob = h('span', { class: 'pv-knob' });
  const ticksEl = h('span', { class: 'pv-ticks', 'aria-hidden': 'true' });
  const track = h('span', { class: 'pv-track' }, prog);
  const scrub = h('div', { class: 'pv-scrub', role: 'slider', tabindex: '0', 'aria-label': 'Position', 'aria-valuemin': '0' }, track, ticksEl, knob);
  const now = h('span', { class: 'pv-now' }, '0:00');
  const end = h('span', { class: 'pv-end' }, fmt.duration(total()));
  const el = h('div', { class: 'pv-ctl', role: 'group', 'aria-label': 'Player' }, play,
    h('div', { class: 'pv-ctl-main' }, scrub, h('div', { class: 'pv-times' }, now, end)), opts.video ? videoButtons(api, media) : null);
  let ticks = (opts.ticks || []).slice();
  let ticksFor = -1;
  let drag = null;
  let raf = 0;

  function drawTicks() {
    const d = total();
    if (d === ticksFor) return;
    ticksFor = d;
    dom.clear(ticksEl);
    if (!d) return;
    for (const t of ticks) {
      if (t > d) continue;
      const k = h('span', { class: 'pv-tick', 'data-t': String(t) });
      k.style.left = `${((t / d) * 100).toFixed(3)}%`;
      ticksEl.appendChild(k);
    }
  }
  function show(t) {
    const d = total();
    const p = d ? Math.max(0, Math.min(1, t / d)) : 0;
    prog.style.transform = `scaleX(${p.toFixed(5)})`;
    knob.style.left = `${(p * 100).toFixed(3)}%`;
    now.textContent = fmt.duration(t);
    end.textContent = fmt.duration(d);
    scrub.setAttribute('aria-valuemax', String(Math.round(d)));
    scrub.setAttribute('aria-valuenow', String(Math.round(t)));
    scrub.setAttribute('aria-valuetext', `${fmt.duration(t)} of ${fmt.duration(d)}`);
  }
  function sync() { drawTicks(); show(drag != null ? drag : media.currentTime || 0); }
  function loop() { raf = 0; sync(); if (!media.paused && !media.ended && el.isConnected) raf = requestAnimationFrame(loop); }
  function state() {
    const on = !media.paused && !media.ended;
    dom.clear(play);
    play.appendChild(icon(on ? 'pause' : 'play'));
    play.setAttribute('aria-label', on ? 'Pause' : 'Play');
    play.classList.toggle('on', on);
    if (on && !raf) raf = requestAnimationFrame(loop); else sync();
  }
  const toggle = () => { if (media.paused) { const p = media.play(); if (p && p.catch) p.catch(() => {}); } else media.pause(); };
  play.addEventListener('click', toggle);
  const at = (ev) => {
    const r = scrub.getBoundingClientRect();
    return r.width ? Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width)) * total() : 0;
  };
  scrub.addEventListener('pointerdown', (ev) => {
    if (ev.button) return;
    drag = at(ev);
    try { scrub.setPointerCapture(ev.pointerId); } catch { /* synthetic event */ }
    sync();
  });
  scrub.addEventListener('pointermove', (ev) => { if (drag != null) { drag = at(ev); sync(); } });
  const drop = (ev) => { if (drag == null) return; const t = ev.type === 'pointercancel' ? null : at(ev); drag = null; if (t != null) seek(media, t, false); sync(); };
  scrub.addEventListener('pointerup', drop);
  scrub.addEventListener('pointercancel', drop);
  scrub.addEventListener('keydown', (ev) => {
    if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
    const cur = media.currentTime || 0;
    const to = { ArrowLeft: cur - 5, ArrowRight: cur + 5, Home: 0, End: total() }[ev.key];
    if (to !== undefined) { ev.preventDefault(); ev.stopPropagation(); seek(media, Math.max(0, Math.min(total() || Infinity, to)), false); return; }
    if (ev.key === ' ' || ev.key === 'Enter') { ev.preventDefault(); ev.stopPropagation(); toggle(); }
  });
  for (const t of ['play', 'pause', 'ended']) media.addEventListener(t, state);
  for (const t of ['timeupdate', 'seeked', 'durationchange', 'loadedmetadata']) media.addEventListener(t, sync);
  sync();
  const forget = addPlayer(api.file.id, media);
  return {
    el, sync, toggle,
    setTicks(list) { ticks = (list || []).slice(); ticksFor = -1; sync(); },
    destroy() { forget(); if (raf) cancelAnimationFrame(raf); raf = 0; },
  };
}
