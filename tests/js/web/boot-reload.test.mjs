// boot.js: the automatic reloads into the isolated app, and that they can never become a loop. Owner: WINDOWS.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const session = new Map();
const history = { state: null, replaceState(s) { this.state = s; } };
let n = 0;
/** One page load. controlled: a service worker controls it; the new worker claims the page during a first install. */
async function load({ controlled, isolated }) {
  const sw = new EventTarget();
  const worker = Object.assign(new EventTarget(), { state: 'installing', postMessage() {} });
  const reg = Object.assign(new EventTarget(), { installing: controlled ? null : worker, waiting: null, active: controlled ? worker : null, update: async () => {} });
  let reloaded = false;
  const set = (k, value) => Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
  set('crossOriginIsolated', isolated);
  set('sessionStorage', { getItem: (k) => session.get(k) ?? null, setItem: (k, v) => session.set(k, String(v)), removeItem: (k) => session.delete(k) });
  set('history', history);
  set('location', { reload() { reloaded = true; } });
  set('document', Object.assign(new EventTarget(), { getElementById: () => null, visibilityState: 'visible' }));
  sw.controller = controlled ? worker : null;
  sw.register = async () => { if (!controlled) setTimeout(() => { sw.controller = worker; sw.dispatchEvent(new Event('controllerchange')); }, 5); return reg; };
  set('navigator', { serviceWorker: sw });
  set('MessageChannel', class { port1 = {}; port2 = {}; });              // real ports would keep this process running
  const realInterval = globalThis.setInterval;
  globalThis.setInterval = () => 0;
  const { setupServiceWorker } = await import(`../../../site/app/boot.js?load=${++n}`);
  const done = setupServiceWorker({ firstInstallTimeoutMs: 200 });
  await Promise.race([done, new Promise((r) => setTimeout(r, 60))]);
  globalThis.setInterval = realInterval;
  return reloaded;
}

test('a first install reloads once; a page that never becomes isolated is not reloaded again', async () => {
  session.clear();
  assert.equal(await load({ controlled: false, isolated: false }), true);
  for (let i = 0; i < 3; i++) assert.equal(await load({ controlled: true, isolated: false }), false);
  assert.equal(await load({ controlled: false, isolated: false }), false);
});

test('after "delete everything" (Chrome and Edge 159): a guard this page still sees does not cost the reload of the new install', async () => {
  session.clear();
  assert.equal(await load({ controlled: false, isolated: false }), true);
  history.state = { sift: { n: 3 }, siftFresh: true };                         // the wipe removed the guard in the other process
  assert.equal(session.size, 1);                                               // and this one still has it
  assert.equal(await load({ controlled: false, isolated: false }), true);
  assert.deepEqual(history.state, { sift: { n: 3 } });                         // used once, the rest of the state stays
  for (let i = 0; i < 3; i++) for (const controlled of [true, false]) assert.equal(await load({ controlled, isolated: false }), false);
  assert.equal(await load({ controlled: true, isolated: true }), false);
  assert.equal(session.size, 0);
});
