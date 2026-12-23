// engine/contract.js: lists agree with the Python engine; capabilities, errors, engine detection (§6; §14.1 P00).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import * as C from '../../../site/app/engine/contract.js';
import { detectEngine } from '../../../site/app/engine/index.js';
import { ROOT, pyList } from './_util.mjs';

test('method lists are consistent', () => {
  assert.equal(new Set(C.RPC_METHODS).size, C.RPC_METHODS.length);
  for (const m of [...C.MAC_UNSUPPORTED, ...C.WEB_UNSUPPORTED]) assert.ok(C.RPC_METHODS.includes(m), m);
  for (const m of C.PAGE_METHODS) assert.ok(!C.RPC_METHODS.includes(m), m);
});

test('error codes and HTTP statuses match mac/sift/errors.py', () => {
  const src = readFileSync(path.join(ROOT, 'mac/sift/errors.py'), 'utf8');
  const py = Object.fromEntries([...src.matchAll(/^(E_[A-Z_]+) = "(E_[A-Z_]+)"/gm)].map((m) => [m[1], m[2]]));
  assert.deepEqual(new Set(Object.values(C.ERR)), new Set(Object.values(py)));
  for (const [code, status] of Object.entries(C.HTTP_STATUS)) {
    assert.match(src, new RegExp(`${code}: ${status}\\b`), code);
  }
});

test('capability flags, events and settings keys match the Python engine', () => {
  assert.deepEqual([...C.CAPABILITY_FLAGS], pyList('mac/sift/capabilities.py', 'CAPABILITY_FLAGS'));
  assert.deepEqual(new Set(C.EVENTS), new Set(pyList('mac/sift/events.py', 'EVENT_TYPES')));
  assert.equal(Object.keys(C.NO_CAPABILITIES).length, C.CAPABILITY_FLAGS.length);
  assert.ok(Object.values(C.NO_CAPABILITIES).every((v) => v === false));
});

function fakeEl(cap, children = []) {
  return {
    hidden: null,
    getAttribute: (n) => (n === 'data-cap' ? cap : null),
    querySelectorAll: () => children.flatMap((c) => [c, ...c.querySelectorAll()]).filter((c) => c.getAttribute('data-cap') != null),
  };
}

test('applyCapabilities hides and shows by flag, with ! inversion and unknown flags false', () => {
  const a = fakeEl('organize'), b = fakeEl('!organize'), c = fakeEl('bogusFlag'), d = fakeEl(null, []);
  const root = fakeEl(null, [a, b, c, d]);
  assert.equal(C.applyCapabilities(root, { organize: true }), 3);
  assert.deepEqual([a.hidden, b.hidden, c.hidden, d.hidden], [false, true, true, null]);
  C.applyCapabilities(root, C.NO_CAPABILITIES);
  assert.deepEqual([a.hidden, b.hidden], [true, false]);
  const self = fakeEl('quickLook');
  C.applyCapabilities(self, { quickLook: false });
  assert.equal(self.hidden, true);
});

test('SiftError / toSiftError / notImplemented', () => {
  const e = new C.SiftError('E_CONFLICT', 'x', { a: 1 });
  assert.ok(e instanceof Error);
  assert.deepEqual(e.toJSON(), { code: 'E_CONFLICT', message: 'x', details: { a: 1 } });
  assert.equal(C.toSiftError(e), e);
  assert.equal(C.toSiftError({ code: 'E_TIMEOUT', message: 'slow' }).code, 'E_TIMEOUT');
  assert.equal(C.toSiftError(new DOMException('a', 'AbortError')).code, 'E_CANCELLED');
  assert.equal(C.toSiftError('weird').code, 'E_INTERNAL');
  assert.equal(C.notImplemented('search').code, 'E_NOT_IMPLEMENTED');
  const q = C.emptyQueueStatus();
  assert.equal(typeof q, 'object');
});

test('detectEngine: mac / web / garbage / offline', async () => {
  const f = (doc, ok = true) => async () => ({ ok, json: async () => doc });
  assert.equal((await detectEngine({ base: 'http://x/', fetch: f({ engine: 'mac', api: 1 }) })).engine, 'mac');
  assert.equal((await detectEngine({ base: 'http://x/', fetch: f({ engine: 'web' }) })).engine, 'web');
  assert.equal((await detectEngine({ base: 'http://x/', fetch: f({ engine: 'evil' }) })).engine, 'web');
  assert.equal((await detectEngine({ base: 'http://x/', fetch: f(null, false) })).engine, 'web');
  assert.equal((await detectEngine({ base: 'http://x/', fetch: async () => { throw new Error('offline'); } })).engine, 'web');
});

test('static engine.json says web', () => {
  assert.deepEqual(JSON.parse(readFileSync(path.join(ROOT, 'site/app/engine.json'), 'utf8')), { engine: 'web' });
});

const V2_FOLDER_METHODS = ['browseFolder', 'folderFiles', 'suggestDestinations', 'createFolder'];
test('every engine method is async except on() (§6.2): HttpEngine, WebEngine, FakeEngine', async () => {
  const { HttpEngine } = await import('../../../site/app/engine/mac/http-engine.js');
  const { WebEngine } = await import('../../../site/app/engine/web/web-engine.js');
  const { FakeEngine } = await import('../../web/lib.mjs');
  const AsyncFunction = (async () => {}).constructor;
  for (const [label, cls] of [['HttpEngine', HttpEngine], ['WebEngine', WebEngine], ['FakeEngine', FakeEngine]]) {
    for (const m of [...C.RPC_METHODS, ...C.PAGE_METHODS]) {
      if (m === 'on') continue;
      if (label === 'FakeEngine' && !(m in cls.prototype) && V2_FOLDER_METHODS.includes(m)) continue;   // until tests/web/lib.mjs has them
      const fn = cls.prototype[m];
      assert.equal(typeof fn, 'function', `${label}.${m} exists`);
      assert.ok(fn instanceof AsyncFunction, `${label}.${m} is async`);
    }
  }
});

