// Helpers for the P12 sheet specs (tests/web/ui/sheets-*.spec.mjs). Owner: P12.
// Not a spec (playwright only runs *.spec.mjs).
import { startServer, openApp } from '../lib.mjs';

export { startServer };

/**
 * Open the app on the FakeEngine (which speaks the §11.6 planOrganize request shapes itself). Also exposes
 * `__p12.actions` (the real ui/actions.js module).
 */
export async function open(page, srv, fake = {}, opts = {}) {
  const app = await openApp(page, srv, { fake, ...opts });
  await page.evaluate(async () => {
    globalThis.__p12 = { actions: await import(new URL('ui/actions.js', document.baseURI).href) };
  });
  return app;
}

/** planOrganize requests exactly as the UI sent them (§11.6 shapes). */
export async function planReqs(page) {
  return page.evaluate(() => globalThis.__siftFake.calls.filter((c) => c.method === 'planOrganize').map((c) => c.args[0]));
}

/** Calls made to the fake engine, optionally filtered by method. */
export async function calls(page, method) {
  return page.evaluate((m) => globalThis.__siftFake.calls.filter((c) => !m || c.method === m), method);
}

/** A Root object. */
export function root(over = {}) {
  return { id: 1, kind: 'path', name: 'Documents', path: '/Users/u/Documents', state: 'ok', fileCount: 120, lastScanAt: 1797690000,
    snapshotAt: null, removable: false, volumeName: 'Macintosh HD', attention: null, settings: { exclude: [], namesOnly: [] }, ...over };
}

/** Replace the fake's roots (its state and the store, through a `roots` event). */
export async function setRoots(page, roots) {
  await page.evaluate((rs) => { __siftFake.state.roots = rs; __sift.engine.emit('roots', JSON.parse(JSON.stringify(rs))); }, roots);
}

/** Make the page say that it runs on this computer ('Windows' | 'macOS' | 'Linux'); before open(). The "Desktop Chrome"
 *  device of the specs says Windows on every runner. */
export async function onPlatform(page, platform) {
  await page.addInitScript((p) => {
    Object.defineProperty(Navigator.prototype, 'platform', { configurable: true, get: () => ({ Windows: 'Win32', macOS: 'MacIntel', Linux: 'Linux x86_64' })[p] });
    Object.defineProperty(Navigator.prototype, 'userAgentData', { configurable: true, get: () => ({ platform: p, mobile: false, brands: [] }) });
  }, platform);
}
