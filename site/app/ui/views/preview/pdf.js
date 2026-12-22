// Preview: PDF and scanned PDF (docs/SPEC.md §3.6, docs/V2-PLAN.md §3.5.8). Owner: W2-PREVIEW.
// Page image pageUrl(id, n, {width}) with a floating pill pager, opened at the first matching page. Matches are
// outlined: scanned pages from the OCR boxes in the index, digital pages from the PDF's own text layer
// (_pdfboxes.js worker, browser engine only; elsewhere the page simply shows without outlines). Without
// pdfPageRender (or page count) it falls back to the reading view.

import { boxOverlay, pulse } from './image.js';
import * as doc from './doc.js';

/** First page worth showing: the first match with a page, else the hit reason's page, else 1. */
export function firstPage(matches, reason, pages) {
  const m = (matches || []).find((x) => x.page != null);
  const p = m ? m.page : reason && reason.page != null ? reason.page : 1;
  return Math.max(1, Math.min(pages || 1, p | 0 || 1));
}

const foldWord = (s) => String(s).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();

/**
 * Marked words of a TextSlice per page: Map(page → [{word, nth, charStart}]), nth = how many times that word was
 * marked before on the same page (it picks the same occurrence in the page's text layer).
 */
export function marksByPage(slice) {
  const out = new Map();
  const cps = Array.from((slice && slice.text) || '');
  const segs = ((slice && slice.segments) || []).filter((s) => s.page != null);
  for (const [a, b] of (slice && slice.marks) || []) {
    const seg = segs.find((s) => a >= s.charStart && a < s.charEnd);
    if (!seg) continue;
    const word = foldWord(cps.slice(a, b).join(''));
    if (!word) continue;
    if (!out.has(seg.page)) out.set(seg.page, []);
    const list = out.get(seg.page);
    list.push({ word, nth: list.filter((x) => x.word === word).length, charStart: a + (slice.offset || 0), charEnd: b + (slice.offset || 0) });
  }
  return out;
}

/** Neighbouring marked words on one line share an outline ("security deposit"). */
export function joins(last, mark, box) {
  return mark.charStart - last.mark.charEnd <= 1 && Math.abs(last.box[1] - box[1]) < box[3] * 0.5 && box[0] >= last.box[0];
}
export function union(a, b) {
  const x = Math.min(a[0], b[0]); const y = Math.min(a[1], b[1]);
  return [x, y, Math.max(a[0] + a[2], b[0] + b[2]) - x, Math.max(a[1] + a[3], b[1] + b[3]) - y];
}

/** The PDF's bytes for the text-layer worker (browser engine only). SPEC-GAP: no public method hands out a Blob. */
async function pdfBlob(api) {
  const { engine, file, info } = api;
  if (!info || info.engine !== 'web' || typeof engine._call !== 'function') return null;
  try {
    const o = await engine._call('_original', [file.id]);
    return o && o.file && o.sensitivity !== 1 ? o.file : null;
  } catch { return null; }
}

/** Text-layer reader for one document: boxes(page, words) → Promise<{word: box[]} | null>. */
function textLayer(api) {
  let worker = null;
  let started = null;
  let seq = 0;
  let dead = false;
  const waiting = new Map();
  const fail = () => { for (const f of waiting.values()) f(null); waiting.clear(); };
  async function start() {
    const blob = await pdfBlob(api);
    if (!blob || dead) return null;
    const { spawnWorker } = await import('../../../engine/web/worker-boot.js');
    if (dead) return null;
    worker = spawnWorker(new URL('./_pdfboxes.js', import.meta.url).href, { name: 'sift-pdf-boxes' });
    worker.onmessage = ({ data }) => { const f = waiting.get(data.id); if (f) { waiting.delete(data.id); f(data.boxes || null); } };
    worker.onerror = (ev) => { if (ev.preventDefault) ev.preventDefault(); fail(); };
    worker.postMessage({ id: 0, file: blob });
    return worker;
  }
  return {
    async boxes(page, words) {
      if (!words.length) return null;
      if (!started) started = start().catch(() => null);
      const w = await started;
      if (!w || dead) return null;
      const id = ++seq;
      return new Promise((resolve) => { waiting.set(id, resolve); w.postMessage({ id, page, words }); });
    },
    destroy() { dead = true; if (worker) worker.terminate(); worker = null; fail(); },
  };
}

