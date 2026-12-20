// Index + query benchmark in a real browser against the header-less sub-path server.
//   node runs/run-bench.mjs [browser=chromium] [n=20000] ["extra=query&params"] [port]
// Records: wall time per phase, CPU seconds of the renderer process per phase (Chromium, via CDP SystemInfo -
// the machine was heavily loaded by other jobs, so CPU time is the comparable number), peak RSS, every request
// made (must all be same-origin), and compares hit counts / top-10 with the native Python reference.
import { BROWSERS, startServer, recordRequests, save, spike } from './lib.mjs';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
const [bname = 'chromium', n = '20000', extra = '', port = '47612'] = process.argv.slice(2);
const srv = await startServer(Number(port));
// SIFT_PROFILE=<dir>: use a persistent profile (normal storage quota; Playwright's default contexts are
// incognito-like and get a ~1 GB quota in Chromium, too small for the 100k corpus).
let browser, ctx;
if (process.env.SIFT_PROFILE) { fs.rmSync(process.env.SIFT_PROFILE, { recursive: true, force: true }); ctx = await BROWSERS[bname].launchPersistentContext(process.env.SIFT_PROFILE); browser = ctx.browser() || { version: () => 'persistent', close: () => ctx.close(), newBrowserCDPSession: null }; }
else { browser = await BROWSERS[bname].launch(); ctx = await browser.newContext(); }
const rec = recordRequests(ctx, srv.origin);
const page = await ctx.newPage();
const errors = []; page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); }); page.on('pageerror', e => errors.push(String(e)));
let cdp = null; if (bname === 'chromium') cdp = await browser.newBrowserCDPSession();   // SystemInfo.* only exists on the browser target
const procs = async () => {
  if (!cdp) return null;
  const { processInfo } = await cdp.send('SystemInfo.getProcessInfo');
  const o = { rendererCpu: 0, browserCpu: 0, otherCpu: 0, rendererRssMb: 0 };
  for (const p of processInfo) {
    if (p.type === 'renderer') { o.rendererCpu += p.cpuTime; try { o.rendererRssMb += Number(execSync(`ps -o rss= -p ${p.id}`).toString().trim()) / 1024; } catch {} }
    else if (p.type === 'browser') o.browserCpu += p.cpuTime; else o.otherCpu += p.cpuTime;
  }
  return o;
};
const t0 = Date.now();
await page.goto(`${srv.base}bench.html?n=${n}${extra ? '&' + extra : ''}`);
const phases = []; let last = null, peakRss = 0, lastLog = 0;
for (;;) {
  const s = await page.evaluate(() => ({ phase: window.__phase, progress: window.__progress, done: window.__result !== undefined }));
  const p = await procs();
  if (p) peakRss = Math.max(peakRss, p.rendererRssMb);
  if (s.phase !== last) { phases.push({ phase: s.phase, t: (Date.now() - t0) / 1000, ...(p || {}) }); last = s.phase; }
  if (s.progress && Date.now() - lastLog > 15000) { console.error(`  [${bname}] ${s.phase} ${s.progress.done}/${s.progress.total} ${s.progress.sec?.toFixed(0)}s rss=${p?.rendererRssMb.toFixed(0)}MB`); lastLog = Date.now(); }
  if (s.done) break;
  await page.waitForTimeout(500);
}
const R = await page.evaluate(() => window.__result);
const phaseCpu = {};
for (let i = 0; i + 1 < phases.length; i++) phaseCpu[phases[i].phase] = { wallSec: +(phases[i + 1].t - phases[i].t).toFixed(1),
  rendererCpuSec: cdp ? +(phases[i + 1].rendererCpu - phases[i].rendererCpu).toFixed(1) : null, browserCpuSec: cdp ? +(phases[i + 1].browserCpu - phases[i].browserCpu).toFixed(1) : null };
const out = { browser: bname, version: browser.version(), n: Number(n), extra, loadavg: execSync('sysctl -n vm.loadavg').toString().trim(), result: R, phaseCpu, peakRendererRssMb: Math.round(peakRss),
  requests: rec.all.length, requestSample: [...new Set(rec.all.map(r => r.url.replace(srv.origin, '')))].slice(0, 30), thirdPartyRequests: rec.thirdParty(), consoleErrors: errors.slice(0, 10) };
// compare with the native reference built from the same corpus
const refFile = path.join(spike, 'results', `native-${n}.json`);
if (fs.existsSync(refFile) && R.queries) {
  const ref = JSON.parse(fs.readFileSync(refFile));
  out.native = { sqlite: ref.sqlite, index_wall_s: ref.index_wall_s, index_cpu_s: ref.index_cpu_s, db_mb: ref.db_mb, vocab_s: ref.vocab_s, optimize_s: ref.optimize_s };
  out.parity = R.queries.map((q, i) => { const r = ref.queries[i];
    return { q: q.q, total: q.total, nativeTotal: r.total, sameTotal: q.total === r.total, sameTop10: JSON.stringify(q.top) === JSON.stringify(r.top) && JSON.stringify(q.terms ?? null) === JSON.stringify(r.terms ?? null),
      wasmMedianMs: q.medianMs, wasmFirstMs: q.firstMs, nativeMedianMs: r.medianMs }; });
}
save(`bench-${bname}-${n}${extra ? '-' + extra.replace(/[^a-z0-9]+/gi, '_') : ''}.json`, out);
await ctx.close(); await browser.close?.(); srv.stop();
const { queries, ...rest } = R;
console.log(JSON.stringify({ ...rest, phaseCpu, peakRendererRssMb: out.peakRendererRssMb, native: out.native, thirdParty: out.thirdPartyRequests, errors: out.consoleErrors }, null, 1));
if (out.parity) { console.log('query'.padEnd(46), 'total'.padStart(7), 'same?', 'top10?', 'wasm ms(first/median)', 'native ms');
  for (const p of out.parity) console.log(p.q.padEnd(46).slice(0, 46), String(p.total).padStart(7), p.sameTotal ? ' yes ' : ' NO  ', p.sameTop10 ? ' yes  ' : ' NO   ', String(p.wasmFirstMs).padStart(9), String(p.wasmMedianMs).padStart(9), String(p.nativeMedianMs).padStart(9)); }
