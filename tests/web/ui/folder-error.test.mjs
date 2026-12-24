// The results and folder views together, when the files of a folder cannot be read. On a small page of our own (minidom.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { install, tick } from './minidom.mjs';

install();
const dom = await import('../../../site/app/ui/dom.js');
const fmt = await import('../../../site/app/ui/format.js');
const { createStore } = await import('../../../site/app/ui/store.js');
const { controller } = await import('../../../site/app/ui/views/preview/_search.js');
const results = await import('../../../site/app/ui/views/results.js');
const folders = await import('../../../site/app/ui/views/folders.js');
const { FakeEngine } = await import('../lib.mjs');

const $ = (sel) => document.querySelector(sel);
const shown = (el) => Boolean(el) && el.getClientRects().length > 0;
async function until(cond) { for (let i = 0; !cond(); i++) { assert.ok(i < 1000, `waited for ${cond}`); await tick(3); } }

test('the subfolders stay, the message says what failed, and it goes with the folder', async () => {
  for (const id of ['view-results', 'view-folders', 'results-tools']) { const el = document.createElement('div'); el.id = id; document.body.append(el); }
  globalThis.requestAnimationFrame ??= (fn) => setTimeout(fn, 1);
  const engine = new FakeEngine({ kind: 'mac' });
  engine._fold = import('../../../site/app/engine/demo-folders.js');          // with a document it would ask the page's server
  engine.capabilities = {};
  engine.info = { engine: 'mac' };
  const store = createStore();
  store.set({ roots: engine.state.roots, settings: {} });
  const ctx = { engine, store, dom, fmt, keys: { register: () => () => {}, on: () => () => {} }, actions: { toast() {}, openSheet() {} } };
  const ctl = controller(ctx);
  const off = [results.mount(ctx), folders.mount(ctx)];
  const title = () => $('.res-error .empty-title') && $('.res-error .empty-title').textContent;
  const tiles = () => document.querySelectorAll('#results-lead .fv-tile').filter(shown).map((t) => t.dataset.rel);

  engine.opts.fail = { folderFiles: 'E_INTERNAL' };
  await ctl.openFolder({ rootId: 1, rel: 'Documents' });
  assert.equal(title(), 'Couldn’t read the files of this folder');
  assert.ok(shown($('.res-error')));
  assert.equal(tiles().length, 5);
  assert.equal($('#results-lead .fv-wait'), null, 'nothing is loading');
  assert.equal(shown($('#results-list')), false);
  // the same again: the button is not built anew under the focus
  const again = $('.res-error .btn');
  again.focus();
  await ctl.rerun();
  assert.equal(document.activeElement, again);
  // another folder: the message goes before that folder has its files
  engine.opts.fail = null;
  const ask = engine.folderFiles.bind(engine);
  let go;
  engine.folderFiles = async (...a) => { await new Promise((r) => { go = r; }); return ask(...a); };
  const next = ctl.openFolder({ rootId: 1, rel: '' });
  await until(() => store.get('folder').rel === '');
  assert.equal(shown($('.res-error')), false);
  assert.equal(tiles().length, 9);
  await until(() => $('#results-lead .fv-wait'));
  go();
  await next;
  assert.ok(shown($('#results-list')));
  engine.folderFiles = ask;
  // words inside a folder that failed: a search, so its failure is one of a search as before
  engine.opts.fail = { folderFiles: 'E_INTERNAL', search: 'E_INTERNAL' };
  await ctl.openFolder({ rootId: 1, rel: 'Documents' });
  assert.match(title(), /files of this folder/);
  await ctl.setQuery('in:/Users/u/Documents lighthouse');
  assert.equal(title(), "Search didn't work");
  assert.equal(shown($('.res-scroll')), false);
  // from a search that failed into a folder
  engine.opts.fail = null;
  await ctl.openFolder({ rootId: 1, rel: 'Documents' });
  assert.equal(shown($('.res-error')), false);
  assert.ok(shown($('.res-scroll')) && shown($('#results-list')));
  assert.equal(tiles().length, 5);
  ctl.goHome();
  off.forEach((f) => f && f());
});
