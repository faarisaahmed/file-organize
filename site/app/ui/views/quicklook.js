// View 'quicklook': the full-size preview on Space (docs/V2-PLAN.md §3.5.9). Owner: W2-PREVIEW.
// Opens for the file in store `quicklook` (FileId|null; set by Space, the context menu, a click on a preview image)
// as a modal dialog: blurred scrim, a panel of at most 92 vw × 88 vh, a chrome bar (title, "3 of 23", Open, close)
// and the kind module of the inspector at the largest fit. ←/→ and ↑/↓ move through the results, Space or Esc
// closes (Esc goes through ui/app.js escape(), so layers above close first), K/J/L and [ ] work as in the preview.
// Focus stays inside and returns to where it was. It zooms out of the file's thumbnail (reduced motion: a fade).
// On the Mac Space keeps the native Quick Look (preview.js), so this view is only reached in the browser.

import { controller } from './preview/_search.js';
import { kindIcon, titleOf, openFile, isNarrow } from './preview/_common.js';
import { moduleFor, loadModule, openLabel, queryOf, whyMatches, hitOf } from './preview/_inspector.js';
import { kindTile } from '../kinds.js';

/** Keys are handled inside the dialog; Space itself is registered by the preview (list scope). */
export const KEYS = [];

const BAR_H = 44;
const MIN_W = 420;
const MIN_H = 240;
/** Modules that fill a reading panel instead of being fitted to a picture. */
const READING = new Set(['doc', 'code', 'sheet', 'archive', 'other']);

/**
 * Size of the stage for media of w × h pixels in a window: the largest fit within 92 vw × 88 vh (minus the bar).
 * Pictures are never enlarged beyond their pixels; pages (vector) are.
 */
export function stageSize(w, h, win, vector = false) {
  const maxW = Math.max(200, win.width * 0.92);
  const maxH = Math.max(160, win.height * 0.88 - BAR_H);
  let k = Math.min(maxW / w, maxH / h);
  if (!vector) k = Math.min(k, 1);
  if (!Number.isFinite(k) || k <= 0) k = 1;
  return { width: Math.round(Math.min(maxW, Math.max(MIN_W, w * k))), height: Math.round(Math.min(maxH, Math.max(MIN_H, h * k))) };
}

/** Neighbour of `id` in a list of ids, or null at the ends. */
export function neighbour(ids, id, dir) {
  const i = ids.indexOf(id);
  return i < 0 ? null : ids[i + dir] ?? null;
}

const reduced = () => Boolean(globalThis.matchMedia && globalThis.matchMedia('(prefers-reduced-motion: reduce)').matches);

