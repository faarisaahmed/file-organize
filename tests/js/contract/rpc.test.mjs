// engine/rpc.js over a real MessageChannel (docs/SPEC.md §10.3, §14.1 P00).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRpc, withTransfer } from '../../../site/app/engine/rpc.js';
import { SiftError } from '../../../site/app/engine/contract.js';

function pair(handlers) {
  const { port1, port2 } = new MessageChannel();
  const server = createRpc(port2, handlers);
  const client = createRpc(port1, null);
  return { client, server, close() { client.close(); server.close(); port1.close(); port2.close(); } };
}

test('round trip with positional params and meta', async () => {
  const p = pair({ add: ([a, b], meta) => { assert.equal(typeof meta.id, 'number'); return a + b; }, nothing: () => undefined });
  assert.equal(await p.client.call('add', [2, 3]), 5);
  assert.equal(await p.client.call('nothing'), null);
  p.close();
});

test('errors arrive as SiftError with code/message/details', async () => {
  const p = pair({
    boom: () => { throw new SiftError('E_CONFLICT', 'nope', { x: 1 }); },
    plain: () => { throw new Error('kaput'); },
  });
  await assert.rejects(p.client.call('boom'), (e) => e instanceof SiftError && e.code === 'E_CONFLICT' && e.details.x === 1);
  await assert.rejects(p.client.call('plain'), (e) => e.code === 'E_INTERNAL' && e.message === 'kaput');
  await assert.rejects(p.client.call('missing'), (e) => e.code === 'E_NOT_FOUND');
  p.close();
});

test('cancel aborts the server-side signal and rejects E_CANCELLED', async () => {
  let aborted = null;
  const p = pair({
    slow: (_params, meta) => new Promise((resolve) => {
      meta.signal.addEventListener('abort', () => { aborted = true; resolve('late'); });
    }),
  });
  const ac = new AbortController();
  const call = p.client.call('slow', [], { signal: ac.signal });
  await new Promise((r) => setTimeout(r, 20));
  ac.abort();
  await assert.rejects(call, (e) => e.code === 'E_CANCELLED');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(aborted, true);
  const pre = new AbortController();
  pre.abort();
  await assert.rejects(p.client.call('slow', [], { signal: pre.signal }), (e) => e.code === 'E_CANCELLED');
  p.close();
});

test('transfer moves ArrayBuffers both ways', async () => {
  const p = pair({
    echo: ([buf]) => { const u = new Uint8Array(buf); u[0] = 9; return withTransfer(buf, [buf]); },
  });
  const buf = new Uint8Array([1, 2, 3]).buffer;
  const back = await p.client.call('echo', [buf], { transfer: [buf] });
  assert.equal(buf.byteLength, 0, 'sender buffer detached');
  assert.deepEqual([...new Uint8Array(back)], [9, 2, 3]);
  p.close();
});

test('events flow from server to client and unsubscribe works', async () => {
  const p = pair({ ping: (_p, meta) => { meta.emit('queue', { pending: 1 }); return true; } });
  const got = [];
  const off = p.client.on('queue', (d) => got.push(d));
  await p.client.call('ping');
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(got, [{ pending: 1 }]);
  off();
  p.server.emit('queue', { pending: 2 });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(got.length, 1);
  p.close();
});

test('close rejects pending calls and refuses new ones', async () => {
  const p = pair({ never: () => new Promise(() => {}) });
  const c = p.client.call('never');
  p.client.close();
  await assert.rejects(c, (e) => e.code === 'E_CANCELLED');
  await assert.rejects(p.client.call('never'), (e) => e.code === 'E_CANCELLED');
  p.close();
});

test('uncloneable results become an error response', async () => {
  const p = pair({ fn: () => ({ f() {} }) });
  await assert.rejects(p.client.call('fn'), (e) => e instanceof SiftError);
  p.close();
});
