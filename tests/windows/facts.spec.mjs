// What the browser really does with Windows folders, measured on a real Windows disk. Owner: WINDOWS.
import { test, expect, chromium } from 'playwright/test';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../web/lib.mjs';
import { FULL, dropFolder, isWin, plainPage, powershell, tempDir } from './_win.mjs';

test.skip(!isWin, 'needs a real Windows disk');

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
  for (const n of ['a~b.txt', '12345~789.txt', '123~567.txt', 'FILE~1', 'FILE~12.txt', 'my ~ notes.txt', 'long file name ~1 here.txt', 'long file name~2.txt', '~tilde.txt', 'x~', 'report~2.pdf', 'backup.txt~', '~$letter.docx', '~$a very long letter name.docx']) fs.writeFileSync(path.join(dir, n), 'x');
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

test('move(): the modified date and the mark of the web, by extension', async () => {
  test.skip(FULL !== 'chromium', 'a headless installed browser never answers the question for write access; desktop.spec.mjs does this in a window');
  const dir = path.join(tmp, 'Dates');
  fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
  const when = new Date(Date.UTC(2024, 2, 3, 10));
  const CASES = { 'same.txt': 'same2.txt', 'other.txt': '.other.sift-1.tmp', 'bare': 'bare2', 'upper.TXT': 'upper2.txt', 'dot.txt': '.dot.sift-1.tmp.txt', 'sheet.pdf': 'sheet2.pdf', 'run.ps1': 'run2.ps1', 'a.tar.gz': 'b.tar.gz' };
  for (const n of Object.keys(CASES)) { fs.writeFileSync(path.join(dir, n), 'x'); fs.utimesSync(path.join(dir, n), when, when); fs.writeFileSync(path.join(dir, `far ${n}`), 'x'); fs.utimesSync(path.join(dir, `far ${n}`), when, when); }
  const env = await plainPage(path.join(tmp, 'p6'));                   // only its page address is used
  const browser = await chromium.launch({ args: ['--enable-experimental-web-platform-features'] });
  try {
    const page = await browser.newPage();
    await page.goto(env.url);
    expect(await dropFolder(page, dir)).toBe(true);
    const out = await page.evaluate(async (cases) => {
      const d = window.__dropped;
      if ((await d.requestPermission({ mode: 'readwrite' })) !== 'granted') return 'no permission';
      const sub = await d.getDirectoryHandle('sub');
      const r = {};
      for (const [a, b] of Object.entries(cases)) {
        try { await (await d.getFileHandle(a)).move(b); r[a] = 'ok'; } catch (e) { r[a] = `${e.name}: ${e.message}`; }
        try { await (await d.getFileHandle(`far ${a}`)).move(sub, b); r[`far ${a}`] = 'ok'; } catch (e) { r[`far ${a}`] = `${e.name}: ${e.message}`; }
      }
      return r;
    }, CASES);
    const look = (f) => {
      if (!fs.existsSync(f)) return 'missing';
      let mark = 'no mark';
      try { mark = fs.readFileSync(`${f}:Zone.Identifier`, 'utf8').replace(/\r?\n/g, ' '); } catch { /* none */ }
      return `${fs.statSync(f).mtimeMs === when.getTime() ? 'date kept' : 'DATE CHANGED'}, ${mark}`;
    };
    const seen = Object.fromEntries(Object.entries(CASES).flatMap(([a, b]) => [[`${a} -> ${b}`, look(path.join(dir, b))], [`${a} -> sub/${b}`, look(path.join(dir, 'sub', b))]]));
    console.log(`FACT dates (${FULL}): ${JSON.stringify({ out, seen }, null, 1)}`);
  } finally { await browser.close(); await env.close(); }
});

