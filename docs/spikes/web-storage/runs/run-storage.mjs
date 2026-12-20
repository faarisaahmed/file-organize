// persist()/estimate()/"Delete all data" in Chromium, Firefox, WebKit (persistent profiles = normal browsing).
//   PLAYWRIGHT_BROWSERS_PATH=../_playwright node runs/run-storage.mjs
import { BROWSERS, startServer, recordRequests, waitResult, save, spike } from './lib.mjs';
import fs from 'node:fs'; import path from 'node:path';
const srv = await startServer(47618); const out = {};
for (const name of ['chromium', 'firefox', 'webkit']) {
  const dir = path.join(spike, 'results', 'profile-storage-' + name); fs.rmSync(dir, { recursive: true, force: true });
  let ctx;
  try {
    ctx = await BROWSERS[name].launchPersistentContext(dir, name === 'firefox' ? { firefoxUserPrefs: { 'permissions.default.persistent-storage': 1 } } : {});
    const rec = recordRequests(ctx, srv.origin);
    const page = ctx.pages()[0] || await ctx.newPage();
    await page.goto(srv.base + 'storage.html');
    out[name] = { version: ctx.browser()?.version(), ...(await waitResult(page, 60000)), thirdParty: rec.thirdParty() };
  } catch (e) { out[name] = { error: String(e) }; }
  await ctx?.close().catch(() => {});
}
save('storage.json', out); console.log(JSON.stringify(out, null, 1)); srv.stop();
