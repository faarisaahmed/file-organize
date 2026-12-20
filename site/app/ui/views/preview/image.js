// Preview: images (docs/SPEC.md §3.6). Owner: P11.
// The image fitted (mediaUrl, or thumbnailUrl 1024 when the original can't be displayed, e.g. HEIC in Chromium);
// matched OCR lines get a 2 px --accent outline + 15% fill positioned from the normalised box (x, y, w, h,
// top-left origin). Clicking a match pulses its box (2 × 300 ms) and scrolls it into view.

import { readingView, reveal } from './doc.js';

/** CSS percentages for a normalised [x, y, w, h] box (clamped to the image). */
export function boxStyle(box) {
  const [x, y, w, hgt] = (box || []).map((v) => Math.max(0, Math.min(1, Number(v) || 0)));
  return { left: `${(x * 100).toFixed(3)}%`, top: `${(y * 100).toFixed(3)}%`, width: `${(Math.min(w, 1 - x) * 100).toFixed(3)}%`, height: `${(Math.min(hgt, 1 - y) * 100).toFixed(3)}%` };
}

/** Overlay with one outlined box per match that carries a box (optionally only those on `page`). */
export function boxOverlay(api, matches, page) {
  const { h } = api;
  const overlay = h('div', { class: 'pv-boxes', 'aria-hidden': 'true' });
  const byMatch = new Map();
  (matches || []).forEach((m, i) => {
    if (!m.box || m.box.length < 4) return;
    if (page != null && m.page != null && m.page !== page) return;
    const b = h('div', { class: 'pv-box', 'data-match': String(i) });
    Object.assign(b.style, boxStyle(m.box));
    overlay.appendChild(b);
    byMatch.set(m, b);
  });
  return { overlay, byMatch };
}

/** Pulse a box: 2 × 300 ms (CSS animation; disabled under prefers-reduced-motion). */
export function pulse(el) {
  if (!el) return;
  el.classList.remove('pulse');
  void el.offsetWidth;            // restart the animation
  el.classList.add('pulse');
  reveal(el);
}

export async function render(api) {
  const { h, engine, file, dom } = api;
  const img = h('img', { class: 'pv-img', alt: file.smartTitle || file.name, draggable: 'false', decoding: 'async' });
  const { overlay, byMatch } = boxOverlay(api, api.matches);
  const wrap = h('div', { class: 'pv-imgwrap' }, img, overlay);
  const media = h('div', { class: 'pv-media pv-image' }, wrap);
  const el = h('div', { class: 'pv-kind-image' }, media);
  const tries = [() => engine.mediaUrl(file.id), () => (file.hasThumb !== false ? engine.thumbnailUrl(file.id, { size: 1024 }) : null)];
  let t = 0;
  async function next() {
    while (t < tries.length) {
      let url = null;
      try { url = await tries[t++](); } catch { url = null; }
      if (api.dead()) return;
      if (url) { img.src = api.track(url); return; }
    }
    media.classList.add('no-image');
    dom.clear(wrap);
    wrap.appendChild(h('div', { class: 'pv-bigicon' }, api.kindIcon(file.kind)));
  }
  img.addEventListener('error', () => { next(); });
  img.addEventListener('load', () => media.classList.add('loaded'));
  next();

  if (file.textStats && file.textStats.ocr > 0) {
    const view = await readingView(api, 'ocr', { compact: true, label: 'Text in this image' });
    const det = h('details', { class: 'pv-ocrtext' }, h('summary', null, 'Text in this image'), view.el);
    el.appendChild(det);
  }

  return {
    el,
    jump(m) {
      const b = byMatch.get(m);
      if (b) { pulse(b); return true; }
      return false;
    },
  };
}
