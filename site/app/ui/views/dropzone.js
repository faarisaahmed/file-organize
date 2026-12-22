// View 'dropzone' (docs/V2-PLAN.md §4.3): drop a folder anywhere on the window to add it. Owner: W2-FIRSTRUN.
// Files dragged from the desktop show a window-wide "Drop to add to Sift" overlay. The Welcome sheet has its own drop
// target, so this view stays out of its way; over any other sheet a drop does nothing (and never navigates away).
// Browser: folders and files from the DataTransfer (welcome.js sourcesFromDrop). Mac: engine.droppedPaths(), the real
// paths the app window recorded for the same drop.
import { applyCapabilities } from '../../engine/contract.js';
import { sourcesFromDrop, addSources, addedText, failedText, saidByDemo } from './welcome.js';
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

  let source = null;                   // where a drag that began inside the page (a card, a picture, a link) started
  let lost = null;
  let busy = false;
  const caps = () => engine.capabilities || {};
  const mac = () => Boolean(caps().nativeFolderDialog);
  const hasFiles = (ev) => !source && Boolean(ev.dataTransfer) && [...(ev.dataTransfer.types || [])].includes('Files');
  const free = () => !store.get('sheet') && !busy;
  const show = (on) => {
    clearTimeout(lost);
    if (on) lost = setTimeout(() => show(false), LOST_MS);
    if (overlay.hidden === !on) return;
    overlay.hidden = !on;
  };

  const onEnd = () => { source = null; show(false); };
  // dragend goes to the source; when a render took that out of the page meanwhile it never bubbles up to the document
  const onStart = (ev) => { source = ev.target; source.addEventListener('dragend', onEnd, { once: true }); };
  // No pointer events come during a drag, so a move without a button means that it is over, whatever was missed
  const onPointer = (ev) => { if (source && (ev.type === 'pointerdown' || !ev.buttons)) source = null; };
  const onOver = (ev) => {
    if (!hasFiles(ev) || store.get('sheet') === 'welcome') return;
    ev.preventDefault();
    const ok = free();
    ev.dataTransfer.dropEffect = ok ? 'copy' : 'none';
    show(ok);
  };
  const onLeave = (ev) => {
    if (ev.relatedTarget) return;
    show(false);                                                          // left the window
    if (source && !source.isConnected) source = null;                     // its dragend may never come
  };
  const onDrop = async (ev) => {
    if (!hasFiles(ev)) { source = null; return; }
    if (store.get('sheet') === 'welcome') return;
    ev.preventDefault();
    show(false);
    if (!free()) return;
    busy = true;
    try {
      const sources = mac() ? await engine.droppedPaths() : await sourcesFromDrop(ev.dataTransfer, caps());
      if (sources && sources.length) {
        const r = await addSources(engine, sources);
        for (const said of [failedText(r.failed), addedText(r)]) if (said) act(ctx, 'toast', said);
      } else act(ctx, 'toast', mac() ? 'Drop a folder to add it. Sift adds whole folders, not single files.' : 'Nothing to add there. Drop a folder to add it.');
    } catch (e) {
      if (!saidByDemo(engine, e) && !(e && (e.code === 'E_CANCELLED' || e.name === 'AbortError'))) act(ctx, 'toast', `Couldn't add the folder: ${fmt.errorLabel(e && e.code)}.`);
    }
    busy = false;
  };

  const on = [['dragstart', onStart], ['dragend', onEnd], ['dragenter', onOver], ['dragover', onOver], ['dragleave', onLeave], ['drop', onDrop],
    ['pointerdown', onPointer], ['pointermove', onPointer]];
  for (const [type, fn] of on) document.addEventListener(type, fn);
  applyCapabilities(root, caps());
  return () => { for (const [type, fn] of on) document.removeEventListener(type, fn); clearTimeout(lost); dom.clear(root); };
}
