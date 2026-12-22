// The timing of searches while typing (ui/views/preview/_search.js): when a letter is searched, what a deleted letter
// shows, which answer wins, and what a slow submitted search shows meanwhile. Owner: SEARCH-SPEED.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from '../../../site/app/ui/store.js';
import { controller } from '../../../site/app/ui/views/preview/_search.js';

const nap = (ms) => new Promise((r) => setTimeout(r, ms));
/** Wait for `cond`: the machine that runs this may be busy, so no test counts on a pause being long enough. */
async function until(cond, max = 8000) {
  const end = performance.now() + max;
  while (!cond()) { assert.ok(performance.now() < end, `waited ${max} ms for ${cond}`); await nap(2); }
}
const hit = (id) => ({ id, name: `f${id}.txt`, group: 'documents', kind: 'text' });

/** An engine whose answers take `ms(q, opts)`; like the real ones, a newer search on a channel ends an older one. */
function setup({ ms = () => 5, total = () => 1 } = {}) {
  const calls = [];
  const latest = new Map();
  const engine = {
    async search(q, o) {
      const c = { q, ...o, at: performance.now() };
      calls.push(c);
      const n = (latest.get(o.channel) || 0) + 1;
      latest.set(o.channel, n);
      await nap(ms(q, o));
      if (latest.get(o.channel) !== n && !engine.late) throw Object.assign(new Error('superseded'), { code: 'E_SUPERSEDED' });
      const t = total(q, o);
      return { q, total: t, tier: 'ranked', chips: [], hits: t ? [hit(q.length)] : [], tookMs: performance.now(), mode: o.mode };
    },
    async facets(q) { return { q, kinds: [] }; },
    async setSettings() {},
  };
  const store = createStore();
  store.set({ pills: [], text: '', q: '', settings: {}, sort: 'relevance' });
  const ctl = controller({ engine, store });
  const shown = [];
  store.on('result', (r) => { if (r) shown.push([r.q, r.mode]); });
  return { calls, engine, store, ctl, shown };
}

test('the first letter searches at once, and so does every letter of a fast engine', async () => {
  const { calls, ctl, shown } = setup({ ms: () => 4 });
  ctl.setTiming({ debounceMs: 20000, settleMs: 60000 });     // waiting would fail the test
  for (const w of ['r', 're', 'rep', 'repo']) {
    ctl.input(w);
    await until(() => shown.length && shown.at(-1)[0] === w);
  }
  assert.deepEqual(calls.map((c) => c.q), ['r', 're', 'rep', 'repo']);
  ctl.goHome();
});

test('a slow engine gets no search per letter: letters wait while one is on its way', async () => {
  const { calls, ctl, shown } = setup({ ms: () => 2500 });
  ctl.setTiming({ debounceMs: 2000, settleMs: 60000 });
  for (const w of ['r', 're', 'rep', 'repo', 'repor', 'report']) { ctl.input(w); await nap(10); }
  assert.deepEqual(calls.map((c) => c.q), ['r']);
  await until(() => shown.length && shown.at(-1)[0] === 'report');
  assert.deepEqual(calls.map((c) => c.q), ['r', 'report']);
  ctl.goHome();
});

test('Enter right after a letter makes one search, the submitted one', async () => {
  const { calls, ctl } = setup();
  ctl.input('report');
  await ctl.submit({ field: true });
  await nap(20);
  assert.deepEqual(calls.map((c) => c.mode), ['submit']);
  ctl.goHome();
});

test('deleting a letter shows the kept rows at once, and an equal answer changes nothing', async () => {
  let slow = 5;
  const { ctl, shown, store, calls } = setup({ ms: () => slow });
  ctl.setTiming({ settleMs: 60000 });
  const showing = (q) => () => (store.get('result') || {}).q === q;
  ctl.input('rep'); await until(showing('rep'));
  ctl.input('repo'); await until(showing('repo'));
  slow = 1500;
  ctl.input('rep');
  const t0 = performance.now();
  await until(showing('rep'));
  assert.ok(performance.now() - t0 < 1500, 'before the engine answered');
  const seen = shown.length;
  await until(() => calls.length === 3);                     // the kept rows are checked
  await nap(1700);
  assert.equal(shown.length, seen, 'the same answer is not drawn again');
  ctl.libraryChanged([1]);                                   // the library changed: nothing kept is shown any more
  ctl.input('repo');
  await until(() => calls.filter((c) => c.channel === 'main').length === 4);
  assert.equal(store.get('result').q, 'rep');
  ctl.goHome();
});

test('a slow answer never replaces the one of a newer search', async () => {
  const { ctl, engine, shown } = setup({ ms: (q) => (q === 'rep' ? 1500 : 5) });
  engine.late = true;                                        // an engine that answers even a search that was overtaken
  ctl.setTiming({ debounceMs: 10, settleMs: 60000 });
  ctl.input('rep'); await nap(5);
  ctl.input('repo'); await nap(1800);
  assert.deepEqual(shown.map((x) => x[0]), ['repo']);
  ctl.goHome();
});

test('a submitted search that takes long shows plain rows meanwhile, never an empty list', async () => {
  const slow = { ms: (q, o) => (o.mode === 'submit' ? 1500 : 5) };
  const a = setup(slow);
  const p = a.ctl.setQuery('lease');
  await until(() => a.shown.length);
  await p;
  assert.deepEqual(a.shown, [['lease', 'typing'], ['lease', 'submit']]);
  a.ctl.goHome();
  const b = setup({ ...slow, total: (q, o) => (o.mode === 'submit' ? 3 : 0) });
  await b.ctl.setQuery('lease');
  assert.deepEqual(b.shown, [['lease', 'submit']]);
  b.ctl.goHome();
  const c = setup();                                         // a quick one asks once
  await c.ctl.setQuery('lease');
  await nap(230);
  assert.deepEqual(c.calls.map((x) => x.channel), ['main']);
  c.ctl.goHome();
});
