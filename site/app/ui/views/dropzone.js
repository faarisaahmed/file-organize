// View 'dropzone' (docs/V2-PLAN.md §4.3): drop a folder anywhere on the window to add it. Owner: W2-FIRSTRUN.
// Files dragged from the desktop show a window-wide "Drop to add to Sift" overlay. The Welcome sheet has its own drop
// target, so this view stays out of its way; over any other sheet a drop does nothing (and never navigates away).
// Browser: folders and files from the DataTransfer (welcome.js sourcesFromDrop). Mac: engine.droppedPaths(), the real
// paths the app window recorded for the same drop.
import { applyCapabilities } from '../../engine/contract.js';
import { sourcesFromDrop, addSources, addedText } from './welcome.js';
import { act } from './preview/_common.js';

export const KEYS = [];

/** The overlay leaves when no dragover came for this long (a drag that ended outside the window sends nothing). */
const LOST_MS = 1200;

export function mount(ctx) {
  const { dom, store, engine, fmt } = ctx;
  const { h, icon } = dom;
  const root = dom.slot('dropzone');
  if (!root) return () => {};
  dom.clear(root);
  const text = h('p', { class: 'dzo-title' }, 'Drop to add to Sift');
  const overlay = h('div', { class: 'dzo', hidden: true, role: 'status' },
    h('div', { class: 'dzo-card material cont' }, h('span', { class: 'dzo-icon', 'aria-hidden': 'true' }, icon('folder-plus')), text,
      h('p', { class: 'dzo-sub' }, 'Your files stay where they are')));
  root.appendChild(overlay);

  let internal = false;                // a drag that began inside the page (selected text, a link)
  let lost = null;
  let busy = false;
  const caps = () => engine.capabilities || {};
  const mac = () => Boolean(caps().nativeFolderDialog);
  const hasFiles = (ev) => !internal && Boolean(ev.dataTransfer) && [...(ev.dataTransfer.types || [])].includes('Files');
  const free = () => !store.get('sheet') && !busy;
  const show = (on) => {
    clearTimeout(lost);
    if (on) lost = setTimeout(() => show(false), LOST_MS);
    if (overlay.hidden === !on) return;
    overlay.hidden = !on;
  };

  const onStart = () => { internal = true; };
  const onEnd = () => { internal = false; show(false); };
  const onOver = (ev) => {
    if (!hasFiles(ev) || store.get('sheet') === 'welcome') return;
    ev.preventDefault();
    const ok = free();
    ev.dataTransfer.dropEffect = ok ? 'copy' : 'none';
    show(ok);
  };
  const onLeave = (ev) => { if (!ev.relatedTarget) show(false); };        // left the window
  const onDrop = async (ev) => {
    if (!hasFiles(ev)) { internal = false; return; }
    if (store.get('sheet') === 'welcome') return;
    ev.preventDefault();
    show(false);
    if (!free()) return;
    busy = true;
    try {
      const sources = mac() ? await engine.droppedPaths() : await sourcesFromDrop(ev.dataTransfer, caps());
      if (sources && sources.length) {
        const said = addedText(await addSources(engine, sources));
        if (said) act(ctx, 'toast', said);
      } else act(ctx, 'toast', mac() ? 'Drop a folder to add it. Sift adds whole folders, not single files.' : 'Nothing to add there. Drop a folder to add it.');
    } catch (e) {
      if (!(e && (e.code === 'E_CANCELLED' || e.name === 'AbortError'))) act(ctx, 'toast', `Couldn't add the folder: ${fmt.errorLabel(e && e.code)}.`);
    }
    busy = false;
  };

  const on = [['dragstart', onStart], ['dragend', onEnd], ['dragenter', onOver], ['dragover', onOver], ['dragleave', onLeave], ['drop', onDrop]];
  for (const [type, fn] of on) document.addEventListener(type, fn);
  applyCapabilities(root, caps());
  return () => { for (const [type, fn] of on) document.removeEventListener(type, fn); clearTimeout(lost); dom.clear(root); };
}
