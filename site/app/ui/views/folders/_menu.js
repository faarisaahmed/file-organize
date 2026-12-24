// What can be done with a folder: its ⋯ and right-click menu, making a folder in it, leaving it out. Owner: W4-FOLDERS-UI.
import { h } from '../../dom.js';
import { menu, copyText } from '../preview/_common.js';
import { controller } from '../preview/_search.js';
import { errorText, popoverFrame, put, pushToast, quiet, showLayer } from '../toasts.js';
import { FILE_MANAGER, WINDOWS_PROGRAM, shownPath } from '../../words.js';
import { lastOf } from './_model.js';

/** The path of a folder inside an added folder, as this computer writes it (Copy path). */
export const folderPath = (root, rel, windows = WINDOWS_PROGRAM) => shownPath(rel ? `${root.path.replace(/\/$/, '')}/${rel}` : root.path, windows);

/** Open a folder and say so when it cannot be shown. */
export function openPlace(ctx, place, opts) {
  return controller(ctx).openFolder(place, opts).catch((e) => { if (!quiet(e)) pushToast(ctx.store, e && e.code === 'E_NOT_FOUND' ? 'That folder isn’t there now.' : errorText(e)); return null; });
}

const canOrganize = (ctx) => Boolean((ctx.engine.capabilities || {}).organize && typeof ctx.engine.createFolder === 'function');

/** The rule that leaves a folder out, as the engines write it (engine/web/scan.js excludeGlob). */
export const skipRule = (rel) => (rel.includes('/') ? rel : `${rel}/**`);

async function skipFolder(ctx, place) {
  const { engine, store } = ctx;
  const root = (store.get('roots') || []).find((r) => r.id === place.rootId);
  const old = ((root && root.settings) || {}).exclude || [];
  const set = async (exclude) => { try { await engine.setRootSettings(place.rootId, { exclude }); return true; } catch (e) { if (!quiet(e)) pushToast(store, errorText(e)); return false; } };
  if (!(await set([...new Set([...old, skipRule(place.rel)])]))) return;
  const f = store.get('folder');
  if (f && f.rootId === place.rootId && (f.rel === place.rel || f.rel.startsWith(`${place.rel}/`))) openPlace(ctx, { rootId: place.rootId, rel: place.rel.split('/').slice(0, -1).join('/') });
  pushToast(store, `Sift leaves out “${lastOf(place.rel)}” from now on. The files stay where they are.`, { label: 'Undo', run: () => set(old) });
}

/**
 * place: {rootId, rel, name}. here: the folder is the one on screen (its own "Open" is left out). modes: also offer "This
 * folder" and "All inside" (place.deep says which is on), for a path bar without room for that control. side: {label, run}, the
 * sidebar's own last entry (hide or show the row). back: puts the focus back (menu()). onOpen: a folder is opened from here.
 */
export function folderMenu(ctx, place, anchor, { here = false, modes = false, alignRight = false, side = null, back, onOpen = () => {} } = {}) {
  const { engine, store, actions } = ctx;
  const caps = engine.capabilities || {};
  const root = (store.get('roots') || []).find((r) => r.id === place.rootId) || {};
  const top = !place.rel;
  const mode = (deep) => () => controller(ctx).setFolderDeep(deep);
  return menu(anchor, [
    { label: 'Files in this folder', checked: !place.deep, hidden: !modes, run: mode(false) },
    { label: 'All files inside', checked: Boolean(place.deep), hidden: !modes, run: mode(true) },
    ...(modes ? ['sep'] : []),
    { label: 'Open', icon: 'folder', hidden: here, run: () => { openPlace(ctx, place); onOpen(); } },
    { label: 'Show all files inside', icon: 'stack', hidden: here, run: () => { openPlace(ctx, { ...place, deep: true }); onOpen(); } },
    { label: `Show in ${FILE_MANAGER}`, icon: 'reveal', hidden: !caps.revealInFileManager || root.state === 'offline', run: () => Promise.resolve(engine.reveal({ rootId: place.rootId, rel: place.rel || '' })).catch((e) => { if (!quiet(e)) pushToast(store, errorText(e)); }) },
    { label: 'New folder…', icon: 'folder-plus', hidden: !canOrganize(ctx), key: here ? 'N' : '', run: () => askNewFolder(ctx, place, anchor, back) },
    { label: 'Auto-sort…', icon: 'sparkle', hidden: !canOrganize(ctx), run: () => actions.openSheet('rules', {}) },
    'sep',
    { label: 'Check for changes', icon: 'undo', hidden: !top || root.state === 'scanning' || root.kind === 'snapshot', run: () => Promise.resolve(engine.rescan(place.rootId)).catch((e) => { if (!quiet(e)) pushToast(store, errorText(e)); }) },
    { label: 'What is skipped…', icon: 'filter', hidden: !top || typeof engine.rootSkipSummary !== 'function', run: () => actions.openSheet('skips', { rootId: place.rootId }) },
    { label: 'Folder settings…', icon: 'gear', hidden: !top, run: () => actions.openSheet('settings', { section: 'sources' }) },
    { label: 'Copy path', icon: 'copy', hidden: !caps.revealInFileManager || !root.path, run: async () => { if (await copyText(folderPath(root, place.rel))) pushToast(store, 'Path copied'); } },
    { label: 'Leave this folder out…', icon: 'x', hidden: top, run: () => skipFolder(ctx, place) },
    ...(side ? ['sep', side] : []),
  ], { label: `Folder ${place.name}`, alignRight, back });
}

