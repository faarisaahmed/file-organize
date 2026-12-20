// tests/web/lib.mjs FakeEngine keeps the §6.1/§6.2 shapes so P11/P12 UI tests exercise the real contract.
import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeEngine } from '../../web/lib.mjs';
import { RPC_METHODS, PAGE_METHODS, MAC_UNSUPPORTED, WEB_UNSUPPORTED, CAPABILITY_FLAGS, SETTINGS_KEYS, EVENTS } from '../../../site/app/engine/contract.js';

const HIT_KEYS = ['id', 'rootId', 'name', 'smartTitle', 'junkName', 'kind', 'group', 'ext', 'lang', 'folder', 'relPath', 'size',
  'date', 'mtime', 'duration', 'width', 'height', 'favorite', 'status', 'error', 'pendingDeep', 'hasThumb', 'reason', 'moreReasons', 'score'];
const RESULT_KEYS = ['q', 'total', 'tier', 'hits', 'offset', 'limit', 'chips', 'scope', 'warnings', 'terms', 'corrected', 'didYouMean', 'pending', 'tookMs'];
const DETAIL_EXTRA = ['path', 'mime', 'ctime', 'takenAt', 'pages', 'gps', 'camera', 'tags', 'labels', 'suggestedTags', 'symbols',
  'categories', 'stages', 'duplicates', 'available', 'unavailableReason', 'textStats'];
const QUEUE_KEYS = ['paused', 'pauseReason', 'pausedUntil', 'throttled', 'lanes', 'stages', 'coverage', 'failed', 'failedByReason',
  'blockedByReason', 'current', 'scanning', 'keptPrivate'];

test('implements every RPC and page method; unsupported per engine kind', async () => {
  for (const kind of ['mac', 'web']) {
    const e = new FakeEngine({ kind });
    for (const m of [...RPC_METHODS, ...PAGE_METHODS]) assert.equal(typeof e[m], 'function', `${kind}.${m}`);
    for (const m of kind === 'mac' ? MAC_UNSUPPORTED : WEB_UNSUPPORTED) await assert.rejects(e[m](1), (x) => x.code === 'E_UNSUPPORTED');
    const info = await e.engineInfo();
    assert.deepEqual(Object.keys(info.capabilities).sort(), [...CAPABILITY_FLAGS].sort());
    assert.deepEqual(Object.keys(await e.getSettings()).sort(), [...SETTINGS_KEYS].sort());
    assert.deepEqual(Object.keys((await e.status()).queue).sort(), [...QUEUE_KEYS].sort());
  }
});

test('search / getFile / getText shapes', async () => {
  const e = new FakeEngine();
  const r = await e.search('passport');
  assert.deepEqual(Object.keys(r).sort(), [...RESULT_KEYS].sort());
  assert.ok(r.total >= 2);
  for (const h of r.hits) {
    assert.deepEqual(Object.keys(h).sort(), [...HIT_KEYS].sort());
    assert.equal(h.reason.snippetHtml.replace(/<\/?mark>/g, '').includes('<'), false);
  }
  const d = await e.getFile(r.hits[0].id);
  assert.deepEqual(Object.keys(d).sort(), [...HIT_KEYS, ...DETAIL_EXTRA].sort());
  const t = await e.getText(11, { col: 'ocr', q: 'staging' });
  assert.deepEqual(t.marks, [[0, 7]]);
  assert.equal(t.segments[0].t, 12.0);
  const sliced = await e.getText(4, { offset: 10, limit: 5, q: 'invoice' });
  assert.equal(sliced.text.length, 5);
  assert.equal(sliced.truncated, true);
});

test('mutations emit events; settings validated; supersession per channel', async () => {
  const e = new FakeEngine({ delayMs: 5 });
  const seen = [];
  for (const t of EVENTS) e.on(t, (d) => seen.push(t));
  await e.setFavorite([6], true);
  await e.setSettings({ 'ui.sort': 'newest' });
  await assert.rejects(e.setSettings({ 'ui.sort': 'sideways' }), (x) => x.code === 'E_BAD_REQUEST');
  await assert.rejects(e.setSettings({ nope: 1 }), (x) => x.code === 'E_BAD_REQUEST');
  assert.deepEqual(seen, ['library', 'settings']);
  const a = e.search('dog');
  const b = e.search('dog', { channel: 'other' });
  const c = e.search('beach');
  await assert.rejects(a, (x) => x.code === 'E_SUPERSEDED');
  assert.ok((await b).total >= 1);
  assert.ok((await c).total >= 1);
  const f = new FakeEngine({ fail: { home: 'E_INTERNAL' } });
  await assert.rejects(f.home(), (x) => x.code === 'E_INTERNAL');
  assert.deepEqual(f.calls.map((x) => x.method), ['home']);
});
