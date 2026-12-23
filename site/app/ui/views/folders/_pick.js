// Choosing a folder: suggested destinations, the folder tree and "New folder", for the Move sheet and the rule editor.
// Owner: W4-FOLDERS-UI.
import { h, icon } from '../../dom.js';
import { errorText, quiet } from '../toasts.js';
import { makeFolder } from './_menu.js';
import { dropProblem, nodeKey, placeWords, samePlace, shownRoots } from './_model.js';
import { folderTree } from './_tree.js';

const SUGGESTED = 4;

/**
 * opts: value {rootId, rel}|null, ids (for suggestions), places (where those files are now), rootIds (only these added
 * folders; null = all), onChange(place), allowNew. Returns {el, value(), pathText(), destroy()}.
 */
export function folderPicker(ctx, { value = null, ids = null, places = [], rootIds = null, onChange = () => {}, allowNew = true } = {}) {
  const { engine, store } = ctx;
  let chosen = value;
  let dead = false;
  const across = Boolean((engine.capabilities || {}).nativeFolderDialog);
  const roots = () => shownRoots(store.get('roots')).filter((r) => !rootIds || rootIds.includes(r.id));
  const sugg = h('div', { class: 'fp-sugg', role: 'group', 'aria-label': 'Suggested folders', hidden: true });
  const status = h('p', { class: 'fp-status', role: 'status' });

  const blocked = (n) => (places.length && dropProblem(places, n, { across }) === 'here' ? 'The files are in this folder now' : null);
  const tree = folderTree(ctx, { label: 'Folders', className: 'is-pick', selectable: true, roots, current: () => chosen, blocked, onPick: (n) => choose({ rootId: n.rootId, rel: n.rel }) });

  function choose(p) {
    chosen = p;
    status.textContent = '';
    paint();
    onChange(p);
  }
  function paint() {
    tree.paint();
    for (const b of sugg.querySelectorAll('.fp-chip')) b.setAttribute('aria-pressed', String(Boolean(chosen) && b.dataset.key === nodeKey(chosen.rootId, chosen.rel)));
    if (newBtn) newBtn.disabled = !chosen;
  }

  // ---------------------------------------------------------------- new folder, named in place
  const canMake = allowNew && (engine.capabilities || {}).organize && typeof engine.createFolder === 'function';
  const newBtn = canMake ? h('button', { type: 'button', class: 'btn sm fp-new' }, icon('folder-plus'), 'New folder') : null;
  const input = h('input', { type: 'text', class: 'field fp-name', maxlength: '255', 'aria-label': 'Name of the new folder', placeholder: 'Folder name', autocomplete: 'off', spellcheck: 'false' });
  const ok = h('button', { type: 'button', class: 'btn sm' }, 'Create');
  const line = h('div', { class: 'fp-newline', hidden: true }, input, ok);
  const naming = (on) => { line.hidden = !on; if (newBtn) newBtn.hidden = on; if (on) { input.value = ''; input.focus(); } };
  const make = async () => {
    const name = input.value.trim();
    if (!name || ok.disabled) return;
    ok.disabled = true;
    try {
      const f = await makeFolder(ctx, chosen, name, { say: false });
      if (dead) return;
      naming(false);
      await tree.added(f.rootId, f.rel);
      choose({ rootId: f.rootId, rel: f.rel });
      status.textContent = `Made “${f.name}”.`;
    } catch (e) { if (!dead && !quiet(e)) status.textContent = errorText(e); } finally { ok.disabled = false; }
  };
  if (newBtn) newBtn.addEventListener('click', () => naming(true));
  ok.addEventListener('click', make);
  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') { ev.preventDefault(); ev.stopPropagation(); make(); }
    if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); naming(false); newBtn.focus(); }
  });

  async function suggest() {
    if (!ids || typeof engine.suggestDestinations !== 'function') return;
    let list = [];
    try { list = await engine.suggestDestinations(ids, { limit: SUGGESTED }); } catch { return; }       // only a help
    list = list.filter((d) => !blocked(d) && (!rootIds || rootIds.includes(d.rootId)));
    if (dead || !list.length) return;
    sugg.append(h('p', { class: 'side-label fp-label' }, 'Suggested'), ...list.map((d) => {
      const b = h('button', { type: 'button', class: 'fp-chip', 'aria-pressed': 'false', 'data-key': nodeKey(d.rootId, d.rel), title: placeWords(d, store.get('roots')) || d.name },
        icon('folder'), h('span', { class: 'fp-chip-text' }, h('span', { class: 'fp-chip-name' }, d.name), d.reason ? h('span', { class: 'fp-chip-why' }, d.reason) : null));
      b.addEventListener('click', () => { choose({ rootId: d.rootId, rel: d.rel }); tree.reveal(d.rootId, d.rel).then(paint); });
      return b;
    }));
    sugg.hidden = false;
    paint();
  }

  const el = h('div', { class: 'fp' }, sugg, h('div', { class: 'fp-tree' }, tree.el), newBtn ? h('div', { class: 'fp-foot' }, newBtn, line) : null, status);
  (async () => {
    await tree.openFirst();
    if (chosen && chosen.rel) await tree.reveal(chosen.rootId, chosen.rel);
    paint();
  })();
  suggest();
  paint();
  return {
    el,
    value: () => chosen,
    pathText: () => (chosen ? placeWords(chosen, store.get('roots')) : null),
    is: (p) => samePlace(chosen, p),
    destroy() { dead = true; tree.destroy(); },
  };
}
