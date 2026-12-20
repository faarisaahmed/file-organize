// View 'shortcuts' (docs/SPEC.md §3.8 "Shortcuts (?)", §3.10): the keyboard table plus a short list of search tips.
// Owner: P12. ⌘ is shown as Ctrl and ⌥ as Alt outside macOS (keys.isMac).
import { put, bind, sheetFrame, bindSheet, typingIn } from './toasts.js';

export const KEYS = [{ combo: '?', scope: 'global', label: 'Shortcuts' }];

/** §3.10, grouped for reading. Each key: tokens ('Mod' → ⌘/Ctrl, 'Alt' → ⌥/Alt). */
export const TABLE = [
  ['Search', [
    [[['Mod', 'K'], ['/']], 'Focus the search field'],
    [[['Esc']], 'Clear the search, close a sheet or the preview'],
    [[['↓'], ['↑']], 'Move through results'],
    [[['Mod', '['], ['Mod', ']']], 'Back / forward through searches'],
    [[['F']], 'More filters…'],
    [[['G']], 'List or grid'],
    [[['Mod', 'S']], 'Save this search'],
  ]],
  ['Files', [
    [[['Enter']], 'Open'],
    [[['Space']], 'Quick Look (Mac) or large preview'],
    [[['Mod', 'Enter']], 'Reveal in Finder (Mac)'],
    [[['→'], ['←']], 'Open / close the preview (narrow windows)'],
    [[['['], [']']], 'Previous / next match in the preview'],
    [[['K'], ['Alt', 'Space']], 'Play / pause'],
    [[['J'], ['L']], 'Back 5 s / forward 5 s'],
  ]],
  ['Organize', [
    [[['S']], 'Star'],
    [[['T']], 'Tag'],
    [[['R']], 'Rename'],
    [[['M']], 'Move'],
    [[['Mod', '⌫']], 'Move to Trash (asks first)'],
    [[['Mod', 'Z']], 'Undo the last change'],
  ]],
  ['Sift', [
    [[['Mod', ',']], 'Settings'],
    [[['?']], 'This list'],
  ]],
];

export const TIPS = [
  ['"wifi password"', 'exact words, in this order'],
  ['invoice -draft', 'leave out files that contain a word'],
  ['type:pdf  type:photo', 'only one kind of file'],
  ['last week  date:2024', 'by date, in plain words too'],
  ['in:Taxes', 'inside a folder'],
  ['tag:receipts  is:starred', 'your tags and stars'],
  ['said:passport', 'words spoken in recordings and videos'],
  ['name:report', 'only in file names'],
  ['lang:python  symbol:parse', 'code by language or function name'],
  ['is:screenshot  is:duplicate', 'automatic categories'],
];

export function mount(ctx) {
  bind(ctx);
  const { dom, keys, store } = ctx;
  const h = dom.h;
  const root = dom.slot('shortcuts');
  if (!root) return () => {};
  dom.clear(root);
  const mod = keys.isMac ? '⌘' : 'Ctrl';
  const alt = keys.isMac ? '⌥' : 'Alt';

  const kbd = (tokens) => h('span', { class: 'combo' }, tokens.map((t) => h('kbd', null, t === 'Mod' ? mod : t === 'Alt' ? alt : t)));

  const off = bindSheet(ctx, 'shortcuts', root, () => {
    const frame = sheetFrame(ctx, { name: 'shortcuts', title: 'Keyboard shortcuts', size: 'lg', className: 'shortcuts-sheet' });
    const cols = h('div', { class: 'shortcut-cols' });
    for (const [title, rows] of TABLE) {
      put(cols, h('section', { class: 'shortcut-group' }, h('h2', { class: 'section-title' }, title),
        h('dl', { class: 'shortcut-list' }, rows.flatMap(([combos, what]) => [
          h('dt', null, combos.map((c, i) => [i ? h('span', { class: 'or' }, ' or ') : null, kbd(c)])),
          h('dd', null, what)]))));
    }
    const tips = h('section', { class: 'tips' }, h('h2', { class: 'section-title' }, 'Search tips'),
      h('dl', { class: 'tip-list' }, TIPS.flatMap(([code, what]) => [h('dt', null, h('code', null, code)), h('dd', null, what)])));
    put(frame.body, h('p', { class: 'muted shortcuts-lede' }, 'Single-letter keys work when a result or the preview has focus, never while you type.'), cols, tips);
    frame.foot.remove();
    return { frame };
  });

  const offKey = keys.register('?', (ev) => {
    if (typingIn(ev && ev.target)) return false;
    store.set({ popover: null });
    store.set({ sheet: store.get('sheet') === 'shortcuts' ? null : 'shortcuts', sheetArgs: {} });
    return true;
  }, { scope: 'global', label: 'Shortcuts', owner: 'P12' });
  return () => { off(); offKey(); dom.clear(root); };
}