test('after the page side of "delete everything" and a reload the app is isolated again', async () => {
  test.setTimeout(180000);
  const dist = path.join(tmp, 'dist');
  execFileSync(process.execPath, ['tools/build-site.mjs', '--out', dist], { stdio: 'pipe' });
  const srv = await startServer({ root: dist });
  const context = await chromium.launchPersistentContext(path.join(tmp, 'p7'), { channel: FULL, headless: true });
  try {
    const page = await context.newPage();
    const look = () => page.evaluate(async () => ({ isolated: crossOriginIsolated, controller: Boolean(navigator.serviceWorker.controller), guard: sessionStorage.getItem('sift.coiReload'),
      regs: (await navigator.serviceWorker.getRegistrations()).map((r) => [r.installing, r.waiting, r.active].map((w) => w && w.state)), caches: await caches.keys(), nav: performance.getEntriesByType('navigation')[0].type })).catch((e) => String(e).slice(0, 80));
    const ready = () => page.waitForFunction(() => Boolean(navigator.serviceWorker.controller) && crossOriginIsolated, null, { timeout: 30000 }).then(() => true, () => false);
    // what every page load sees and does, kept across the reloads
    await page.addInitScript(() => {
      const log = (x) => { const a = JSON.parse(localStorage.getItem('probe') || '[]'); a.push(`${Math.round(performance.now())} ${x}`); localStorage.setItem('probe', JSON.stringify(a)); };
      const sw = navigator.serviceWorker;
      log(`LOAD ${performance.getEntriesByType('navigation')[0].type} isolated=${crossOriginIsolated} controller=${sw.controller && sw.controller.state} guard=${sessionStorage.getItem('sift.coiReload')} state=${JSON.stringify(history.state)}`);
      sw.addEventListener('controllerchange', () => log(`controllerchange ${sw.controller && sw.controller.state}`));
      const set = Storage.prototype.setItem;
      Storage.prototype.setItem = function (k, v) { set.call(this, k, v); if (k === 'sift.coiReload') log(`guard := ${v} isolated=${crossOriginIsolated} controller=${sw.controller && sw.controller.state}`); };
      const del = Storage.prototype.removeItem;
      Storage.prototype.removeItem = function (k) { del.call(this, k); if (k === 'sift.coiReload') log(`guard removed, now ${this.getItem(k)}`); };
      const rep = history.replaceState;
      history.replaceState = function (st, ...a) { rep.call(this, st, ...a); log(`state := ${JSON.stringify(st)}`); };
      const reg = ServiceWorkerContainer.prototype.register;
      ServiceWorkerContainer.prototype.register = async function (...a) { const r = await reg.apply(this, a); log(`registered ${[r.installing, r.waiting, r.active].map((w) => w && w.state)}`); return r; };
      addEventListener('pagehide', () => log('pagehide'));
    });
    const out = {};
    for (const how of ['reload', 'location.reload']) {
      await page.goto(srv.appUrl);
      const first = await ready();
      await page.evaluate(() => localStorage.setItem('probe', '[]'));
      await page.evaluate(async () => { const { wipePageSide } = await import(new URL('./engine/web/storage.js', location.href).href); await wipePageSide({ scope: new URL('./', location.href).href }); });
      const wiped = await look();
      if (how === 'reload') await page.reload(); else { await page.evaluate(() => { location.reload(); }); await page.waitForTimeout(500); }
      const soon = await look();
      const again = await ready();
      out[how] = { first, wiped, soon, again, end: await look(), log: await page.evaluate(() => JSON.parse(localStorage.getItem('probe'))) };
    }
    console.log(`FACT isolation (${FULL}): ${JSON.stringify(out, null, 1)}`);
    console.log(`SHORT isolation (${FULL}): ${JSON.stringify(Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v.log])), null, 1)}`);
    for (const how of Object.keys(out)) expect(out[how].again, how).toBe(true);
  } finally { await context.close(); await srv.close(); }
});

