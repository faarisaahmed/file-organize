// Preview: PDF and scanned PDF (docs/SPEC.md §3.6). Owner: P11.
// Page image pageUrl(id, n, {width:1200}) with ‹ n/N ›, opened at the first matching page; scanned pages get the
// OCR box outlines of matches on that page. Without pdfPageRender (or page count) it falls back to the reading view.

import { boxOverlay, pulse } from './image.js';
import * as doc from './doc.js';

/** First page worth showing: the first match with a page, else the hit reason's page, else 1. */
export function firstPage(matches, reason, pages) {
  const m = (matches || []).find((x) => x.page != null);
  const p = m ? m.page : reason && reason.page != null ? reason.page : 1;
  return Math.max(1, Math.min(pages || 1, p | 0 || 1));
}

export async function render(api) {
  const { h, engine, file, caps, fmt } = api;
  const pages = file.pages || 0;
  if (!caps.pdfPageRender || !pages) return doc.render(api);
  let page = firstPage(api.matches, file.reason, pages);
  let url = null;
  const img = h('img', { class: 'pv-page', alt: '', draggable: 'false' });
  const prev = h('button', { type: 'button', class: 'icon-btn pv-pgbtn', 'aria-label': 'Previous page' }, '‹');
  const next = h('button', { type: 'button', class: 'icon-btn pv-pgbtn', 'aria-label': 'Next page' }, '›');
  const label = h('span', { class: 'pv-pglabel', 'aria-live': 'polite' });
  const nav = h('div', { class: 'pv-pgnav', role: 'group', 'aria-label': 'Pages' }, prev, label, next);
  const wrap = h('div', { class: 'pv-imgwrap pv-pagewrap' }, img);
  const media = h('div', { class: 'pv-media pv-pdf' }, wrap);
  const el = h('div', { class: 'pv-kind-pdf' }, media, nav);
  let boxes = new Map();
  let token = 0;

  async function setPage(n) {
    page = Math.max(1, Math.min(pages, n));
    label.textContent = `${fmt.count(page)} / ${fmt.count(pages)}`;
    prev.disabled = page <= 1;
    next.disabled = page >= pages;
    const mine = ++token;
    const old = url;
    let u = null;
    try { u = await engine.pageUrl(file.id, page, { width: 1200 }); } catch { u = null; }
    if (api.dead() || mine !== token) { if (u) api.release(u); return; }
    if (old) api.release(old);
    url = u ? api.track(u) : null;
    const ov = wrap.querySelector('.pv-boxes');
    if (ov) ov.remove();
    const o = boxOverlay(api, api.matches, page);
    boxes = o.byMatch;
    wrap.appendChild(o.overlay);
    img.alt = `Page ${page} of ${pages}`;
    media.classList.toggle('no-image', !url);
    if (url) img.src = url; else img.removeAttribute('src');
  }
  img.addEventListener('error', () => media.classList.add('no-image'));
  img.addEventListener('load', () => media.classList.remove('no-image'));
  prev.addEventListener('click', () => setPage(page - 1));
  next.addEventListener('click', () => setPage(page + 1));
  await setPage(page);

  return {
    el,
    get page() { return page; },
    async jump(m) {
      if (!m || m.page == null) return false;
      if (m.page !== page) await setPage(m.page);
      const b = boxes.get(m);
      if (b) pulse(b);
      return true;
    },
  };
}
