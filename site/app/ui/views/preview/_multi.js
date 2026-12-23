// Several files selected (docs/V2-PLAN.md §3.5.8 "Multi-selection"). Owner: W2-PREVIEW.
// Three stacked thumbnails, "3 files · 1.2 MB · 2 documents, 1 presentation", common and partial tags and four big
// actions. Details come from getFile() for up to MAX_READ files; a larger selection is summed over those.

import { hitOf, summarise, splitTags } from './_inspector.js';
import { thumbBox, fillThumb, act, toast } from './_common.js';
import { BIN } from '../../words.js';

const MAX_READ = 200;
const MAX_TAGS = 12;

/** @returns {Promise<HTMLElement>} the pane's content for the selected ids. */
export async function renderMulti(ctx, ids, { onTags } = {}) {
  const { dom, engine, store, fmt } = ctx;
  const { h, icon } = dom;
  const caps = engine.capabilities || {};
  const files = (await Promise.all(ids.slice(0, MAX_READ).map((id) => engine.getFile(id).catch(() => hitOf(store, id))))).filter(Boolean);
  const s = summarise(files, ids.length, fmt);
  const partialRead = ids.length > files.length;
  const stack = h('div', { class: 'pv-stack', 'aria-hidden': 'true' }, files.slice(0, 3).reverse().map((f, i, a) =>
    h('div', { class: `pv-stack-item at-${a.length - 1 - i}` }, thumbBox(engine, f, 512, 'thumb thumb-l'))));
  requestAnimationFrame(() => { for (const b of stack.querySelectorAll('.thumb')) fillThumb(engine, b); });      // in the page by then
  const el = h('div', { class: 'pv-multi' }, stack,
    h('h2', { class: 'pv-title', id: 'pv-multi-title' }, s.title),
    h('p', { class: 'pv-multi-sum' }, `${partialRead ? 'More than ' : ''}${s.size}`, h('span', { class: 'sep', 'aria-hidden': 'true' }, '·'), s.kinds));

  const tags = splitTags(files);
  const set = (fn) => async () => {
    try { await fn(); } catch (e) { toast(ctx, `That didn't work: ${fmt.errorLabel(e && e.code)}`); return; }
    if (onTags) onTags();
  };
  if (tags.common.length || tags.partial.length) {
    el.appendChild(h('div', { class: 'pv-tags', role: 'group', 'aria-label': 'Tags' },
      tags.common.slice(0, MAX_TAGS).map((t) => h('span', { class: 'chip tag' }, t,
        h('button', { type: 'button', class: 'chip-x', 'aria-label': `Remove tag ${t} from all`, title: 'Remove from all', onclick: set(() => engine.untagFiles(ids, [t])) }, icon('x')))),
      tags.partial.slice(0, MAX_TAGS).map(([t, n]) => h('button', { type: 'button', class: 'chip partial', title: `On ${fmt.count(n)} of ${fmt.count(ids.length)}. Click to add it to all`, 'aria-label': `Add tag ${t} to all, now on ${n} of ${ids.length}`,
        onclick: set(() => engine.tagFiles(ids, [t])) }, t, h('span', { class: 'chip-count' }, fmt.count(n))))));
  }
  const big = (name, label, ic, run, cap, ok = true) => h('button', { type: 'button', class: ['pv-big', name === 'trash' && 'danger'], 'data-act': name, 'data-cap': cap, hidden: !ok, onclick: (ev) => run(ev.currentTarget) }, icon(ic), h('span', null, label));
  el.appendChild(h('div', { class: 'pv-bigs' },
    big('tag', 'Tag', 'tag', (b) => act(ctx, 'tag', ids, b)),
    big('rename', 'Rename…', 'pencil', (b) => act(ctx, 'rename', ids, b), 'renameFiles', caps.renameFiles),
    big('move', 'Move', 'folder', () => act(ctx, 'move', ids), 'moveFiles', caps.moveFiles),
    big('trash', caps.systemTrash ? `Move to ${BIN}` : 'Move to Sift Trash', 'trash', (b) => act(ctx, 'trash', ids, b), 'organize', caps.organize)));
  return el;
}