test('which folders the browser hands out', async () => {
  const home = os.homedir();
  const docs = path.join(home, 'Documents', 'Sift facts');
  fs.mkdirSync(docs, { recursive: true });
  for (const n of ['Downloads', 'Desktop', 'Pictures', 'Music', 'Videos', 'OneDrive']) fs.mkdirSync(path.join(home, n), { recursive: true });
  const env = await plainPage(path.join(tmp, 'p1'));
  try {
    const out = {};
    const dirs = [tmp, home, ...['Desktop', 'Documents', 'Downloads', 'Pictures', 'Music', 'Videos', 'OneDrive', 'AppData', 'AppData\\Roaming', 'AppData\\Local', 'AppData\\Local\\Temp'].map((n) => path.join(home, n)),
      docs, 'C:\\', 'D:\\', 'C:\\Users', 'C:\\Users\\Public', 'C:\\Windows', 'C:\\Windows\\Fonts', 'C:\\Program Files', 'C:\\Program Files (x86)', 'C:\\ProgramData', 'C:\\Program Files\\Common Files'];
    for (const d of dirs) {
      const page = await env.context.newPage();
      await page.goto(env.url);
      out[d.replace(home, '~')] = (await dropFolder(page, d, 3000)) ? `allowed as ${JSON.stringify(await page.evaluate(() => window.__dropped.name))}` : 'refused';
      await page.close().catch(() => {});
    }
    console.log(`FACT folders (${FULL} ${env.context.browser()?.version() || ''}): ${JSON.stringify(out, null, 1)}`);
  } finally { await env.close(); fs.rmSync(docs, { recursive: true, force: true }); }
});

test('what a Windows folder looks like to the page', async () => {
  const dir = path.join(tmp, 'Listing');
  fs.mkdirSync(path.join(dir, '$RECYCLE.BIN'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'System Volume Information'));
  fs.mkdirSync(path.join(dir, 'AppData'));
  for (const n of ['plain.txt', 'desktop.ini', 'Thumbs.db', '~$letter.docx', 'app.lnk', 'site.url', 'x.scf', 'x.local', '$RECYCLE.BIN\\$RABC.txt', 'AppData\\a.txt', 'locked.txt', 'pagefile.sys', 'NTUSER.DAT']) fs.writeFileSync(path.join(dir, n), 'x');
  for (const n of ['CON', 'nul.txt', 'dot.', 'space ']) { try { fs.writeFileSync(`\\\\?\\${path.join(dir, 'plain.txt').slice(0, -9)}${n}`, 'x'); } catch (e) { console.log(`cannot make ${JSON.stringify(n)}: ${e.message}`); } }
  fs.symlinkSync(path.join(dir, 'AppData'), path.join(dir, 'junction'), 'junction');
  fs.symlinkSync(dir, path.join(dir, 'loop'), 'junction');
  console.log(`node sees: ${JSON.stringify(fs.readdirSync(dir))}`);
  const lock = spawn('pwsh', ['-NoProfile', '-Command', `$f=[IO.File]::Open('${path.join(dir, 'locked.txt')}','Open','ReadWrite','None'); 'locked'; Start-Sleep 120`]);
  await new Promise((r) => lock.stdout.once('data', r));
  const env = await plainPage(path.join(tmp, 'p2'));
  try {
    const page = await env.context.newPage();
    await page.goto(env.url);
    expect(await dropFolder(page, dir)).toBe(true);
    const got = await Promise.race([list(page), new Promise((r) => setTimeout(() => r('listing did not end in 30 s'), 30000))]);
    console.log(`FACT listing (${FULL}): ${JSON.stringify(got, null, 1)}`);
  } finally { lock.kill(); await env.close(); }
});

test('online-only files', async () => {
  const dir = path.join(tmp, 'OneDrive');
  const made = powershell('cloud-placeholders.ps1', ['create', dir]);
  console.log(`placeholders: ${JSON.stringify(made)}`);
  const env = await plainPage(path.join(tmp, 'p3'));
  try {
    const page = await env.context.newPage();
    await page.goto(env.url);
    console.log(`dropped: ${await dropFolder(page, dir)}`);
    console.log(`FACT online-only (${FULL}): ${JSON.stringify(await list(page), null, 1)}`);
  } finally { await env.close(); console.log(JSON.stringify(powershell('cloud-placeholders.ps1', ['remove', dir]))); }
});

