// Two-tab behaviour of the opfs-sahpool database + the Web Locks leader election.
//   node runs/run-tabs.mjs [browser=chromium]
import { BROWSERS, startServer, save } from './lib.mjs';
const bname = process.argv[2] || 'chromium';
const srv = await startServer(47613);
const browser = await BROWSERS[bname].launch();
const ctx = await browser.newContext();
const out = { browser: bname, version: browser.version() };
const open = async (qs = '') => { const p = await ctx.newPage(); await p.goto(srv.base + 'tabs.html' + qs); await p.waitForFunction(() => window.__ready, null, { timeout: 30000 }); return p; };
const doc = (i, text) => ({ path: `/Users/u/Documents/tab-test-${i}.txt`, kind: 'document', size: 100, mtime: 1797000000 + i, content: text, tags: ['work'] });
const cq = m => ({ cq: { match: m, where: '1', params: [] }, limit: 10 });
try {
  const A = await open();
  out.tabA = await A.evaluate(() => ({ ready: window.__ready, role: window.role }));
  await A.evaluate(d => window.call('wipe').then(() => window.call('reopen')).then(() => window.call('upsertMany', { recs: d })), [doc(1, 'alpha walrus invoice'), doc(2, 'beta walrus passport'), doc(3, 'gamma tangerine')]);

  // (1) What happens WITHOUT coordination: a second tab opening the same pool directly.
  const raw = await open('?solo=1');
  out.secondTabWithoutElection = await raw.evaluate(() => window.__ready);
  await raw.close();

  // (2) With the election: tab B becomes a follower and its requests are served by tab A's worker.
  const B = await open();
  out.tabB = await B.evaluate(() => ({ ready: window.__ready, role: window.role }));
  out.followerSearch = await B.evaluate(a => window.call('search', a).then(r => ({ total: r.total, names: r.results.map(x => x.name), snippet: r.results[0]?.snippet?.html })), cq('"walrus"'));
  await B.evaluate(d => window.call('upsertMany', { recs: d }), [doc(4, 'delta walrus written by the follower tab')]);
  out.leaderSeesFollowerWrite = await A.evaluate(a => window.call('search', a).then(r => r.total), cq('"walrus"'));
  out.latency = { leaderMedianMs: await A.evaluate(a => window.timeCall('search', a), cq('"walrus"')), followerMedianMs: await B.evaluate(a => window.timeCall('search', a), cq('"walrus"')) };

  // (3) Fail-over: close the leader tab while the follower has a request in flight.
  const inflight = B.evaluate(a => { const t = performance.now(); return Promise.all([1, 2, 3, 4, 5].map(() => window.call('search', a))).then(rs => ({ totals: rs.map(r => r.total), ms: Math.round(performance.now() - t) })); }, cq('"walrus"'));
  const t0 = Date.now();
  await A.close();
  await B.waitForFunction(() => window.role === 'leader', null, { timeout: 30000 });
  out.failoverMs = Date.now() - t0;
  out.inflightDuringFailover = await inflight;
  out.afterFailover = await B.evaluate(a => window.call('search', a).then(r => ({ total: r.total, role: window.role })), cq('"walrus"'));
  out.eventsB = await B.evaluate(() => window.events.map(e => ({ event: e.event, role: e.role, t: e.t })));

  // (4) A third tab joins the new leader; then reload of the only tab keeps the data.
  const C = await open();
  out.tabC = await C.evaluate(a => window.call('search', a).then(r => ({ role: window.role, total: r.total })), cq('"walrus"'));
  await C.close(); await B.reload(); await B.waitForFunction(() => window.__ready, null, { timeout: 30000 });
  out.afterReload = await B.evaluate(a => window.call('search', a).then(r => ({ role: window.role, total: r.total })), cq('"walrus"'));
  await B.evaluate(() => window.call('wipe'));
} catch (e) { out.error = String(e && e.stack || e); }
await browser.close(); srv.stop();
save(`tabs-${bname}.json`, out); console.log(JSON.stringify(out, null, 1));
