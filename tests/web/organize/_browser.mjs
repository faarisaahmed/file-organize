// Browser-side helpers for the P10 organize specs: the P07 harness page (real WebEngine + leader, fake stages and
// clients) plus P10's own fixtures served at <app>/__p10__/ (the fault hook). Owner: P10.
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { routeFixtures as routeP07 } from '../engine/_browser.mjs';

export { openHarness, startEngine } from '../engine/_browser.mjs';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');

export async function routeFixtures(context) {
  await routeP07(context);
  await context.route(/\/app\/__p10__\/([\w.-]+)(\?.*)?$/, (route) => {
    const name = new URL(route.request().url()).pathname.split('/').pop();
    const file = path.join(FIX, name);
    if (!existsSync(file)) return route.fulfill({ status: 404, body: 'missing' });
    return route.fulfill({ status: 200, contentType: 'text/javascript; charset=utf-8', body: readFileSync(file) });
  });
}

/** Remove Sift's storage (OPFS /sift, IndexedDB sift) but keep the user's folders (OPFS /p07, /p10). */
export async function clearSift(page, srv, { keepFolders = true } = {}) {
  await page.goto(srv.appUrl + '__p07__/harness.html');
  await page.evaluate(async (keep) => {
    const root = await navigator.storage.getDirectory();
    for (const n of keep ? ['sift'] : ['sift', 'p07', 'p10']) { try { await root.removeEntry(n, { recursive: true }); } catch { /* none */ } }
    await new Promise((r) => { const q = indexedDB.deleteDatabase('sift'); q.onsuccess = q.onerror = q.onblocked = () => r(); });
  }, keepFolders);
}

/** In the page: install helpers on window.__p10 (file listing of a directory handle, batch waiting). */
export async function installPageHelpers(page) {
  await page.evaluate(() => {
    window.__p10 = {
      async files(dir, prefix = '') {
        const out = {};
        for await (const [name, h] of dir.entries()) {
          const p = prefix ? `${prefix}/${name}` : name;
          if (h.kind === 'directory') Object.assign(out, await window.__p10.files(h, p));
          else out[p] = await (await h.getFile()).text();
        }
        return out;
      },
      waitBatch(batchId, ms = 20000) {
        const end = Date.now() + ms;
        return new Promise((resolve, reject) => {
          const tick = () => {
            const ev = window.__p07.events.filter((e) => e.type === 'batch' && e.data.batchId === batchId && e.data.state !== 'applying');
            if (ev.length) return resolve(ev[ev.length - 1].data);
            if (Date.now() > end) return reject(new Error('batch did not finish'));
            setTimeout(tick, 50);
          };
          tick();
        });
      },
      waitNotice(code, ms = 20000, pred = null) {
        const ok = (n) => n && n.code === code && (!pred || pred(n));
        const end = Date.now() + ms;
        return new Promise((resolve, reject) => {
          const tick = async () => {
            const st = await window.__p07.engine.status();
            const n = st.notices.find(ok);
            if (n) return resolve(n);
            const ev = window.__p07.events.filter((e) => e.type === 'notice' && ok(e.data));
            if (ev.length) return resolve(ev[ev.length - 1].data);
            if (Date.now() > end) return reject(new Error(`no notice ${code}`));
            setTimeout(tick, 100);
          };
          tick();
        });
      },
    };
  });
}
