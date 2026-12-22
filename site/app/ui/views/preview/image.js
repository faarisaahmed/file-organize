// Preview: images (docs/SPEC.md §3.6, docs/V2-PLAN.md §3.5.8). Owner: W2-PREVIEW.
// The image fitted (mediaUrl, or thumbnailUrl 1024 when the original can't be displayed, e.g. HEIC in Chromium);
// matched OCR lines get an outline positioned from the normalised box (x, y, w, h, top-left origin; the 1.5 px line
// sits 2 px outside it, preview.css) that draws itself once when the image appears. Clicking a match pulses its box.
// In Quick Look (api.large) the cached 1024 px thumbnail shows first and the full image replaces it when it is
// decoded; api.fit(width, height) sizes the panel.

import { reveal } from './doc.js';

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
  const byPlace = new Map();         // two matches in one line share its box
  (matches || []).forEach((m, i) => {
    if (!m.box || m.box.length < 4) return;
    if (page != null && m.page != null && m.page !== page) return;
    const key = m.box.join(',');
    let b = byPlace.get(key);
    if (!b) {
      b = h('div', { class: 'pv-box', 'data-match': String(i) });
      Object.assign(b.style, boxStyle(m.box));
      b.style.setProperty('--d', `${Math.min(byPlace.size, 6) * 40}ms`);
      byPlace.set(key, b);
      overlay.appendChild(b);
    }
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
  if (file.width && file.height) { img.width = file.width; img.height = file.height; }     // reserves the space
  const { overlay, byMatch } = boxOverlay(api, api.matches);
  const wrap = h('div', { class: 'pv-imgwrap' }, img, overlay);
  const media = h('div', { class: 'pv-media pv-image' }, wrap);
  const el = h('div', { class: 'pv-kind-image' }, media);
  const original = () => engine.mediaUrl(file.id);
  const thumb = () => (file.hasThumb !== false ? engine.thumbnailUrl(file.id, { size: 1024 }) : null);
  const tries = [original, thumb];
  let t = 0;
  let current = null;

  async function next() {
    while (t < tries.length) {
      let url = null;
      try { url = await tries[t++](); } catch { url = null; }
      if (api.dead()) { if (url) { api.track(url); api.release(url); } return; }
      if (url) { current = api.track(url); img.src = url; return; }
    }
    media.classList.add('no-image');
    dom.clear(wrap);
    wrap.appendChild(h('div', { class: 'pv-bigicon' }, api.kindIcon(file.kind)));
  }

  /** Quick Look: thumbnail now, the full image once it is decoded (a file the browser can't show keeps the thumbnail). */
  async function largeFirst() {
    let small = null;
    try { small = await thumb(); } catch { small = null; }
    if (api.dead()) { if (small) { api.track(small); api.release(small); } return; }
    if (!small) { await next(); return; }
    current = api.track(small);
    img.src = small;
    let full = null;
    try { full = await original(); } catch { full = null; }
    if (!full) return;
    api.track(full);
    if (api.dead()) { api.release(full); return; }
    const probe = new Image();
    probe.decoding = 'async';
    probe.onload = () => { if (api.dead()) return; img.src = full; api.release(small); };
    probe.onerror = () => api.release(full);
    probe.src = full;
  }

  img.addEventListener('error', () => { if (current) next(); });
  img.addEventListener('load', () => {
    if (img.naturalWidth && img.naturalHeight) {
      if (!file.width || !file.height || (img.naturalWidth > img.naturalHeight) !== (file.width > file.height)) { img.width = img.naturalWidth; img.height = img.naturalHeight; }
      if (api.fit) {
        const k = file.width && file.height ? Math.max(1, Math.max(file.width, file.height) / Math.max(img.naturalWidth, img.naturalHeight)) : 1;
        api.fit(img.naturalWidth * k, img.naturalHeight * k);
      }
    }
    media.classList.add('loaded');
  });
  if (api.large) largeFirst(); else next();
  if (api.quickLook && !api.large) {
    img.classList.add('zoomable');
    img.addEventListener('click', () => api.quickLook());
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
