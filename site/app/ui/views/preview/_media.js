// Media helpers for the audio and video previews (docs/SPEC.md §3.6 audio/video rows, playback fallback). Owner: P11.

import { stepper, reveal } from './doc.js';
import { openFile } from './_common.js';

/** canPlayType check before mounting <audio>/<video> (§3.6 Playback fallback). No mime → let the element try. */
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

/** "This file can't play here. [Open in your player]" (§3.6, §3.9 "Can't play here"). */
export function cantPlay(api, kindWord) {
  const { h } = api;
  const b = h('button', { type: 'button', class: 'pv-openplayer', onclick: () => openFile(api.ctx, api.file.id, api.file).catch(() => {}) }, 'Open in your player');
  return h('div', { class: 'pv-cantplay', role: 'note' }, h('span', null, `This ${kindWord} can't play here.`), ' ', b);
}

/**
 * Timeline list: one <button> per row "[2:05] text…", rows overlapping a mark highlighted; click = onPick(row).
 * @returns {{el, rows:HTMLElement[], step(dir), jumpT(t), select(i)}}
 */
export function timeline(api, rows, opts = {}) {
  const { h, dom, fmt, icon } = api;
  const list = h('div', { class: 'pv-timeline pv-scrollbox', role: 'list', 'aria-label': opts.label || 'Transcript' });
  const els = rows.map((r) => {
    const body = h('span', { class: 'pv-seg-text' });
    body.appendChild(dom.markedNodes(r.text, r.marks));
    const b = h('button', {
      type: 'button', class: ['pv-seg', r.hit && 'hit', r.kind && `seg-${r.kind}`], role: 'listitem', 'data-t': r.t != null ? String(r.t) : '',
      'aria-label': `${opts.play ? 'Play from' : 'Go to'} ${fmt.duration(r.t || 0)}: ${r.text}`,
    },
    r.kind ? h('span', { class: 'pv-seg-kind', title: r.kind === 'ocr' ? 'On screen' : 'Said' }, icon(r.kind === 'ocr' ? 'text' : 'wave')) : null,
    h('span', { class: 'pv-seg-t' }, `[${fmt.duration(r.t || 0)}]`), body,
    opts.play ? h('span', { class: 'pv-seg-play', 'aria-hidden': 'true' }, icon('play'), 'Play from here') : null);
    b.addEventListener('click', () => opts.onPick && opts.onPick(r, b));
    list.appendChild(b);
    return b;
  });
  const hitEls = els.filter((_, i) => rows[i].hit);
  const st = stepper(hitEls.length ? hitEls : els, (hitEls.length ? rows.filter((r) => r.hit) : rows).map((r) => r.charStart));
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
      rows.forEach((r, i) => { if (r.t != null && r.t <= t) cur = i; });
      els.forEach((x, i) => x.classList.toggle('playing', i === cur));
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
