// What the browser really does with Windows folders, measured on a real Windows disk. Owner: WINDOWS.
import { test, expect, chromium } from 'playwright/test';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../web/lib.mjs';
import { FULL, HERE, dropFolder, isWin, plainPage, powershell, tempDir } from './_win.mjs';

test.skip(!isWin, 'needs a real Windows disk');
test.describe.configure({ mode: 'serial' });

let tmp;
test.beforeAll(() => { tmp = tempDir('sift-facts-'); });
test.afterAll(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

const list = (page) => page.evaluate(async () => {
  const walk = async (dir, prefix) => {
    const out = {};
    for await (const [name, h] of dir.entries()) {
      if (h.kind === 'directory') { out[prefix + name + '/'] = 'dir'; try { Object.assign(out, await walk(h, prefix + name + '/')); } catch (e) { out[prefix + name + '/'] = `dir ${e.name}: ${e.message}`; } continue; }
      const r = {};
      try { const f = await h.getFile(); r.size = f.size; try { r.read = (await f.text()).length; } catch (e) { r.read = `${e.name}: ${e.message}`; } } catch (e) { r.getFile = `${e.name}: ${e.message}`; }
      out[prefix + name] = r;
    }
    return out;
  };
  return walk(window.__dropped, '');
});

test('names with a tilde, and paths past the Windows limit', async () => {
  const dir = path.join(tmp, 'Long');
  fs.mkdirSync(dir);
  for (const n of ['a~b.txt', 'FILE~1', 'FILE~12.txt', 'my ~ notes.txt', 'long file name ~1 here.txt', 'long file name~2.txt', '~tilde.txt', 'x~', 'report~2.pdf', 'backup.txt~', '~$letter.docx', '~$a very long letter name.docx']) fs.writeFileSync(path.join(dir, n), 'x');
  let deep = dir;
  const made = [];
  for (let i = 0; i < 9; i++) {
    deep = path.join(deep, String(i) + 'd'.repeat(39));
    fs.mkdirSync('\\\\?\\' + deep);
    const f = path.join(deep, `in ${i}.txt`);
    fs.writeFileSync('\\\\?\\' + f, 'deep');
    made.push([i, deep.length, f.length]);
  }
  console.log(`made: ${JSON.stringify(made)}`);
  const env = await plainPage(path.join(tmp, 'p5'));
  try {
    const page = await env.context.newPage();
    await page.goto(env.url);
    expect(await dropFolder(page, dir)).toBe(true);
    const got = await list(page);
    console.log(`FACT long (${FULL}): ${JSON.stringify(Object.fromEntries(Object.entries(got).map(([k, v]) => [k.replace(/d{39}/g, '-'), v])), null, 1)}`);
  } finally { await env.close(); }
});

test('installing the app, and picking a folder in the real dialog', async () => {
  test.setTimeout(6 * 60000);
  const shots = path.join(HERE, '../../test-results/facts');
  fs.mkdirSync(shots, { recursive: true });
  const shot = (n) => powershell('desktop.ps1', ['shot', path.join(shots, `${n}.png`)]).out.trim();
  const dir = path.join(tmp, 'Picked');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'one.txt'), 'one');
  const srv = await startServer();
  const context = await chromium.launchPersistentContext(path.join(tmp, 'p6'), { channel: FULL, headless: false, viewport: { width: 1100, height: 640 } });
  try {
    const page = context.pages()[0] || await context.newPage();
    await page.addInitScript(() => { window.__prompt = null; window.addEventListener('beforeinstallprompt', (e) => { window.__prompt = 'fired'; }); });
    await page.goto(srv.appUrl);
    await page.waitForTimeout(6000);
    const cdp = await context.newCDPSession(page);
    const inst = {};
    for (const m of ['Page.getInstallabilityErrors', 'Page.getAppId']) { try { inst[m] = await cdp.send(m); } catch (e) { inst[m] = e.message; } }
    console.log(`FACT install (${FULL}): prompt ${await page.evaluate(() => window.__prompt)}; ${JSON.stringify(inst)}`);
    console.log(`shot ${shot('app')}`);
    // the real folder dialog, read and then write
    await page.evaluate(() => { document.body.addEventListener('click', () => {
      window.__picked = null;
      showDirectoryPicker({ mode: 'readwrite', id: 'facts' }).then(async (h) => { window.__h = h; window.__picked = `${h.name} read ${await h.queryPermission({ mode: 'read' })} write ${await h.queryPermission({ mode: 'readwrite' })}`; }, (e) => { window.__picked = `${e.name}: ${e.message}`; });
    }, { once: true, capture: true }); });
    await page.mouse.click(5, 5);
    const pick = spawnSync('pwsh', ['-NoProfile', '-File', path.join(HERE, 'desktop.ps1'), 'pick', dir], { encoding: 'utf8' });
    console.log(`pick: ${pick.stdout} ${pick.stderr}`);
    await page.waitForTimeout(2500);
    console.log(`shot ${shot('after-pick')}`);
    console.log(powershell('desktop.ps1', ['buttons']).out);
    console.log(powershell('desktop.ps1', ['press', '^(View files|Edit files|Save changes|Allow|Allow this time)$', '-Seconds', '6']).out);
    await page.waitForTimeout(1500);
    console.log(`shot ${shot('after-allow')}`);
    console.log(`FACT picker (${FULL}): ${await page.evaluate(() => window.__picked)}`);
    // install through the protocol, then the app window
    const b = await context.browser()?.newBrowserCDPSession().catch(() => null) || cdp;
    const id = inst['Page.getAppId'] && inst['Page.getAppId'].appId;
    for (const [m, a] of [['PWA.install', { manifestId: id, installUrlOrBundleUrl: srv.appUrl }], ['PWA.launch', { manifestId: id }]]) {
      try { console.log(`${m}: ${JSON.stringify(await b.send(m, a))}`); } catch (e) { console.log(`${m} failed: ${e.message}`); }
      await page.waitForTimeout(3000);
    }
    console.log(`shot ${shot('installed')}`);
    for (const p of context.pages()) console.log(`page ${p.url()} standalone ${await p.evaluate(() => matchMedia('(display-mode: standalone)').matches).catch((e) => e.message)}`);
  } finally { await context.close().catch(() => {}); await srv.close(); }
});
