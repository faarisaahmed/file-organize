// "Open with" (docs/SPEC.md §9.7): the menu of apps, used as a submenu of the file menu (views/contextmenu.js) and hanging from the
// arrow beside the inspector's Open button. The engine makes the list and the ids in it; the page never sees the path of an app.
// Mac: capability openWithList. Windows: only openWith, and the system's own dialog does the rest. The browser has neither.
import { h, icon, clear } from '../../dom.js';
import { pausePlaying, place, toast } from './_common.js';

export const OPEN_WITH_MAX = 100;            // as in mac/sift/rpc/openwith.py
const WAIT_MS = 120;                         // a list that comes this soon shows without a "Looking…" line before it

/** How the UI offers it for n files: 'list' (menu of apps), 'dialog' (the system's own) or null. */
export function openWithKind(caps, n = 1) {
  if (!caps || !caps.openWith || n < 1 || n > OPEN_WITH_MAX) return null;
  return caps.openWithList ? 'list' : n === 1 ? 'dialog' : null;
}

/** Arrow keys, Home, End and first letters in a menu: moves the focus and returns true when the key was one of them. */
export function moveInMenu(ev, el, list) {
  const n = list.length;
  if (!n) return false;
  const i = list.indexOf(document.activeElement);
  let to = -1;
  if (ev.key === 'ArrowDown') to = (i + 1) % n;
  else if (ev.key === 'ArrowUp') to = (Math.max(i, 0) - 1 + n) % n;
  else if (ev.key === 'Home' || ev.key === 'PageUp') to = 0;
  else if (ev.key === 'End' || ev.key === 'PageDown') to = n - 1;
  else if (ev.key.length === 1 && ev.key !== ' ' && !ev.metaKey && !ev.ctrlKey && !ev.altKey) {
    const c = ev.key.toLowerCase();          // first letter of an item, from the current one on
    for (let k = 1; k <= n && to < 0; k++) if (list[(i + k + n) % n].querySelector('.menu-text').textContent.toLowerCase().startsWith(c)) to = (i + k + n) % n;
  }
  if (to < 0) return false;
  ev.preventDefault();
  ev.stopPropagation();
  el.classList.add('by-keys');
  list[to].focus({ preventScroll: true });
  list[to].scrollIntoView({ block: 'nearest' });
  return true;
}
export const itemsOf = (el) => (el ? [...el.querySelectorAll('.menu-item')].filter((b) => !b.hidden && !b.disabled) : []);

const why = (e) => ((e && e.message && e.message !== e.code) ? e.message : 'That did not open.');

/** Go back to the system's default app for a type. */
export async function forget(ctx, ext) {
  try { await ctx.engine.forgetOpenWith(ext); toast(ctx, `The default app opens .${ext} files again.`); return true; } catch (e) { toast(ctx, why(e)); return false; }
}

/** Open files with an app of the list, or with 'other' (the system's dialog). Never rejects. */
export async function openWith(ctx, ids, app, { ext = null, always = false } = {}) {
  let r;
  try { r = await ctx.engine.openWith(ids, app, always ? { always: true } : undefined); } catch (e) { toast(ctx, why(e)); return; }
  if (!r || r.cancelled) return;
  pausePlaying(ids);
  if (r.remembered) toast(ctx, `Sift now opens .${ext} files with ${r.app}.`, { label: 'Undo', run: () => forget(ctx, ext) });
  else if (r.skipped) toast(ctx, `Opened ${ctx.fmt.plural(r.opened, 'file')}. ${ctx.fmt.count(r.skipped)} could not be opened: moved, deleted or not on this computer.`);
}

/**
 * The menu element for some files. `list` is the promise of openWithApps(ids); `done()` closes whatever it belongs to; `moved()`
 * is called when its size changed.
 * @returns {{el:HTMLElement, focus:() => void, close:() => void}}
 */
