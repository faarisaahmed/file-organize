// ui/{store,keys}.js and ui/app.js applyEvent/escape; every view's keys register without duplicates (§3.10, §3.14).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { createStore, STORE_KEYS } from '../../../site/app/ui/store.js';
import * as keys from '../../../site/app/ui/keys.js';
import { EVENTS } from '../../../site/app/engine/contract.js';
import { APP } from './_util.mjs';

const { applyEvent, escape, VIEWS } = await import('../../../site/app/ui/app.js');

test('store: get/set/on/snapshot; unknown keys throw', () => {
  const st = createStore();
  const seen = [];
  const off = st.on('q', (v) => seen.push(v));
  st.set({ q: 'tax' });
  st.set({ q: 'tax' });
  off();
  st.set({ q: 'x' });
  assert.equal(st.get('q'), 'x');
  assert.ok(seen.length >= 1 && seen[0] === 'tax');
  assert.throws(() => st.set({ notAKey: 1 }));
  assert.throws(() => st.get('notAKey'));
  assert.deepEqual(Object.keys(st.snapshot()).sort(), [...STORE_KEYS].sort());
});

test('applyEvent maps every EVENTS type into the store', () => {
  const st = createStore();
  const samples = {
    queue: { pending: 3, running: 1 }, library: { ids: [1, 2] }, roots: [{ id: 1, name: 'Documents' }],
    models: { id: 'whisper-base', state: 'ready' }, batch: { id: 'B1', state: 'done' },
    notice: { id: 'n1', level: 'info', message: 'hi' }, settings: { 'ui.sort': 'newest' },
    storage: { usedBytes: 10 }, update: { version: '0.2.0' }, bye: { reason: 'quit' },
    capabilities: { capabilities: { semanticSearch: true } },
  };
  assert.deepEqual(Object.keys(samples).sort(), [...EVENTS].sort());
  for (const t of EVENTS) applyEvent(st, t, samples[t]);
  assert.deepEqual(st.get('queue'), samples.queue);
  assert.deepEqual(st.get('info').capabilities, { semanticSearch: true });
  assert.deepEqual(st.get('libraryTick'), { n: 1, ids: [1, 2] });
  assert.deepEqual(st.get('roots'), samples.roots);
  assert.deepEqual(st.get('models'), [samples.models]);
  assert.deepEqual(st.get('batch'), samples.batch);
  assert.deepEqual(st.get('notices'), [samples.notice]);
  assert.deepEqual(st.get('settings'), samples.settings);
  assert.deepEqual(st.get('storage'), samples.storage);
  assert.deepEqual(st.get('update'), samples.update);
  assert.equal(st.get('backend'), 'gone');
  applyEvent(st, 'models', { id: 'whisper-base', state: 'downloading' });
  assert.equal(st.get('models').length, 1);
  applyEvent(st, 'notice', { id: 'n1', message: 'again' });
  assert.equal(st.get('notices').length, 1);
  applyEvent(st, 'library', null);
  assert.equal(st.get('libraryTick').n, 2);
  const st2 = createStore();
  applyEvent(st2, 'bye', { reason: 'restart' });
  assert.notEqual(st2.get('backend'), 'gone');
});

test('Esc closes popover, then sheet, then narrow preview, then selection', () => {
  const st = createStore();
  st.set({ q: 'invoice', popover: 'x', sheet: 'organize', previewId: 5, selection: new Set([1]) });
  assert.ok(escape(st, 800)); assert.equal(st.get('popover'), null);
  assert.ok(escape(st, 800)); assert.equal(st.get('sheet'), null);
  assert.ok(escape(st, 1400)); assert.equal(st.get('previewId'), 5);   // wide, next to results: preview stays
  assert.equal(st.get('selection').size, 0);
  assert.ok(escape(st, 800)); assert.equal(st.get('previewId'), null);
  assert.equal(escape(st, 800), false);
});

test('Esc closes a preview opened from Home (no results) at any width (UI-7)', () => {
  const st = createStore();
  st.set({ previewId: 5, selection: new Set([5]) });
  assert.ok(escape(st, 1400)); assert.equal(st.get('previewId'), null);
  assert.equal(st.get('selection').size, 1);
  assert.ok(escape(st, 1400)); assert.equal(st.get('selection').size, 0);
});

test('keys: normalize, duplicate refusal, scope dispatch, typing guard', () => {
  keys.reset();
  assert.equal(keys.normalize('cmd+k'), 'Mod+k');
  assert.equal(keys.normalize('Shift+?'), '?');
  assert.equal(keys.normalize('option+space'), 'Alt+Space');
  assert.throws(() => keys.normalize('hyper+k'));
  const off = keys.register('Mod+K', () => {});
  assert.throws(() => keys.register('cmd+k', () => {}), /duplicate key/);
  keys.register('J', () => {}, { scope: 'list' });
  keys.register('J', () => {});                                   // same combo, different scope: fine
  off();
  keys.register('Mod+K', () => {});
  let ran = 0;
  keys.reset();
  keys.register('J', () => { ran++; });
  const ev = (key, target) => ({ key, code: '', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false,
    target, defaultPrevented: false, isComposing: false, preventDefault() { this.defaultPrevented = true; } });
  assert.equal(keys.handle(ev('j', { tagName: 'DIV' })), true);
  assert.equal(keys.handle(ev('j', { tagName: 'INPUT', type: 'search' })), false);
  assert.equal(ran, 1);
  keys.reset();
});

test('every view exports KEYS and mount; all view keys register without duplicates', () => {
  const files = readdirSync(path.join(APP, 'ui/views')).filter((f) => f.endsWith('.js')).map((f) => f.slice(0, -3)).sort();
  assert.deepEqual(Object.keys(VIEWS).sort(), files);
  keys.reset();
  keys.register('Escape', () => {}, { owner: 'P00' });
  for (const [name, v] of Object.entries(VIEWS)) {
    assert.equal(typeof v.mount, 'function', name);
    assert.ok(Array.isArray(v.KEYS), name);
    for (const k of v.KEYS) keys.register(k.combo, () => {}, { scope: k.scope, label: k.label, owner: name });
  }
  assert.ok(keys.list().length >= 25);
  keys.reset();
});
