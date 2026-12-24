// Menus over a sheet and over the folder tree, a failed save of the auto-sort rules, a folder whose files cannot be read, and files
// that play while they are opened elsewhere: where the focus goes and what is shown. On a small page of our own (minidom.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { install, key, tick } from './minidom.mjs';

install();
const dom = await import('../../../site/app/ui/dom.js');
const fmt = await import('../../../site/app/ui/format.js');
const { createStore } = await import('../../../site/app/ui/store.js');
const { escape } = await import('../../../site/app/ui/app.js');
const { bindRules } = await import('../../../site/app/ui/views/folders/_rules.js');
const { bindNewFolder, folderMenu } = await import('../../../site/app/ui/views/folders/_menu.js');
const { folderTree } = await import('../../../site/app/ui/views/folders/_tree.js');
const { closeMenu, menu, openFile } = await import('../../../site/app/ui/views/preview/_common.js');
const { openWith } = await import('../../../site/app/ui/views/preview/_openwith.js');
const { player } = await import('../../../site/app/ui/views/preview/_media.js');

const page = document.body;
const $ = (sel) => document.querySelector(sel);
const at = () => document.activeElement;
const items = () => document.querySelectorAll('.cm-menu .menu-item');
const item = (label) => items().find((b) => b.textContent.startsWith(label));
const fresh = () => { closeMenu(); page.replaceChildren(); const host = document.createElement('div'); page.append(host); return host; };
const ROOTS = [{ id: 1, name: 'u', path: '/Users/u', state: 'ok', fileCount: 3 }];
const context = (store, engine) => ({ store, engine: { capabilities: { organize: true, nativeFolderDialog: true, revealInFileManager: true }, ...engine }, dom, fmt, keys: {}, actions: { openSheet() {} } });

async function rulesSheet(engine = {}) {
  const host = fresh();
  const rule = (id, name) => ({ id, name, enabled: true, match: { kinds: ['photos'] }, from: null, dest: { rootId: 1, rel: 'Pictures' }, template: null });
  const store = createStore({ roots: ROOTS, settings: { 'organize.rules': [rule('a', 'First'), rule('b', 'Second')] } });
  const saved = [];
  const ctx = context(store, { setSettings: async (s) => { saved.push(s['organize.rules'].map((r) => r.name)); }, ...engine });
  bindRules(ctx, host);
  store.set({ sheet: 'rules', sheetArgs: {} });
  await tick();
  const more = (i) => host.querySelectorAll('.rule .icon-btn')[i];
  return { store, saved, more, host, status: () => host.querySelector('.sheet-status').textContent, names: () => host.querySelectorAll('.rule-name').map((x) => x.textContent) };
}

test('the menu of an auto-sort rule keeps the focus and works by keyboard', async () => {
  const { more, saved, names } = await rulesSheet();
  more(1).focus();
  more(1).click();
  await tick();
  assert.equal(at(), item('Edit'), 'the sheet does not take the focus back');
  key(at(), 'ArrowDown');
  assert.equal(at(), item('Move up'));
  at().click();
  await tick();
  assert.deepEqual(saved, [['Second', 'First']]);
  assert.deepEqual(names(), ['Second', 'First']);
  // anywhere else outside the sheet the focus still comes back
  const other = document.createElement('button');
  page.append(other);
  other.focus();
  assert.ok($('.rules-sheet').contains(at()));
});

test('Escape closes only the menu of a sheet, and a menu goes with its sheet', async () => {
  const { store, more } = await rulesSheet();
  const doc = (ev) => { if (ev.key === 'Escape') escape(store, 1400); };       // as ui/keys.js: once it has bubbled to the document
  document.addEventListener('keydown', doc);
  try {
    more(0).click();
    key(at(), 'Escape');
    assert.equal(items().length, 0);
    assert.equal(store.get('sheet'), 'rules');
    assert.equal(at(), more(0));
    more(0).click();
    assert.ok(items().length);
    store.set({ sheet: null });
    assert.equal(items().length, 0, 'no menu without its sheet');
    assert.equal($('.rules-sheet'), null);
  } finally { document.removeEventListener('keydown', doc); }
});

test('rules that could not be saved say so: switch, move and delete', async () => {
  const no = async () => { throw Object.assign(new Error('The disk is full.'), { code: 'E_IO' }); };
  const { host, more, status, names } = await rulesSheet({ setSettings: no });
  const says = (what) => { assert.notEqual(status(), '', what); assert.match(host.querySelector('.sheet-status').className, /is-error/); };
  const sw = host.querySelector('.rule .switch');
  sw.checked = false;
  sw.dispatchEvent(new Event('change'));
  await tick();
  says('switch');
  assert.equal(host.querySelector('.rule .switch').checked, true);
  more(1).click();
  item('Move up').click();
  await tick();
  says('move');
  assert.deepEqual(names(), ['First', 'Second']);
  more(1).click();
  item('Delete').click();
  await tick();
  says('delete');
  assert.deepEqual(names(), ['First', 'Second']);
});