export function appMenu(ctx, ids, list, { done, moved = () => {} }) {
  const { engine } = ctx;
  const el = h('div', { class: 'menu ctx-menu ow-menu', role: 'menu', 'aria-label': 'Open with', tabindex: '-1' });
  let alive = true;
  let wantsFocus = false;
  const sep = () => h('div', { class: 'menu-sep', role: 'separator' });
  const line = (text) => h('div', { class: 'menu-label ow-note', role: 'status' }, text);
  const item = (props, text, ...more) => h('button', { type: 'button', role: 'menuitem', class: 'menu-item', tabindex: '-1', ...props },
    ...more, h('span', { class: 'menu-text' }, text));

  function fill(d) {
    let always = false;
    const pick = (app) => { done(); openWith(ctx, ids, app, { ext: d.ext, always }); };
    const row = (a) => {
      const b = item({ 'data-app': a.id, title: a.name, onclick: () => pick(a.id) }, a.name, h('span', { class: 'ow-icon', 'aria-hidden': 'true' }));
      if (a.default) b.appendChild(h('span', { class: 'ow-default' }, '(default)'));
      return b;
    };
    clear(el);
    const parts = [d.apps.filter((a) => a.default).map(row), d.apps.filter((a) => !a.default).map(row)];
    if (!d.apps.length) parts[0].push(line(ids.length > 1 ? 'No app opens all of these' : 'No app found for this file'));
    if (d.other) parts.push([item({ 'data-act': 'other', onclick: () => pick('other') }, 'Other…', h('span', { class: 'ow-icon', 'aria-hidden': 'true' }))]);
    const keep = [];
    if (d.ext && (d.apps.length || d.other)) {
      const check = h('span', { class: 'ow-icon', 'aria-hidden': 'true' });
      const box = item({ role: 'menuitemcheckbox', 'aria-checked': 'false', 'data-act': 'always', title: 'Then choose the app',
        onclick: () => { always = !always; box.setAttribute('aria-checked', String(always)); clear(check); if (always) check.appendChild(icon('check')); } },
      `Always use for .${d.ext} files`, check);
      keep.push(box);
    }
    if (d.always) keep.push(item({ 'data-act': 'forget', onclick: () => { done(); forget(ctx, d.ext); } }, `Stop always using ${d.always}`, h('span', { class: 'ow-icon', 'aria-hidden': 'true' })));
    parts.push(keep);
    parts.filter((p) => p.length).forEach((p, i) => { if (i) el.appendChild(sep()); el.append(...p); });
    if (d.apps.length) icons(d.apps);
  }
  async function icons(apps) {
    let got = {};
    try { got = (await engine.appIcons(apps.map((a) => a.id))) || {}; } catch { return; }
    if (!alive) return;
    for (const b of el.querySelectorAll('[data-app]')) {
      const src = got[b.dataset.app];
      if (src) b.querySelector('.ow-icon').replaceChildren(h('img', { src, alt: '', width: '16', height: '16', draggable: 'false' }));
    }
  }
  const focus = () => { const first = itemsOf(el)[0]; wantsFocus = !first; (first || el).focus({ preventScroll: true }); };
  const show = (fn) => { if (!alive) return; const had = wantsFocus || el.contains(document.activeElement); fn(); moved(); if (had) focus(); };

  el.appendChild(line('Looking for apps…'));
  list.then((d) => show(() => fill(d)), (e) => show(() => { clear(el); el.appendChild(line(why(e))); }));
  el.addEventListener('pointermove', (ev) => {
    el.classList.remove('by-keys');
    const b = ev.target.closest('.menu-item');
    if (b && b !== document.activeElement && !b.disabled) b.focus({ preventScroll: true });
  });
  el.addEventListener('contextmenu', (ev) => ev.preventDefault());
  return { el, focus, close: () => { alive = false; el.remove(); } };
}

/** The list for these files; resolves late rather than never, so a menu made after `soon` has its lines already. */
export function askApps(engine, ids) {
  const list = Promise.resolve().then(() => engine.openWithApps(ids));
  list.catch(() => {});
  return { list, soon: Promise.race([list.catch(() => {}), new Promise((r) => setTimeout(r, WAIT_MS))]) };
}

let open = null;
/** The menu under a button (the arrow beside Open). A second click closes it. */
export async function openWithMenu(ctx, anchor, ids) {
  if (open) { const was = open; was.close(); if (was.anchor === anchor) return; }
  const me = { anchor, close: () => { open = null; } };
  open = me;
  const { list, soon } = askApps(ctx.engine, ids);
  await soon;
  if (open !== me || !anchor.isConnected) { if (open === me) open = null; return; }
  const at = () => { if (anchor.isConnected) place(m.el, anchor.getBoundingClientRect(), { alignRight: true }); };
  const close = () => me.close();
  const m = appMenu(ctx, ids, list, { done: close, moved: () => at() });
  const onDown = (ev) => { if (!m.el.contains(ev.target) && !anchor.contains(ev.target)) close(); };
  me.close = () => {
    const back = m.el.contains(document.activeElement);
    open = null;
    m.close();
    anchor.setAttribute('aria-expanded', 'false');
    document.removeEventListener('mousedown', onDown, true);
    globalThis.removeEventListener('resize', close);
    globalThis.removeEventListener('blur', close);
    if (back && anchor.isConnected) anchor.focus({ preventScroll: true });
  };
  m.el.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' || ev.key === 'Tab') { ev.preventDefault(); ev.stopPropagation(); close(); } else moveInMenu(ev, m.el, itemsOf(m.el));
  });
  m.el.style.setProperty('--origin', 'top right');
  document.body.appendChild(m.el);
  anchor.setAttribute('aria-expanded', 'true');
  at();
  document.addEventListener('mousedown', onDown, true);
  globalThis.addEventListener('resize', close);
  globalThis.addEventListener('blur', close);
  m.focus();
}
