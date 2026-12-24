// The Folders section of the sidebar as a place to start from: the standard folders in Finder's order, then the other added
// folders. What is listed where (pure, for Node tests too), the icons, and the question before a standard folder is added.
// docs/progress/V2-PLACES.md. Owner: PLACES.
//   - The Mac app and the Windows program say where the standard folders are (engine.info.places). One that is not added yet is a
//     muted row; nothing reads it before the user presses Add. In the browser only added folders are listed.
//   - "More folders", the last row, keeps what is not shown: rows the user hid, and the standard folders that are not added as
//     long as MANY of them are missing. It is the one place to bring a row back.
import { h } from '../../dom.js';
import { relOf } from '../../../engine/core/folders.js';
import { THIS_COMPUTER, WINDOWS_PROGRAM } from '../../words.js';
import { errorText, popoverFrame, put, pushToast, quiet, showLayer } from '../toasts.js';
import { addedText } from '../welcome.js';
import { nodeKey, shownRoots } from './_model.js';

/** Standard folder -> icon, in Finder's order. Windows says Videos where the Mac says Movies. */
export const PLACE_ICONS = Object.freeze({ desktop: 'desktop', documents: 'documents', downloads: 'downloads', pictures: 'pictures', movies: 'movies', videos: 'movies', music: 'music' });
const ORDER = Object.keys(PLACE_ICONS);
/** From this many standard folders that are not added, they stay together in "More folders". */
export const MANY = 3;
const ASKING_MS = 700;

const placeId = (name) => { const k = String(name || '').trim().toLowerCase(); return Object.hasOwn(PLACE_ICONS, k) ? k : null; };
const isDrive = (r) => Boolean(r.removable) && (r.name === r.volumeName || /^\/(Volumes\/[^/]+|[A-Za-z]:)\/?$/.test(r.path || ''));

/** Which standard folder an added folder is: by its path where the engine knows the paths, by its name in the browser. */
export function placeOf(root, places) {
  if (!Array.isArray(places)) return placeId(root.name);
  const p = places.find((x) => root.path && relOf(x.path, root.path) === '');
  return p ? placeId(p.id) : null;
}
export const rootIcon = (root, places) => PLACE_ICONS[placeOf(root, places)] || (isDrive(root) ? 'drive' : 'folder');

/** The name of a row in the setting ui.sidebarHidden. Not the folder's number: numbers are used again. */
const folderId = (r) => `folder:${r.path || `${r.name}#${r.id}`}`;
const leftOut = (r, rel) => ((r.settings || {}).exclude || []).some((g) => g === rel || g === `${rel}/**`);

/**
 * {rows, more}: the rows of the section and those under "More folders". A row is
 * {hideId, name, icon, side} with rootId and rel (a folder that can be opened) or `missing: {id, name, path}` (not in Sift).
 * side: 'hide' | 'show' | null, what its menu offers. A standard folder inside an added one is that subfolder.
 */
export function sidebarPlaces(roots, places = null, hidden = []) {
  const list = shownRoots(roots);
  const off = new Set(hidden || []);
  const std = [];
  const seen = new Set();
  const folder = (r, rel, name, icon, hideId) => { seen.add(nodeKey(r.id, rel)); return { rootId: r.id, rel, name, icon, hideId }; };
  if (Array.isArray(places)) {
    for (const p of places) {
      const icon = PLACE_ICONS[p.id];
      if (!icon) continue;
      let best = null;
      for (const r of list) {
        const rel = r.path ? relOf(p.path, r.path) : null;
        if (rel !== null && (!best || rel.length < best.rel.length)) best = { r, rel };
      }
      const hideId = `place:${p.id}`;
      if (!best) std.push({ missing: p, name: p.name, icon, hideId });
      else if (!seen.has(nodeKey(best.r.id, best.rel)) && !(best.rel && leftOut(best.r, best.rel))) std.push(folder(best.r, best.rel, best.rel ? p.name : best.r.name, icon, hideId));
    }
  } else {
    for (const id of ORDER) for (const r of list) if (placeId(r.name) === id) std.push(folder(r, '', r.name, PLACE_ICONS[id], folderId(r)));
  }
  const others = list.filter((r) => !seen.has(nodeKey(r.id, ''))).map((r) => folder(r, '', r.name, rootIcon(r, places), folderId(r)));
  const many = std.filter((x) => x.missing).length >= MANY;
  const rows = [];
  const more = [];
  for (const x of [...std, ...others]) {
    const folded = Boolean(x.missing) && many;
    const away = off.has(x.hideId);
    (folded || away ? more : rows).push({ ...x, side: folded ? null : away ? 'show' : 'hide' });
  }
  return { rows, more };
}

