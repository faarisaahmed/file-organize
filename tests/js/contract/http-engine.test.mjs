// engine/mac/http-engine.js against a stub local server (docs/SPEC.md §6.2, §9; §14.1 P00).
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { HttpEngine } from '../../../site/app/engine/mac/http-engine.js';
import { RPC_METHODS, MAC_UNSUPPORTED, PAGE_METHODS, THUMB_SIZES } from '../../../site/app/engine/contract.js';

function stubServer() {
  const seen = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      const m = req.url.match(/^\/api\/(\w+)$/);
      const send = (status, doc) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(doc)); };
      if (!m || req.method !== 'POST') return send(404, { ok: false, e: { code: 'E_NOT_FOUND', message: 'no' } });
      if (req.headers['x-sift-token'] !== 'tok') { res.writeHead(403); return res.end('forbidden\n'); }
      const { args } = JSON.parse(body);
      if (m[1] === 'engineInfo') return send(200, { ok: true, v: { engine: 'mac', capabilities: { organize: true } } });
      if (m[1] === 'search') return send(200, { ok: true, v: { args } });
      if (m[1] === 'getFile') return send(404, { ok: false, e: { code: 'E_NOT_FOUND', message: 'no such file', details: { id: args[0] } } });
      return send(200, { ok: true, v: null });
    });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ srv, seen, base: `http://127.0.0.1:${srv.address().port}/` })));
}

test('every RPC method and page method exists', () => {
  const e = new HttpEngine({ base: 'http://127.0.0.1:1/', csrf: 'x', fetch: async () => { throw new Error('no'); } });
  for (const m of RPC_METHODS) assert.equal(typeof e[m], 'function', m);
  for (const m of PAGE_METHODS) assert.equal(typeof e[m], 'function', m);
});

test('POST /api/<method> with CSRF header and args envelope', async () => {
  const s = await stubServer();
  const e = new HttpEngine({ base: s.base, csrf: 'tok' });
  const info = await e.engineInfo();
  assert.equal(info.engine, 'mac');
  assert.deepEqual(await e.search('tag:x', { limit: 5 }), { args: ['tag:x', { limit: 5 }] });
  assert.deepEqual(await e.search('q', undefined), { args: ['q'] });       // trailing undefined trimmed
  const last = s.seen.at(-1);
  assert.equal(last.method, 'POST');
  assert.equal(last.headers['content-type'], 'application/json');
  assert.equal(last.headers['x-sift-token'], 'tok');
  await assert.rejects(e.getFile(42), (err) => err.code === 'E_NOT_FOUND' && err.details.id === 42);
  const bad = new HttpEngine({ base: s.base, csrf: 'wrong' });
  await assert.rejects(bad.status(), (err) => err.code === 'E_AUTH');
  s.srv.close();
});

test('MAC_UNSUPPORTED rejects without a request; offline maps to E_OFFLINE', async () => {
  let calls = 0;
  const e = new HttpEngine({ base: 'http://127.0.0.1:1/', csrf: 't', fetch: async () => { calls++; throw new TypeError('fetch failed'); } });
  for (const m of MAC_UNSUPPORTED) await assert.rejects(e[m](), (err) => err.code === 'E_UNSUPPORTED');
  assert.equal(calls, 0);
  await assert.rejects(e.status(), (err) => err.code === 'E_OFFLINE');
  e.close();
  await assert.rejects(e.status(), (err) => err.code === 'E_CANCELLED');
});