export async function render(api) {
  const { h, engine, file, caps, fmt, icon } = api;
  const pages = file.pages || 0;
  if (!caps.pdfPageRender || !pages) return doc.render(api);
  let page = firstPage(api.matches, file.reason, pages);
  let url = null;
  const img = h('img', { class: 'pv-page', alt: '', draggable: 'false' });
  const prev = h('button', { type: 'button', class: 'icon-btn pv-pgbtn', 'aria-label': 'Previous page', title: 'Previous page' }, icon('chevron-left'));
  const next = h('button', { type: 'button', class: 'icon-btn pv-pgbtn', 'aria-label': 'Next page', title: 'Next page' }, icon('chevron-right'));
  const label = h('span', { class: 'pv-pglabel', 'aria-live': 'polite' });
  const nav = h('div', { class: 'pv-pgnav material', role: 'group', 'aria-label': 'Pages', hidden: pages < 2 }, prev, label, next);
  const wrap = h('div', { class: 'pv-imgwrap pv-pagewrap' }, img);
  const media = h('div', { class: 'pv-media pv-pdf' }, wrap, nav);
  const el = h('div', { class: 'pv-kind-pdf' }, media);
  let boxes = new Map();
  let token = 0;
  let outlined = Promise.resolve();

  // words to outline on pages without OCR boxes
  const layer = textLayer(api);
  let marks = null;
  const wantLayer = Boolean(api.q) && (file.textStats || {}).content > 0;
  const marksP = wantLayer
    ? engine.getText(file.id, { col: 'content', q: api.q }).then((s) => { marks = marksByPage(s); return marks; }).catch(() => null)
    : Promise.resolve(null);

  function showOverlay(o) {
    const old = wrap.querySelector('.pv-boxes');
    if (old) old.remove();
    boxes = o.byMatch;
    wrap.appendChild(o.overlay);
  }

  /** Outline this page's marked words from its text layer; matches of the index point at the occurrence they start. */
  async function outline(n, mine) {
    await marksP;
    const list = (marks && marks.get(n)) || [];
    if (!list.length || api.dead() || mine !== token) return;
    const got = await layer.boxes(n, [...new Set(list.map((x) => x.word))]);
    if (!got || api.dead() || mine !== token) return;
    const items = [];
    for (const x of list) {
      const b = (got[x.word] || [])[x.nth] || (x.nth === 0 ? (got[x.word] || [])[0] : null);
      if (!b) continue;
      const last = items[items.length - 1];
      if (last && joins(last, x, b)) last.box = union(last.box, b); else items.push({ box: b, page: n, mark: { ...x } });
      items[items.length - 1].mark.charEnd = x.charEnd;
    }
    if (!items.length) return;
    const o = boxOverlay(api, items, n);
    const byMatch = new Map();
    for (const m of api.matches || []) {
      if (m.page !== n) continue;
      const it = items.find((x) => m.charStart != null && m.charStart < x.mark.charEnd && m.charStart >= x.mark.charStart)
        || items.find((x) => m.charStart != null && x.mark.charStart >= m.charStart) || items[0];
      byMatch.set(m, o.byMatch.get(it));
    }
    showOverlay({ overlay: o.overlay, byMatch });
  }

  async function setPage(n) {
    page = Math.max(1, Math.min(pages, n));
    label.textContent = `${fmt.count(page)} / ${fmt.count(pages)}`;
    prev.disabled = page <= 1;
    next.disabled = page >= pages;
    const mine = ++token;
    const old = url;
    media.classList.add('turning');
    let u = null;
    try { u = await engine.pageUrl(file.id, page, { width: api.large ? 2000 : 1200 }); } catch { u = null; }
    if (api.dead() || mine !== token) { if (u) { api.track(u); api.release(u); } return; }
    if (old) api.release(old);
    url = u ? api.track(u) : null;
    const o = boxOverlay(api, api.matches, page);
    showOverlay(o);
    img.alt = `Page ${page} of ${pages}`;
    media.classList.remove('turning');
    media.classList.toggle('no-image', !url);
    if (url) img.src = url; else img.removeAttribute('src');
    // the page shows at once; outlines from the text layer follow
    outlined = !o.byMatch.size && wantLayer ? outline(page, mine).catch(() => {}) : Promise.resolve();
  }
  img.addEventListener('error', () => media.classList.add('no-image'));
  img.addEventListener('load', () => {
    media.classList.remove('no-image');
    if (api.fit) api.fit(img.naturalWidth, img.naturalHeight, true);
  });
  if (api.quickLook && !api.large) { img.classList.add('zoomable'); img.addEventListener('click', () => api.quickLook()); }
  prev.addEventListener('click', () => setPage(page - 1));
  next.addEventListener('click', () => setPage(page + 1));
  await setPage(page);

  return {
    el,
    get page() { return page; },
    turn(dir) { if (page + dir < 1 || page + dir > pages) return false; setPage(page + dir); return true; },
    async jump(m) {
      if (!m || m.page == null) return false;
      if (m.page !== page) await setPage(m.page);
      await outlined;
      const b = boxes.get(m);
      if (b) pulse(b);
      return true;
    },
    destroy() { layer.destroy(); },
  };
}