export function mount(ctx) {
  const { dom, store, engine, fmt } = ctx;
  const { h, icon } = dom;
  const root = dom.slot('quicklook');
  if (!root) return () => {};
  const caps = engine.capabilities || {};
  const info = engine.info || {};
  const ctl = controller(ctx);
  let token = 0;
  let ui = null;                 // {scrim, panel, stage, title, count, prev, next, open, tile}
  let urls = new Set();
  let view = null;
  let file = null;
  let current = null;
  let returnTo = null;
  let refit = null;
  let entered = false;
  let found = [];                // matches of the file, for [ and ]
  let at = -1;

  function release() {
    if (view && view.destroy) { try { view.destroy(); } catch { /* ignore */ } }
    if (ui) for (const m of ui.stage.querySelectorAll('audio, video')) { try { m.pause(); } catch { /* ignore */ } }
    view = null;
    for (const u of urls) Promise.resolve(engine.releaseUrl(u)).catch(() => {});
    urls = new Set();
  }

  /** The files ←/→ move through: the results, else Home's lists, else only this file. */
  function ids() {
    const res = store.get('result');
    const list = ((res && res.hits) || []).map((x) => x.id);
    if (list.includes(current)) return list;
    const home = store.get('home') || {};
    for (const v of Object.values(home)) {
      if (Array.isArray(v) && v.some((x) => x && x.id === current && x.name)) return v.map((x) => x.id);
    }
    return [current];
  }

  function build() {
    const btn = (cls, label, ic, run, title = label) => h('button', { type: 'button', class: `icon-btn ${cls}`, 'aria-label': label, title, onclick: run }, icon(ic));
    const title = h('h2', { class: 'ql-title', id: 'ql-title' });
    const tile = h('span', { class: 'ql-tile', 'aria-hidden': 'true' });
    const count = h('span', { class: 'ql-count', 'aria-live': 'polite' });
    const prev = btn('ql-prev', 'Previous file', 'chevron-left', () => go(-1), 'Previous (←)');
    const next = btn('ql-next', 'Next file', 'chevron-right', () => go(1), 'Next (→)');
    const open = h('button', { type: 'button', class: 'btn sm ql-open', onclick: () => file && openFile(ctx, file.id, file).catch(() => {}) }, 'Open');
    const close = btn('ql-close', 'Close Quick Look', 'x', () => store.set({ quicklook: null }), 'Close (Space)');
    const nav = h('div', { class: 'ql-nav', role: 'group', 'aria-label': 'Files' }, prev, count, next);
    const stage = h('div', { class: 'ql-stage pv-scrollbox' });
    const panel = h('div', { class: 'ql-panel', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'ql-title', tabindex: '-1' },
      h('header', { class: 'ql-bar' }, tile, title, nav, open, close), stage);
    // guards around the content: whatever the browser puts in the Tab order (it adds scroll areas of its own), Tab
    // past the last element comes back to the first, and the other way round
    const guard = (last) => h('span', { class: 'ql-guard', tabindex: '0', 'aria-hidden': 'true', onfocus: () => { const l = focusables(); const el = l[last ? l.length - 1 : 0]; (el || panel).focus(); } });
    panel.prepend(guard(true));
    panel.append(guard(false));
    const scrim = h('div', { class: 'ql' }, panel);
    scrim.addEventListener('mousedown', (ev) => { if (ev.target === scrim) { ev.preventDefault(); store.set({ quicklook: null }); } });
    scrim.addEventListener('keydown', onKey);
    return { scrim, panel, stage, title, count, prev, next, nav, open, tile };
  }

  // ------------------------------------------------------------------ open, move, close
  function open(id) {
    const a = document.activeElement;
    returnTo = a && a !== document.body ? a : null;
    dom.clear(root);
    ui = build();
    entered = false;
    root.appendChild(ui.scrim);
    ui.panel.focus({ preventScroll: true });
    document.body.classList.add('ql-open-now');
    show(id);
  }

  function close() {
    token++;
    release();
    const old = ui;
    ui = null; file = null; current = null; refit = null;
    document.body.classList.remove('ql-open-now');
    if (!old) return;
    // out of the accessibility tree and the tab order at once; the fade is only visual
    old.panel.removeAttribute('role');
    old.panel.removeAttribute('aria-modal');
    old.scrim.setAttribute('aria-hidden', 'true');
    old.scrim.inert = true;
    old.scrim.classList.add('closing');
    setTimeout(() => old.scrim.remove(), reduced() ? 0 : 160);
    let back = returnTo && returnTo.isConnected && returnTo.getClientRects().length ? returnTo : document.getElementById('results-list');
    returnTo = null;
    if (back) back.focus({ preventScroll: true });
  }

  function go(dir) {
    const list = ids();
    const id = neighbour(list, current, dir);
    if (id == null) return;
    const patch = { quicklook: id, selection: new Set([id]) };
    // a narrow window shows the preview as a slide-over: do not leave one behind that was not open before
    if (!isNarrow() || store.get('previewId') != null) patch.previewId = id;
    store.set(patch);
    if (dir > 0 && list.indexOf(id) >= list.length - 5) { try { Promise.resolve(ctl.loadMore()).then(counter, () => {}); } catch { /* no more */ } }
  }

  function counter() {
    if (!ui) return;
    const list = ids();
    const i = list.indexOf(current);
    const res = store.get('result');
    const total = res && (res.hits || []).some((x) => x.id === current) ? Math.max(Number(res.total) || 0, list.length) : list.length;
    ui.count.textContent = `${fmt.count(i + 1)} of ${fmt.count(total)}`;
    ui.nav.hidden = total < 2;
    ui.prev.disabled = i <= 0;
    ui.next.disabled = i < 0 || i >= list.length - 1;
  }

  /** Give the stage the size of the media (kept on window resize). */
  function fitter(my) {
    return (w, hh, vector) => {
      if (my !== token || !ui || !(w > 0) || !(hh > 0)) return;
      refit = () => {
        const s = stageSize(w, hh, { width: innerWidth, height: innerHeight }, vector);
        ui.stage.style.width = `${s.width}px`;
        ui.stage.style.height = `${s.height}px`;
      };
      refit();
    };
  }

  /** Zoom from the file's thumbnail (or the preview's picture) the first time the panel shows. */
  function enter(id) {
    if (entered || !ui) return;
    entered = true;
    ui.panel.classList.add('ready');
    if (typeof ui.panel.animate !== 'function') return;
    const css = getComputedStyle(document.documentElement);
    if (reduced()) { ui.panel.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 120 }); return; }
    const src = document.querySelector(`#results-list [role="option"][data-id="${Number(id)}"] .thumb`) || document.querySelector('#view-preview .pv-mediaslot img');
    const a = src && src.getBoundingClientRect();
    const b = ui.panel.getBoundingClientRect();
    let from = 'translateY(8px) scale(.96)';
    if (a && a.width && b.width && a.bottom > 0 && a.top < innerHeight) {
      const k = Math.max(0.05, Math.min(1, Math.max(a.width / b.width, a.height / b.height)));
      from = `translate(${(a.left + a.width / 2 - b.left - b.width / 2).toFixed(1)}px, ${(a.top + a.height / 2 - b.top - b.height / 2).toFixed(1)}px) scale(${k.toFixed(4)})`;
    }
    const frames = [{ transform: from, opacity: 0 }, { opacity: 1, offset: 0.3 }, { transform: 'none', opacity: 1 }];
    const duration = parseFloat(css.getPropertyValue('--dur-3')) || 340;
    try { ui.panel.animate(frames, { duration, easing: css.getPropertyValue('--ease-spring').trim() || 'ease-out' }); } catch { ui.panel.animate(frames, { duration, easing: 'cubic-bezier(.2,.9,.25,1.04)' }); }
  }

  async function show(id) {
    const my = ++token;
    release();
    refit = null;
    current = id;
    const hit = hitOf(store, id);
    if (hit) heading(hit);
    counter();
    let f;
    let matches = [];
    const q = queryOf(store);
    try {
      [f, matches] = await Promise.all([engine.getFile(id), whyMatches(engine, store, id, q)]);
    } catch (e) {
      if (my !== token || !ui) return;
      ui.panel.dataset.kind = 'other';
      ui.stage.style.width = ''; ui.stage.style.height = '';
      dom.clear(ui.stage);
      ui.stage.appendChild(h('p', { class: 'ql-msg' }, e && e.code === 'E_NOT_FOUND' ? 'This file is no longer in the index.' : `Couldn't load this file: ${fmt.errorLabel(e && e.code)}.`));
      enter(id);
      return;
    }
    if (my !== token || !ui) return;
    file = f;
    found = matches; at = -1;
    heading(f);
    const name = moduleFor(f);
    const fit = fitter(my);
    ui.panel.dataset.kind = name;
    ui.panel.classList.toggle('reading', READING.has(name));
    ui.stage.style.width = ''; ui.stage.style.height = '';
    if ((name === 'image' || name === 'video') && f.width && f.height) fit(f.width, f.height);
    dom.clear(ui.stage);
    ui.stage.appendChild(h('div', { class: 'pv-loading ql-loading', 'aria-hidden': 'true' }));
    ui.stage.scrollTop = 0;
    enter(id);
    try {
      const mod = await loadModule(name);
      if (my !== token) return;
      const v = await mod.render({
        ctx, engine, dom, h, icon, fmt, caps, info, file: f, matches, q, kindTile, kindIcon: (k) => kindIcon(k), large: true, fit,
        track: (u) => { if (u) urls.add(u); return u; },
        release: (u) => { if (u && urls.delete(u)) Promise.resolve(engine.releaseUrl(u)).catch(() => {}); },
        dead: () => my !== token,
      });
      if (my !== token || !ui) { if (v && v.destroy) v.destroy(); return; }
      view = v;
      dom.clear(ui.stage);
      ui.stage.appendChild(v.el);
    } catch (e) {
      if (my !== token || !ui) return;
      console.warn(e);
      dom.clear(ui.stage);
      ui.stage.appendChild(h('p', { class: 'ql-msg' }, `The preview couldn't be shown: ${fmt.errorLabel(e && e.code)}.`));
    }
  }

  function heading(f) {
    ui.title.textContent = titleOf(f);
    ui.title.title = f.name || '';
    ui.tile.replaceChildren(kindTile(f, 16));
    const o = openLabel(f, caps);
    ui.open.textContent = o.label;
    ui.open.title = o.title;
  }

  /** [ and ]: the next marked place in the text, else the next match (a box, a page, a moment). */
  function step(dir) {
    if (!view) return false;
    if (view.step && view.step(dir)) return true;
    if (!found.length || !view.jump) return false;
    at = at < 0 ? (dir > 0 ? 0 : found.length - 1) : (at + dir + found.length) % found.length;
    Promise.resolve(view.jump(found[at])).catch(() => {});
    return true;
  }

  // ------------------------------------------------------------------ keys
  function focusables() {
    return [...ui.panel.querySelectorAll('button, a[href], input, select, textarea, summary, video[controls], [tabindex]')]
      .filter((el) => !el.disabled && el.tabIndex >= 0 && !el.classList.contains('ql-guard')
        && (el.checkVisibility ? el.checkVisibility() : el.getClientRects().length));       // not what a closed <details> hides
  }
  function onKey(ev) {
    if (!ui || ev.isComposing) return;
    if (ev.key === 'Escape') return;                       // ui/app.js closes the topmost layer
    if (ev.key === 'Tab') {
      const list = focusables();
      if (!list.length) { ev.preventDefault(); return; }
      const i = list.indexOf(document.activeElement);
      const out = ev.shiftKey ? i === 0 || document.activeElement === ui.panel : i === list.length - 1;
      if (out) { ev.preventDefault(); list[ev.shiftKey ? list.length - 1 : 0].focus(); }
      ev.stopPropagation();
      return;
    }
    ev.stopPropagation();                                  // the app's shortcuts rest while the dialog is open
    if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
    const t = ev.target;
    const own = t.closest && t.closest('video, [role="slider"], input, textarea, select');
    const activates = own || (t.closest && t.closest('button, summary, a'));
    const m = view && view.media ? view.media() : null;
    let done = true;
    switch (ev.key) {
      case ' ': if (activates) return; store.set({ quicklook: null }); break;
      case 'ArrowLeft': case 'ArrowUp': if (own) return; go(-1); break;
      case 'ArrowRight': case 'ArrowDown': if (own) return; go(1); break;
      case 'PageDown': case 'PageUp': {
        const dir = ev.key === 'PageDown' ? 1 : -1;
        if (view && view.turn) view.turn(dir); else ui.stage.scrollBy({ top: dir * ui.stage.clientHeight * 0.85 });
        break;
      }
      case '[': case ']': done = step(ev.key === ']' ? 1 : -1); break;
      case 'k': case 'K': if (!m) return; if (m.paused) { const p = m.play(); if (p && p.catch) p.catch(() => {}); } else m.pause(); break;
      case 'j': case 'J': case 'l': case 'L':
        if (!m) return;
        try { m.currentTime = Math.max(0, Math.min(m.duration || Infinity, m.currentTime + (/l/i.test(ev.key) ? 5 : -5))); } catch { /* ignore */ }
        break;
      default: return;
    }
    if (done) ev.preventDefault();
  }

  const onResize = () => { if (refit && ui) refit(); };
  globalThis.addEventListener('resize', onResize);
  const offs = [
    store.on('quicklook', (id) => {
      if (id == null) close();
      else if (!ui) open(id);
      else if (id !== current) show(id);
    }),
    store.on('result', () => counter()),
  ];
  if (store.get('quicklook') != null) open(store.get('quicklook'));

  return () => {
    offs.forEach((f) => f());
    globalThis.removeEventListener('resize', onResize);
    close();
    dom.clear(root);
  };
}
