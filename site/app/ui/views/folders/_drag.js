// Dragging files onto folders (sidebar tree, folder tiles, crumbs). Owner: W4-FOLDERS-UI.
// A drop is a move plan like any other (engine.planOrganize → applyPlan: journaled, undoable). When the plan has nothing to
// decide it runs at once and the toast has Undo; a renamed or skipped file, a warning or a refused permission opens the preview.
import { h, icon } from '../../dom.js';
import { plural } from '../../format.js';
import { applyAndTrack, reportDone } from '../organize.js';
import { errorText, pushToast, quiet } from '../toasts.js';
import { dirOf, dropProblem, isCleanMove } from './_model.js';

const SPRING_MS = 700;                 // a closed folder opens under files held over it
const TYPE = 'application/x-sift-files';
let held = null;                       // {ids, places} while files of this page are being dragged

export const dragged = () => held;

/** Where files are, as [{rootId, rel}], without doubles. */
export function placesOf(hits) {
  const seen = new Map();
  for (const x of hits) if (x && typeof x.relPath === 'string') seen.set(`${x.rootId}:${dirOf(x.relPath)}`, { rootId: x.rootId, rel: dirOf(x.relPath) });
  return [...seen.values()];
}

/** Rows and tiles of `box` ([data-id][draggable]) can be dragged; a picked one brings the whole selection along. */
export function dragSource(ctx, box) {
  const { store, engine } = ctx;
  const onStart = (ev) => {
    const row = ev.target && ev.target.closest && ev.target.closest('[data-id][draggable="true"]');
    if (!row || !box.contains(row) || !ev.dataTransfer) return;
    if (!(engine.capabilities || {}).moveFiles || typeof engine.browseFolder !== 'function') { ev.preventDefault(); return; }
    const id = Number(row.dataset.id);
    const sel = store.get('selection') || new Set();
    const ids = sel.has(id) ? [...sel] : [id];
    const res = store.get('result');
    const hits = ((res && res.hits) || []).filter((x) => ids.includes(x.id));
    if (!hits.length) { ev.preventDefault(); return; }
    held = { ids: hits.map((x) => x.id), places: placesOf(hits) };
    ev.dataTransfer.effectAllowed = 'move';
    ev.dataTransfer.setData(TYPE, String(held.ids.length));
    const ghost = h('div', { class: 'drag-ghost', 'aria-hidden': 'true' }, icon(hits.length > 1 ? 'stack' : 'doc'), h('span', null, hits.length > 1 ? plural(hits.length, 'file') : hits[0].name));
    document.body.appendChild(ghost);
    try { ev.dataTransfer.setDragImage(ghost, -12, -8); } catch { /* the browser draws the row */ }
    setTimeout(() => ghost.remove(), 0);
    // after the browser took its picture of the page
    setTimeout(() => { if (held) document.body.classList.add('is-moving-files'); }, 0);
  };
  const onEnd = () => { held = null; document.body.classList.remove('is-moving-files'); };
  box.addEventListener('dragstart', onStart);
  document.addEventListener('dragend', onEnd, true);
  document.addEventListener('drop', onEnd);
  document.addEventListener('pointerdown', onEnd, true);       // a row that left the list while it was dragged ends without a word
  return () => { document.removeEventListener('pointerdown', onEnd, true); box.removeEventListener('dragstart', onStart); document.removeEventListener('dragend', onEnd, true); document.removeEventListener('drop', onEnd); onEnd(); };
}

/** Folders in `box` take files. targetOf(element) -> {el, rootId, rel, name, spring?()} | null. */
export function dropTargets(ctx, box, targetOf) {
  let over = null;                     // {el, ok}
  let timer = null;
  const leave = () => { clearTimeout(timer); timer = null; if (over) over.el.classList.remove('is-drop', 'is-nodrop'); over = null; };
  const problem = (t) => dropProblem(held.places, t, { across: Boolean((ctx.engine.capabilities || {}).nativeFolderDialog) });
  const onOver = (ev) => {
    if (!held) return;
    const t = targetOf(ev.target);
    if (!t) { leave(); return; }
    const why = over && over.el === t.el ? over.why : problem(t);
    if (!over || over.el !== t.el) {
      leave();
      over = { el: t.el, why };
      t.el.classList.add(why ? 'is-nodrop' : 'is-drop');
      if (t.spring) timer = setTimeout(t.spring, SPRING_MS);
    }
    ev.dataTransfer.dropEffect = why ? 'none' : 'move';
    if (!why) ev.preventDefault();
  };
  // the event may not say where the pointer went (relatedTarget is null at the edge of the window, and in some browsers always)
  const onLeave = (ev) => { const to = ev.relatedTarget || document.elementFromPoint(ev.clientX, ev.clientY); if (!to || !box.contains(to)) leave(); };
  const onDrop = (ev) => {
    const files = held;
    const t = files && targetOf(ev.target);
    leave();
    if (!t || problem(t)) return;
    ev.preventDefault();
    moveInto(ctx, files.ids, { rootId: t.rootId, rel: t.rel });
  };
  const onEnd = () => leave();
  box.addEventListener('dragenter', onOver);
  box.addEventListener('dragover', onOver);
  box.addEventListener('dragleave', onLeave);
  box.addEventListener('drop', onDrop);
  document.addEventListener('dragend', onEnd, true);
  return () => {
    leave();
    box.removeEventListener('dragenter', onOver); box.removeEventListener('dragover', onOver); box.removeEventListener('dragleave', onLeave); box.removeEventListener('drop', onDrop);
    document.removeEventListener('dragend', onEnd, true);
  };
}

/** Move files into a folder: at once when there is nothing to decide, else through the preview. Never rejects. */
export async function moveInto(ctx, ids, dest) {
  const { engine, store } = ctx;
  const req = { op: 'move', ids, dest, template: null };
  let plan = null;
  try {
    plan = await engine.planOrganize(req);
    if (!isCleanMove(plan)) { store.set({ popover: null, sheet: 'organize', sheetArgs: { plan, req } }); return null; }
    const b = await applyAndTrack(ctx, plan);
    reportDone(ctx, plan, b);
    return b;
  } catch (e) {
    if (quiet(e)) return null;
    // the browser asks for permission only on a click: the preview's button is that click
    if (plan && e && (e.code === 'E_PERMISSION' || e.code === 'E_PLAN_STALE')) {
      try { store.set({ popover: null, sheet: 'organize', sheetArgs: { plan: await engine.planOrganize(req), req } }); return null; } catch (e2) { e = e2; }
    }
    pushToast(store, errorText(e));
    return null;
  }
}