test('after a choice in the menu of a folder the focus is on that folder again, also when the tree was drawn again', async () => {
  const host = fresh();
  const store = createStore({ roots: ROOTS });
  const opened = [];
  let made = async () => ({ rootId: 1, rel: 'Trips', name: 'Trips', batchId: 1 });
  const ctx = context(store, { reveal: async () => {}, rescan: async () => {}, createFolder: () => made(),
    browseFolder: async (rootId, rel) => ({ rootId, rel, name: 'u', query: 'in:/Users/u', exists: true, total: 3, folders: rel ? [] : [{ name: 'Docs', rel: 'Docs', total: 1, hasFolders: false }] }),
    folderFiles: async () => ({ total: 0, hits: [] }) });
  bindNewFolder(ctx, host);
  const tree = folderTree(ctx, { label: 'Folders', roots: () => store.get('roots'), current: () => null, onPick() {},
    onMenu: (n, el) => folderMenu(ctx, n, el, { back: () => tree.focus(n.key), onOpen: () => opened.push(n.name) }) });
  page.append(tree.el);
  await tree.openFirst();
  await tick();
  const docs = () => tree.el.querySelectorAll('.ft-row').find((r) => r.textContent.includes('Docs'));
  const open = () => { docs().focus(); key(docs(), 'ContextMenu'); assert.ok(items().length); };
  for (const label of ['Show in', 'Copy path']) { open(); item(label).click(); await tick(); assert.equal(at(), docs(), label); }
  open();
  key(at(), 'Tab');
  assert.equal(at(), docs(), 'Tab goes on from the folder');
  open();
  item('New folder').click();
  assert.equal(at().localName, 'input');
  store.set({ popover: null });
  assert.equal(at(), docs(), 'cancelled');
  open();
  item('New folder').click();
  made = async () => {
    tree.el.replaceChildren();                       // the library changed: every row is built again
    tree.syncRoots();
    return { rootId: 1, rel: 'Docs/Trips', name: 'Trips', batchId: 1 };
  };
  at().value = 'Trips';
  at().dispatchEvent(new Event('input', { bubbles: true }));
  $('.pop-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  await tick();
  assert.equal(store.get('popover'), null);
  assert.ok(tree.el.contains(at()), 'the tree has the focus though its rows are new');
  // a folder that is opened from the menu tells the sidebar, which closes its drawer
  open();
  item('Open').click();
  open();
  item('Show all').click();
  assert.deepEqual(opened, ['Docs', 'Docs']);
});

test('a menu whose button is gone does not fail', () => {
  fresh();
  const b = document.createElement('button');
  page.append(b);
  let ran = 0;
  menu(b, [{ label: 'x', run: () => { ran += 1; } }]);
  b.remove();
  item('x').click();
  assert.equal(ran, 1);
});

test('a file that opens in another app stops playing here; the others go on', async () => {
  fresh();
  class Media extends EventTarget { paused = false; currentTime = 1; duration = 9; play() { this.paused = false; } pause() { this.paused = true; } }
  const [mine, quick, other] = [new Media(), new Media(), new Media()];
  const api = (id) => ({ h: dom.h, icon: dom.icon, dom, fmt, file: { id } });
  const raf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = () => 0;
  try {
    const ctl = [player(api(7), mine), player(api(7), quick), player(api(8), other)];
    const again = () => { for (const m of [mine, quick, other]) m.play(); };
    let answer = { opened: true, revealed: false };
    const engine = { capabilities: { openWithDefaultApp: true }, open: async () => { if (!answer) throw new Error('no'); return answer; }, markOpened: async () => {}, openWith: async () => answer };
    const ctx = { engine, fmt, store: createStore(), actions: { toast() {} } };
    const state = () => [mine, quick, other].map((m) => m.paused);
    await openFile(ctx, 7, { name: 'a.mid' });
    assert.deepEqual(state(), [true, true, false]);
    again();
    await openWith(ctx, [7, 9], 'app');
    assert.deepEqual(state(), [true, true, false]);
    // nothing opened: shown in Finder, the dialog cancelled, an error, a download
    for (const [a, how] of [[{ opened: false, revealed: true }, 'open'], [{ cancelled: true }, 'with'], [null, 'open'], [{ downloaded: true }, 'open']]) {
      again();
      answer = a;
      await (how === 'open' ? openFile(ctx, 7, { name: 'a.mid' }) : openWith(ctx, [7], 'other'));
      assert.deepEqual(state(), [false, false, false], JSON.stringify(a));
    }
    answer = { opened: true };
    ctl[1].destroy();
    await openFile(ctx, 7, { name: 'a.mid' });
    assert.deepEqual(state(), [true, false, false], 'a player that was taken down is forgotten');
  } finally { globalThis.requestAnimationFrame = raf; }
});
