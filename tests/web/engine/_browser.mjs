// Browser-side helpers for the P07 engine specs: the harness page (the real WebEngine without the UI) served at
// /file-organize/app/__p07__/ by Playwright routes from tests/web/engine/fixtures/. Owner: P07.
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };

/** Serve fixtures/<name> at <app>/__p07__/<name> for every page of the context. */
export async function routeFixtures(context) {
  await context.route(/\/app\/__p07__\/([\w.-]+)(\?.*)?$/, (route) => {
    const name = new URL(route.request().url()).pathname.split('/').pop();
    const file = path.join(FIX, name);
    if (!existsSync(file)) return route.fulfill({ status: 404, body: 'missing' });
    return route.fulfill({ status: 200, contentType: TYPES[path.extname(name)] || 'application/octet-stream', body: readFileSync(file) });
  });
}

export const TEST_MODULES = (srv) => ({
  stages: '__p07__/stages.js', extract: '__p07__/extract.js', ml: '__p07__/ml.js',
});

/** Open the harness page (does not start the engine). */
export async function openHarness(page, srv) {
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  await page.goto(srv.appUrl + '__p07__/harness.html');
  await page.waitForFunction(() => window.__p07ready === true);
  return { errors };
}

/** Start the engine with fake stages/clients and wait for engineInfo. */
export async function startEngine(page, extra = {}) {
  return page.evaluate(async (cfg) => {
    await window.__p07.start({ stages: '__p07__/stages.js', extract: '__p07__/extract.js', ml: '__p07__/ml.js', swControlled: true, ...cfg });
    return window.__p07.info();
  }, extra);
}

/** Clear all Sift-named storage of the origin between tests (OPFS /sift and /p07, IndexedDB sift). */
export async function clearOrigin(page, srv) {
  await page.goto(srv.appUrl + '__p07__/harness.html');
  await page.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    for (const n of ['sift', 'p07']) { try { await root.removeEntry(n, { recursive: true }); } catch { /* none */ } }
    await new Promise((r) => { const q = indexedDB.deleteDatabase('sift'); q.onsuccess = q.onerror = q.onblocked = () => r(); });
  });
}
