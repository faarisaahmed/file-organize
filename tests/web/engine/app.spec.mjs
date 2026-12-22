// P07 inside the real app shell (docs/SPEC.md §10.1): the UI boots on the real WebEngine, with the service worker
// (cross-origin isolated, offline-capable) and with ?sw=0; no console errors, nothing leaves the origin.
import { test, expect } from 'playwright/test';
import { startServer, openApp } from '../lib.mjs';

let srv;
test.beforeAll(async () => { srv = await startServer(); });
test.afterAll(async () => { if (srv) await srv.close(); });

for (const query of ['', 'sw=0']) {
  test(`real app on the real web engine (${query || 'service worker'})`, async ({ page }) => {
    const app = await openApp(page, srv, { engine: 'web', query });
    const r = await page.evaluate(async () => {
      const e = __sift.engine;
      const s = await e.status();
      return { engine: e.info.engine, roots: s.roots.length, paused: s.queue.paused, home: Object.keys(await e.home()).sort(),
        coi: globalThis.crossOriginIsolated === true, controlled: Boolean(navigator.serviceWorker.controller),
        offline: e.capabilities.offline, ocr: e.capabilities.ocrImages, caps: e.capabilities };
    });
    expect(r).toMatchObject({ engine: 'web', roots: 0, paused: false });
    // v2 (docs/V2-PLAN.md §7.1): + added, kinds, langs
    expect(r.home).toEqual(['added', 'duplicates', 'examples', 'kinds', 'langs', 'recent', 'saved', 'shelves', 'tags', 'unnamed']);
    // §6.5 Chromium column: ML flags are true whether or not a SW controls the page (the rows then say "reload to
    // enable", §3.9); live folders, not snapshots; v1 never uses WebGPU
    expect(r.caps).toMatchObject({ directoryPicker: true, persistentFolderAccess: true, watchFolders: true, snapshotRoots: false,
      organize: true, siftTrash: true, systemTrash: false, ocrImages: true, imageLabels: true, transcribeAudio: true,
      videoText: true, frameExtraction: true, pdfPageRender: true, webgpu: false, serviceWorker: true, fileInput: true,
      nativeFolderDialog: false, privacyNetLog: false, exportIndex: true, autoBackupFile: true, jobsSurviveReload: true });
    if (query === 'sw=0') expect(r).toMatchObject({ controlled: false, offline: false, ocr: true });
    else expect(r).toMatchObject({ coi: true, controlled: true, offline: true, ocr: true, caps: { threads: true } });
    await page.waitForTimeout(1000);
    expect(app.errors).toEqual([]);
    expect(app.requests.external()).toEqual([]);
  });
}
