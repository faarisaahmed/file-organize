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

test('every engine method is async except on() (§6.2): HttpEngine, WebEngine, FakeEngine', async () => {
  const { HttpEngine } = await import('../../../site/app/engine/mac/http-engine.js');
  const { WebEngine } = await import('../../../site/app/engine/web/web-engine.js');
  const { FakeEngine } = await import('../../web/lib.mjs');
  const AsyncFunction = (async () => {}).constructor;
  for (const [label, cls] of [['HttpEngine', HttpEngine], ['WebEngine', WebEngine], ['FakeEngine', FakeEngine]]) {
    for (const m of [...C.RPC_METHODS, ...C.PAGE_METHODS]) {
      if (m === 'on') continue;
      const fn = cls.prototype[m];
      assert.equal(typeof fn, 'function', `${label}.${m} exists`);
      assert.ok(fn instanceof AsyncFunction, `${label}.${m} is async`);
    }
  }
});
