// Is cross-origin isolation worth it? Measures onnxruntime-web (WASM backend) on a Whisper-tiny-shaped
// encoder with 1 thread (what a non-isolated page gets) versus N threads (isolated via sw.js),
// in the real deployment shape: sub-path, no response headers, app CSP, everything self-hosted.
// Also audits that onnxruntime-web, configured as in bench/bench.js, makes no third-party request.
//   node tests/07-threads-bench.mjs [chromium|firefox|webkit]
import fs from 'node:fs';
import path from 'node:path';
import { browsers, buildSite, regenPrecache, reporter, settled, ROOT } from './lib.mjs';
import { startStaticServer } from '../server/static-server.mjs';

const t = reporter('07-threads-bench');
const only = process.argv[2] || 'chromium';
if (!fs.existsSync(path.join(ROOT, 'bench/encoder.onnx'))) { console.log('bench/encoder.onnx missing: run bench/make_model.py first (see FINDINGS.md)'); process.exit(0); }

const site = buildSite('_site-bench');
const app = path.join(site, 'app'), ortSrc = path.join(ROOT, 'node_modules/onnxruntime-web/dist');
fs.mkdirSync(path.join(app, 'vendor/ort'), { recursive: true });
fs.mkdirSync(path.join(app, 'models/bench'), { recursive: true });
const vendored = ['ort.wasm.min.mjs', 'ort-wasm-simd-threaded.mjs', 'ort-wasm-simd-threaded.wasm'];
for (const f of vendored) fs.copyFileSync(path.join(ortSrc, f), path.join(app, 'vendor/ort', f));
fs.copyFileSync(path.join(ROOT, 'bench/encoder.onnx'), path.join(app, 'models/bench/encoder.onnx'));
for (const f of ['bench.html', 'bench.js']) fs.copyFileSync(path.join(ROOT, 'bench', f), path.join(app, f));
regenPrecache(site);
t.info('self-hosted onnxruntime-web 1.31.1 files', vendored.map((f) => `${f} ${(fs.statSync(path.join(ortSrc, f)).size / 1048576).toFixed(2)} MB`).join(', '));

for (const [bname, btype] of Object.entries(browsers)) {
  if (only !== 'all' && only !== bname) continue;
  const tag = `[${bname}]`;
  const server = await startStaticServer({ root: site, prefix: '/file-organize/' });
  const browser = await btype.launch();
  const run = async (label, { coi, threads }) => {
    const ctx = await browser.newContext();
    const reqs = []; ctx.on('request', (r) => reqs.push(r.url()));
    const page = await ctx.newPage();
    const errors = []; page.on('console', (m) => m.type() === 'error' && errors.push(m.text().slice(0, 160)));
    await page.goto(server.url + 'app/' + (coi ? '' : '?coi=0')); await settled(page);       // installs the SW (with or without COI)
    await page.goto(server.url + `app/bench.html?threads=${threads}`);
    await page.waitForFunction(() => globalThis.__bench, null, { timeout: 240000 });
    const b = await page.evaluate(() => __bench);
    const foreign = reqs.filter((u) => !u.startsWith(server.origin) && !u.startsWith('blob:') && !u.startsWith('data:'));
    await ctx.close();
    return { label, ...b, foreign, errors };
  };
  try {
    const rows = [];
    rows.push(await run('not isolated (?coi=0), asks for 4', { coi: false, threads: 4 }));
    for (const n of [1, 2, 4, 8]) rows.push(await run(`isolated, ${n} thread${n > 1 ? 's' : ''}`, { coi: true, threads: n }));
    for (const r of rows) t.info(`${tag} ${r.label}`, r.error ? 'ERROR ' + r.error : `isolated=${r.isolated} threads used=${r.effectiveThreads} | session load ${r.loadMs} ms | inference median ${r.medianMs} ms (min ${r.minMs})`);
    const base = rows[0], one = rows[1], four = rows[3];
    t.ok(!base.error && !base.isolated, `${tag} without isolation onnxruntime-web still runs (single thread)`, `${base.medianMs} ms`);
    t.ok(!four.error && four.isolated && four.medianMs < one.medianMs, `${tag} with isolation, 4 threads beat 1`, `${one.medianMs} ms -> ${four.medianMs} ms = ${(one.medianMs / four.medianMs).toFixed(2)}x`);
    const foreign = rows.flatMap((r) => r.foreign);
    t.ok(foreign.length === 0, `${tag} onnxruntime-web with wasmPaths set made no third-party request`, foreign.slice(0, 3).join(' ') || 'all requests same-origin');
    const errs = rows.flatMap((r) => r.errors);
    t.ok(errs.length === 0, `${tag} no CSP violations / console errors from onnxruntime-web under the app CSP`, errs.slice(0, 2).join(' | '));
  } catch (e) { t.ok(false, `${tag} completed`, String(e).split('\n').slice(0, 2).join(' ')); }
  await browser.close(); await server.close();
}
t.done();