test('page URLs are server routes with clamped parameters', async () => {
  const e = new HttpEngine({ base: 'http://127.0.0.1:5/', csrf: 't', fetch: async () => ({}) });
  assert.equal(await e.mediaUrl(7), 'http://127.0.0.1:5/media/7');
  for (const s of THUMB_SIZES) assert.equal(await e.thumbnailUrl(7, { size: s }), `http://127.0.0.1:5/thumb/7?s=${s}`);
  const served = readFileSync(new URL('../../../mac/sift/server/media.py', import.meta.url), 'utf8').match(/^THUMB_SIZES = \((.*)\)$/m)[1];
  assert.deepEqual(served.split(',').map(Number), [...THUMB_SIZES], 'the server has every size the UI asks for');
  assert.equal(await e.thumbnailUrl(7, { size: 33 }), 'http://127.0.0.1:5/thumb/7?s=256');
  assert.equal(await e.frameUrl(7, 12.345), 'http://127.0.0.1:5/frame/7?t=12300');
  assert.equal(await e.pageUrl(7, 0, { width: 2400 }), 'http://127.0.0.1:5/page/7/1?w=2400');
  const r = e.releaseUrl('x');
  assert.ok(r instanceof Promise, 'releaseUrl is async (§6.2)');
  assert.equal(await r, undefined);
  const c = e.close();
  assert.ok(c instanceof Promise, 'close is async (§6.2)');
  await c;
});

class FakeES {
  static last = null;
  constructor(url) { this.url = url; this.handlers = {}; this.readyState = 1; this.closed = false; FakeES.last = this; }
  addEventListener(t, fn) { (this.handlers[t] ||= []).push(fn); }
  fire(t, data) { for (const fn of this.handlers[t] || []) fn({ data: JSON.stringify(data) }); }
  close() { this.closed = true; this.readyState = 2; }
}

test('SSE events dispatch to listeners; bye closes the stream; unknown events refused', () => {
  const e = new HttpEngine({ base: 'http://127.0.0.1:5/', csrf: 't', fetch: async () => ({}), EventSource: FakeES });
  const got = [];
  const off = e.on('queue', (d) => got.push(d));
  e.on('bye', (d) => got.push(['bye', d]));
  assert.equal(FakeES.last.url, 'http://127.0.0.1:5/api/events');
  FakeES.last.fire('queue', { pending: 3 });
  off();
  FakeES.last.fire('queue', { pending: 4 });
  FakeES.last.fire('bye', { reason: 'quit' });
  assert.deepEqual(got, [{ pending: 3 }, ['bye', { reason: 'quit' }]]);
  assert.equal(FakeES.last.closed, true);
  assert.throws(() => e.on('nope', () => {}), (err) => err.code === 'E_BAD_REQUEST');
});

test('a capabilities event replaces engine.capabilities and engine.info before the listeners hear it', () => {
  const e = new HttpEngine({ base: 'http://127.0.0.1:5/', csrf: 't', fetch: async () => ({}), EventSource: FakeES });
  const first = { organize: true, semanticSearch: false };
  e.info = { engine: 'mac', version: '2', capabilities: first };           // as engine/index.js sets them
  e.capabilities = Object.freeze({ ...first });
  const seen = [];
  e.on('capabilities', (d) => seen.push([d.capabilities && d.capabilities.semanticSearch, e.capabilities.semanticSearch, e.info.capabilities.semanticSearch]));
  FakeES.last.fire('capabilities', { capabilities: { organize: true, semanticSearch: true } });
  FakeES.last.fire('capabilities', {});                                    // nothing in it: the flags stay
  assert.deepEqual(seen, [[true, true, true], [undefined, true, true]]);
  assert.equal(e.info.version, '2');
  assert.equal(first.semanticSearch, false);
  e.close();
});

test('lost server: SSE errors then failed status probes emit bye {reason:"lost"}', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const e = new HttpEngine({ base: 'http://127.0.0.1:5/', csrf: 't', fetch: async () => { throw new TypeError('down'); }, EventSource: FakeES });
  const got = [];
  e.on('bye', (d) => got.push(d));
  const es = FakeES.last;
  es.readyState = 2;
  es.onerror();
  for (let i = 0; i < 5; i++) { await new Promise((r) => setImmediate(r)); t.mock.timers.tick(1000); }
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(got, [{ reason: 'lost' }]);
});
