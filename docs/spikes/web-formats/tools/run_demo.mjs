// run_demo.mjs - serves the site exactly like GitHub Pages would (sub-path, no special headers) and drives the automated
// suite in site/demo.js with Playwright.  Records EVERY network request of the page and its workers.
//   PLAYWRIGHT_BROWSERS_PATH=../_playwright node tools/run_demo.mjs [chromium|webkit|firefox ...] [--only=<substring>]
// Output: results/<browser>.json (measurements) and results/<browser>.requests.json (the network log), plus a summary.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as pw from 'playwright';
import { startServer } from './serve.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8787 + Math.floor(Math.random() * 500);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const names = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const only = (process.argv.find((a) => a.startsWith('--only=')) || '').slice(7);
// --no-route: do not install the abort-everything-foreign interceptor (the request log still records everything).
// Needed for honest WebKit timings: WebKit sends every blob: read (File.slice().arrayBuffer()) through Playwright's
// route handler, which made blob-heavy work ~10-100x slower in the instrumented run.
const noRoute = process.argv.includes('--no-route');
const suffix = noRoute ? '-noroute' : '';
const server = await startServer(PORT);
fs.mkdirSync(path.join(ROOT, 'results'), { recursive: true });

for (const name of names.length ? names : ['chromium']) {
  let browser;
  try { browser = await pw[name].launch(); } catch (e) { console.log(`${name}: cannot launch (${String(e).split('\n')[0]})`); continue; }
  const context = await browser.newContext();
  const requests = [], blocked = [], consoleErrors = [];
  // belt and braces: nothing may leave this machine (blob:/data: are local; WebKit routes them through here too).  Anything not addressed to our own server is aborted - and recorded.
  if (!noRoute) await context.route('**/*', (route) => { const u = route.request().url(); if (u.startsWith(ORIGIN) || u.startsWith('blob:') || u.startsWith('data:')) return route.continue(); blocked.push(u); return route.abort(); });
  context.on('request', (r) => requests.push({ url: r.url(), type: r.resourceType(), worker: !!r.serviceWorker?.() }));
  const page = await context.newPage();
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text().slice(0, 300)); });
  page.on('pageerror', (e) => consoleErrors.push('pageerror: ' + String(e).slice(0, 300)));
  const t0 = Date.now();
  await page.goto(`${ORIGIN}/file-organize/?auto=1${only ? '&only=' + encodeURIComponent(only) : ''}`);
  let R;
  try { await page.waitForFunction(() => window.__done === true, null, { timeout: 20 * 60 * 1000, polling: 500 }); R = await page.evaluate(() => window.__results); } catch (e) { R = await page.evaluate(() => window.__results).catch(() => ({})); R.fatal = 'suite did not finish: ' + String(e).split('\n')[0]; }
  R.browser = { name, version: browser.version() }; R.wallSeconds = (Date.now() - t0) / 1000; R.consoleErrors = consoleErrors.slice(0, 40);
  const sameOrigin = requests.filter((r) => r.url.startsWith(ORIGIN + '/file-organize/')), other = requests.filter((r) => !r.url.startsWith(ORIGIN) && !r.url.startsWith('blob:') && !r.url.startsWith('data:'));
  const app = sameOrigin.filter((r) => !r.url.includes('/samples/') && !r.url.includes('/samples_code/'));
  const size = (u) => { try { const rel = decodeURIComponent(new URL(u).pathname.slice('/file-organize/'.length)); return fs.statSync(path.join(ROOT, 'site', rel || 'index.html')).size; } catch { return 0; } };
  const uniq = [...new Set(app.map((r) => r.url))];
  R.network = { total: requests.length, sameOrigin: sameOrigin.length, blobOrData: requests.filter((r) => r.url.startsWith('blob:') || r.url.startsWith('data:')).length, thirdPartyAttempted: other.map((r) => r.url), abortedByHarness: blocked,
    appAssets: uniq.length, appAssetBytes: uniq.reduce((a, u) => a + size(u), 0), compareBytes: uniq.filter((u) => u.includes('/compare/')).reduce((a, u) => a + size(u), 0) };
  fs.writeFileSync(path.join(ROOT, 'results', `${name}${suffix}.json`), JSON.stringify(R, null, 1));
  fs.writeFileSync(path.join(ROOT, 'results', `${name}${suffix}.requests.json`), JSON.stringify(uniq.map((u) => ({ url: u.replace(ORIGIN, ''), bytes: size(u) })).concat(other.map((r) => ({ THIRD_PARTY_ATTEMPT: r.url }))), null, 1));
  await browser.close();

  // ---- summary
  console.log(`\n===== ${name} ${R.browser.version} (${R.wallSeconds.toFixed(0)} s) =====`);
  if (R.fatal) console.log('FATAL', R.fatal);
  const rows = Array.isArray(R.samples) ? R.samples : [];
  const bad = rows.filter((r) => !r.pass);
  console.log(`samples: ${rows.length - bad.length}/${rows.length} pass`);
  for (const r of bad) console.log(`  FAIL ${r.file}: kind=${r.kind}/${r.expectedKind} method=${r.method} ${r.error ? 'error=' + String(r.error).slice(0, 140) : ''} ${r.missing?.length ? 'missing=' + JSON.stringify(r.missing) : ''} ${r.present?.length ? 'present=' + JSON.stringify(r.present) : ''} title=${JSON.stringify(r.title)}`);
  for (const k of ['pdf', 'thumbnails', 'mainThreadPreviews', 'highlight', 'robustness', 'csp']) console.log(k + ':', JSON.stringify(R[k])?.slice(0, 1800));
  if (R.languages) console.log(`languages: ${R.languages.correct}/${R.languages.files} in ${R.languages.ms} ms`, R.languages.wrong, R.languages.error || '');
  if (R.compare) for (const [k, v] of Object.entries(R.compare)) console.log('compare.' + k + ':', JSON.stringify(k === 'detect' ? { ...v, rows: undefined } : v).slice(0, 900));
  console.log('network:', JSON.stringify({ ...R.network, thirdPartyAttempted: R.network.thirdPartyAttempted }));
  console.log('features:', JSON.stringify(R.features), 'sectionMs:', JSON.stringify(R.sectionMs));
  if (consoleErrors.length) console.log('console errors:', consoleErrors.slice(0, 8));
}
server.close();