/** `hidden` without the added folders that are gone, so one that is added again is listed again. */
export function stillHidden(hidden, before, now) {
  const left = new Set(shownRoots(now).map(folderId));
  const gone = new Set(shownRoots(before).map(folderId).filter((id) => !left.has(id)));
  return gone.size ? hidden.filter((id) => !gone.has(id)) : hidden;
}

/** One line on what Add does. */
export const addLine = (windows = WINDOWS_PROGRAM) => (windows
  ? `Sift reads the files in it where they are, on ${THIS_COMPUTER} only. Files that are only online are not downloaded.`
  : `Sift reads the files in it where they are, on ${THIS_COMPUTER} only. macOS may ask you to allow it.`);

/**
 * Renders popover 'addplace' (args: {id, name}) into `host`: the question before a standard folder is added. The folder goes the
 * usual way (engine.addRoot), with the usual question when it is very large. onAdded({rootId, rel}, id, waiting): it is in Sift now;
 * waiting: the question was still open, so the user expects the folder to open.
 */
export function bindAddPlace(ctx, host, { onAdded, onClose = () => {} }) {
  const { store, engine } = ctx;
  let unmount = null;
  const close = () => { if (!unmount) return; unmount(); unmount = null; onClose(); };
  const sync = () => {
    close();
    const p = store.get('popover');
    if (!p || p.kind !== 'addplace') return;
    const { id, name } = p.args;
    const status = h('p', { class: 'pop-status', role: 'status' });
    const add = h('button', { type: 'submit', class: 'btn primary', 'data-autofocus': '' }, 'Add');
    const frame = popoverFrame(ctx, { kind: 'addplace', label: `Add ${name} to Sift?`, className: 'add-place' });
    const form = h('form', { class: 'pop-form' }, h('h2', { class: 'pop-title' }, `Add ${name} to Sift?`), h('p', { class: 'pop-note' }, addLine()), status,
      h('div', { class: 'pop-actions' }, h('button', { type: 'button', class: 'btn', onclick: () => store.set({ popover: null }) }, 'Cancel'), add));
    const here = () => store.get('popover') === p;
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (add.disabled) return;
      add.disabled = true;
      status.className = 'pop-status';
      const slow = setTimeout(() => { status.textContent = WINDOWS_PROGRAM ? `Adding ${name}…` : `Adding ${name}… If macOS asks, choose Allow.`; }, ASKING_MS);
      let root = null;
      let place = null;
      try {
        root = await engine.addRoot({ source: 'path', path: `~/${name}` });
        place = { rootId: root.id, rel: '' };
      } catch (e) {
        const d = (e && e.details) || {};
        if (e && e.code === 'E_CONFLICT' && d.rootId != null) place = { rootId: d.rootId, rel: '' };      // it was added meanwhile
        else if (here()) { add.disabled = false; status.className = 'pop-status is-error'; status.textContent = quiet(e) ? '' : errorText(e); add.focus(); } else if (!quiet(e)) pushToast(store, errorText(e));
      } finally { clearTimeout(slow); }
      if (!place) return;
      const waiting = here();
      if (waiting) store.set({ popover: null });
      if (root && (root.state === 'needs_permission' || !waiting)) pushToast(store, addedText({ added: [root] }));
      onAdded(place, id, waiting);
    });
    put(frame.body, form);
    unmount = showLayer(host, frame, { anchor: p.anchor, popover: true });
  };
  const off = store.on('popover', sync);
  return () => { off(); close(); };
}