// ------------------------------------------------------------------ v2 contract additions (docs/V2-PLAN.md §7.1, W1-CORE)
const V2_SETTINGS = {
  'search.recent': [], 'search.rememberRecent': true, 'search.meaning': true, 'saved.seenAt': {}, 'ui.sidebar': 'auto',
  'ui.sidebarCollapsed': [], 'ui.sidebarHidden': [], 'organize.rules': [],
};

test('v2 capability flags: appended in order, both false on the Mac', () => {
  assert.deepEqual(C.CAPABILITY_FLAGS.slice(-2), ['semanticSearch', 'imageSearch']);
  const py = readFileSync(path.join(ROOT, 'mac/sift/capabilities.py'), 'utf8');
  for (const f of ['semanticSearch', 'imageSearch']) assert.match(py, new RegExp(`"${f}": False`), f);
  assert.equal(C.NO_CAPABILITIES.semanticSearch, false);
});

test('v2 settings keys: in the contract, the browser defaults and the Mac defaults, with the same values', async () => {
  const S = await import('../../../site/app/engine/web/storage.js');
  const keys = Object.keys(V2_SETTINGS);
  assert.deepEqual(C.SETTINGS_KEYS.slice(-keys.length), keys);
  assert.deepEqual(Object.keys(S.SETTINGS_DEFAULTS).sort(), [...C.SETTINGS_KEYS].sort());
  const py = readFileSync(path.join(ROOT, 'mac/sift/settings.py'), 'utf8');
  const body = py.match(/^DEFAULTS[^=]*= \{([\s\S]*?)^\}/m)[1];
  assert.deepEqual(new Set([...body.matchAll(/^\s+"([\w.]+)":/gm)].map((m) => m[1])), new Set(C.SETTINGS_KEYS));
  const pyLit = { true: 'True', false: 'False' };
  for (const [k, v] of Object.entries(V2_SETTINGS)) {
    assert.deepEqual(S.SETTINGS_DEFAULTS[k], v, k);
    const lit = typeof v === 'boolean' ? pyLit[v] : JSON.stringify(v);
    assert.ok(py.includes(`"${k}": ${lit},`), `settings.py DEFAULTS ${k} = ${lit}`);
  }
  // fresh copies: mutating one never changes the defaults
  const d = S.settingsDefaults();
  d['search.recent'].push('x');
  d['saved.seenAt']['1'] = 1;
  assert.deepEqual(S.SETTINGS_DEFAULTS['search.recent'], []);
  assert.deepEqual(S.settingsDefaults()['saved.seenAt'], {});
});

test('v2 settings validators (browser)', async () => {
  const { validateSettings } = await import('../../../site/app/engine/web/storage.js');
  const ok = [
    { 'search.recent': [] }, { 'search.recent': Array.from({ length: 20 }, (_, i) => `q${i}`) },
    { 'search.rememberRecent': false }, { 'search.meaning': false }, { 'saved.seenAt': { 1: 1797700000, 12: 0.5 } },
    { 'ui.sidebar': 'hidden' }, { 'ui.sidebar': 'shown' }, { 'ui.sidebarCollapsed': ['tags', 'saved'] },
    { 'ui.sidebarHidden': ['place:music', `folder:/${'x'.repeat(4000)}`] },
  ];
  for (const p of ok) assert.deepEqual(validateSettings(p), p);
  const bad = [
    { 'search.recent': [''] }, { 'search.recent': Array.from({ length: 21 }, (_, i) => `q${i}`) }, { 'search.recent': 'x' },
    { 'search.recent': [1] }, { 'search.meaning': 1 }, { 'search.rememberRecent': null }, { 'saved.seenAt': [] },
    { 'saved.seenAt': { x: 1 } }, { 'saved.seenAt': { 1: -1 } }, { 'saved.seenAt': { 1: true } }, { 'saved.seenAt': null },
    { 'ui.sidebar': 'auto ' }, { 'ui.sidebar': null }, { 'ui.sidebarCollapsed': [''] }, { 'ui.sidebarCollapsed': {} },
    { 'ui.sidebarHidden': [''] }, { 'ui.sidebarHidden': 'place:music' }, { 'ui.sidebarHidden': [1] },
  ];
  for (const p of bad) assert.throws(() => validateSettings(p), (e) => e.code === 'E_BAD_REQUEST', JSON.stringify(p));
});

test('search.recent and saved.seenAt are never exported', async () => {
  const S = await import('../../../site/app/engine/web/storage.js');
  assert.deepEqual([...C.NEVER_EXPORT_SETTINGS], ['search.recent', 'saved.seenAt', 'ui.sidebarHidden', 'organize.rules']);
  for (const k of C.NEVER_EXPORT_SETTINGS) {
    assert.ok(!S.EXPORT_SETTINGS.includes(k), k);
    assert.ok(!pyList('mac/sift/search/userdata.py', 'EXPORT_SETTINGS').includes(k), k);
  }
  assert.deepEqual(pyList('mac/sift/settings.py', 'NEVER_EXPORT'), [...C.NEVER_EXPORT_SETTINGS]);
});

test('v2 shapes: coverage.embed, thumbnail sizes', () => {
  assert.equal(C.emptyQueueStatus().coverage.embed, 0);
  assert.deepEqual([...C.THUMB_SIZES], [96, 256, 512, 1024]);
});