test('names, moves and long paths when writing', async () => {
  test.skip(FULL !== 'chromium', 'a headless installed browser never answers the question for write access; desktop.spec.mjs does this in a window');
  const dir = path.join(tmp, 'Write');
  fs.mkdirSync(dir);
  for (const n of ['a.txt', 'b.txt', 'c.txt', 'locked.txt', 'Case.txt', 'open.txt']) fs.writeFileSync(path.join(dir, n), n);
  const lock = spawn('pwsh', ['-NoProfile', '-Command', `$f=[IO.File]::Open('${path.join(dir, 'locked.txt')}','Open','ReadWrite','None'); $g=[IO.File]::Open('${path.join(dir, 'open.txt')}','Open','ReadWrite','Read'); 'locked'; Start-Sleep 120`]);
  await new Promise((r) => lock.stdout.once('data', r));
  const srv = await plainPage(path.join(tmp, 'p4'));                  // only its page address is used
  const browser = await chromium.launch({ args: ['--enable-experimental-web-platform-features'] });
  try {
    const page = await browser.newPage();
    await page.goto(srv.url);
    expect(await dropFolder(page, dir)).toBe(true);
    const got = await page.evaluate(async () => {
      const root = window.__dropped;
      const out = { grant: await root.requestPermission({ mode: 'readwrite' }) };
      const t = async (k, fn) => { try { out[k] = (await fn()) ?? 'ok'; } catch (e) { out[k] = `${e.name}: ${e.message}`; } };
      for (const n of ['CON', 'con.txt', 'COM1.log', 'NUL.tar.gz', 'COM0', 'CONIN$', 'aux .txt', 'dot.', 'dots..', 'space ', 'a?b.txt', 'a*b', 'a<b', 'a>b', 'a|b', 'a"b', 'a:b', 'a\\b', 'tab\tx', 'x.lnk', 'x.url', 'x.scf', 'x.local', 'desktop.ini', 'thumbs.db', ' lead', '.dot', 'com¹', 'x.{645FF040-5081-101B-9F08-00AA002F954E}', 'FILE~1', 'x.exe', 'x.ps1', 'n'.repeat(255)]) {
        await t(`file ${n.slice(0, 40)}`, async () => { await root.getFileHandle(n, { create: true }); });
        await t(`dir ${n.slice(0, 40)}`, async () => { await root.getDirectoryHandle(`d${n}`.startsWith('d ') ? n : n, { create: true }); });
      }
      const mv = async (n, to, d) => { const h = await root.getFileHandle(n); return d ? h.move(d, to) : h.move(to); };
      await t('move to CON.txt', () => mv('a.txt', 'CON.txt'));
      await t('move to dot.', () => mv('a.txt', 'a2.'));
      await t('move over existing', () => mv('a.txt', 'b.txt'));
      await t('move locked', () => mv('locked.txt', 'locked2.txt'));
      await t('move open elsewhere (shared read)', () => mv('open.txt', 'open2.txt'));
      await t('case-only', () => mv('Case.txt', 'case.TXT'));
      await t('exists other case', async () => (await root.getFileHandle('C.TXT')).name);
      await t('to .exe', () => mv('c.txt', 'c.exe'));
      let d = root; let n = 0;
      await t('deep folders', async () => { for (n = 0; n < 12; n++) d = await d.getDirectoryHandle('d'.repeat(30), { create: true }); return `made ${n}`; });
      out.depth = n;
      await t('file in the deepest folder', async () => { await d.getFileHandle('x'.repeat(60) + '.txt', { create: true }); });
      const names = []; for await (const k of root.keys()) names.push(k);
      out.names = names;
      return out;
    });
    console.log(`FACT writing (${browser.version()}): ${JSON.stringify(got, null, 1)}`);
    console.log(`on disk: ${JSON.stringify(fs.readdirSync(dir))}; dir length ${dir.length}`);
  } finally { lock.kill(); await browser.close(); await srv.close(); }
});