/** The engine makes it (journaled, with Undo); its name may get a number. Resolves {rootId, rel, name} or null. */
export async function makeFolder(ctx, place, name, { say = true } = {}) {
  const f = await ctx.engine.createFolder(place.rootId, place.rel, name);
  if (say) pushToast(ctx.store, `Made the folder “${f.name}”`, { label: 'Undo', run: () => ctx.actions.undoBatch(f.batchId) });
  return f;
}

let onMade = () => {};
/** The folder view shows the new folder (views/folders.js). */
export function whenMade(fn) { onMade = fn; return () => { if (onMade === fn) onMade = () => {}; }; }

/** The name field for a new folder in `place`, next to `anchor`. back: puts the focus back when what had it is gone by then. */
export function askNewFolder(ctx, place, anchor, back = null) {
  if (!canOrganize(ctx)) return;
  const r = anchor && anchor.isConnected ? anchor.getBoundingClientRect() : null;
  ctx.store.set({ popover: { kind: 'newfolder', anchor: r && r.width ? r : null, args: { rootId: place.rootId, rel: place.rel || '', name: place.name, back } } });
}

/** Renders popover 'newfolder' into `host`. */
export function bindNewFolder(ctx, host) {
  const { store } = ctx;
  let unmount = null;
  let back = null;
  const close = () => {
    if (!unmount) return;
    unmount();
    unmount = null;
    if (back && document.activeElement === document.body) back();
  };
  const sync = () => {
    close();
    const p = store.get('popover');
    if (!p || p.kind !== 'newfolder') return;
    const place = p.args;
    back = place.back;
    const input = h('input', { type: 'text', class: 'field', maxlength: '255', 'data-autofocus': '', 'aria-label': 'Name of the new folder', placeholder: 'Folder name', autocomplete: 'off', spellcheck: 'false' });
    const status = h('p', { class: 'pop-status is-error', role: 'status' });
    const make = h('button', { type: 'submit', class: 'btn primary', disabled: true }, 'Create');
    const frame = popoverFrame(ctx, { kind: 'newfolder', label: 'New folder' });
    const form = h('form', { class: 'pop-form' }, h('h2', { class: 'pop-title' }, `New folder in “${place.name}”`), input, status,
      h('div', { class: 'pop-actions' }, h('button', { type: 'button', class: 'btn', onclick: () => store.set({ popover: null }) }, 'Cancel'), make));
    input.addEventListener('input', () => { make.disabled = !input.value.trim(); status.textContent = ''; });
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (make.disabled) return;
      make.disabled = true; input.disabled = true;
      try {
        const f = await makeFolder(ctx, place, input.value.trim());
        if (store.get('popover') === p) store.set({ popover: null });
        onMade(f);
      } catch (e) {
        make.disabled = false; input.disabled = false;
        if (!quiet(e)) status.textContent = errorText(e);
        input.focus();
      }
    });
    put(frame.body, form);
    unmount = showLayer(host, frame, { anchor: p.anchor, popover: true });
  };
  const off = store.on('popover', sync);
  return () => { off(); close(); };
}
