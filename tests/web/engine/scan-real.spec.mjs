// The browser engine's scan on a REAL folder of the local disk: the synthetic code workspace of
// tools/make_code_workspace.py (30+ projects, ~100k entries; SIFT_SCAN_SCALE changes it) dropped on the page over CDP, so
// the handles are the ones a picked folder gives. Checks the kept files against the workspace's oracle labels and prints
// the timings (docs/progress/CODEFOLDERS-WEB.md). Runs in CI (.github/workflows/ci.yml, job web).
import { test, expect, chromium } from 'playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../lib.mjs';
import { ROOT } from './_node.mjs';
import { routeFixtures, openHarness, startEngine } from './_browser.mjs';

const SCALE = process.env.SIFT_SCAN_SCALE || '100k';
let srv; let browser; let tmp; let dir; let labels;
test.beforeAll(async () => {
  test.setTimeout(300_000);
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sift-scan-real-'));
  dir = path.join(tmp, 'WORKSPACE');
  const venv = path.join(ROOT, '.venv/bin/python');
  execFileSync(fs.existsSync(venv) ? venv : 'python3', [path.join(ROOT, 'tools/make_code_workspace.py'), 'generate', '--out', dir, '--scale', SCALE], { stdio: 'ignore' });
  labels = fs.readFileSync(`${dir}.labels.tsv`, 'utf8').split('\n').filter((l) => l && !l.startsWith('#')).map((l) => l.split('\t'));
  srv = await startServer();
  browser = await chromium.launch({ args: ['--enable-experimental-web-platform-features'] });
});
test.afterAll(async () => {
  if (browser) await browser.close();
  if (srv) await srv.close();
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

test('a code workspace: exactly the oracle\'s files, asked before indexing, every skipped file counted', async () => {
  test.setTimeout(600_000);
  const want = labels.filter((l) => l[1] === 'index' || l[1] === 'names_only').map((l) => l[0].normalize('NFC')).sort();
  const skipped = labels.filter((l) => l[1] === 'skip').length;
  const context = await browser.newContext();
  await routeFixtures(context);
  const page = await context.newPage();
  await openHarness(page, srv);
  await startEngine(page, { constants: { scan: { confirmFiles: 1000 } } });
  await page.evaluate(() => {
    window.__dropped = null;
    document.addEventListener('dragover', (e) => e.preventDefault());
    document.addEventListener('drop', (e) => {
      e.preventDefault();
      [...e.dataTransfer.items].find((i) => i.kind === 'file').getAsFileSystemHandle().then((h) => { window.__dropped = h; });
    });
  });
  const cdp = await context.newCDPSession(page);
  const data = { items: [], files: [dir], dragOperationsMask: 1 };
  for (const type of ['dragEnter', 'dragOver', 'drop']) await cdp.send('Input.dispatchDragEvent', { type, x: 40, y: 40, data });
  await page.waitForFunction(() => window.__dropped && window.__dropped.kind === 'directory', null, { timeout: 15000 });

  // 1. the walk alone, next to listing the whole tree (what a scan without pruning at least costs)
  const walk = await page.evaluate(async () => {
    const { walkHandle } = await window.__p07.mod('engine/web/scan.js');
    const t0 = performance.now();
    const r = await walkHandle(window.__dropped, { settings: {}, sensitive: true, maxFiles: Infinity });
    const t1 = performance.now();
    const l = await walkHandle(window.__dropped, { settings: {}, sensitive: true, maxFiles: Infinity, confirmOver: 0 });
    const t2 = performance.now();
    let entries = 0;
    const all = async (d) => { for await (const [, h] of d.entries()) { entries++; if (h.kind === 'directory') await all(h); } };
    await all(window.__dropped);
    return { rels: r.files.map((f) => f.rel).sort(), failed: r.failedDirs, unreadable: r.unreadable, total: l.total, sized: r.files.filter((f) => f.mtime > 0).length,
      walkMs: Math.round(t1 - t0), listMs: Math.round(t2 - t1), allMs: Math.round(performance.now() - t2), entries };
  });
  const got = new Set(walk.rels);
  const wanted = new Set(want);
  expect({ missing: want.filter((x) => !got.has(x)).slice(0, 20), extra: walk.rels.filter((x) => !wanted.has(x)).slice(0, 20) }).toEqual({ missing: [], extra: [] });
  expect(walk.failed).toEqual([]);
  expect(walk.total).toBe(want.length);

  // 2. the engine: a question with the breakdown first, then counting, then indexing without one big folder
  const eng = await page.evaluate(async () => {
    const e = window.__p07.engine;
    const until = async (fn) => { for (;;) { const r = (await e.status()).roots[0]; if (r && fn(r)) return r; await new Promise((x) => setTimeout(x, 100)); } };
    const t0 = performance.now();
    const root = await e.addRoot({ source: 'handle', handle: window.__dropped });
    const asked = await until((r) => r.state !== 'scanning');
    const askMs = Math.round(performance.now() - t0);
    const rows0 = (await window.__p07.q('SELECT count(*) AS n FROM files'))[0].n;
    const preview = await e.scanPreview(root.id);
    const t1 = performance.now();
    let s = await e.rootSkipSummary(root.id);
    const before = s.skipped;
    let calls = 0;
    while (s.skipped.uncounted && calls++ < 200) s = await e.rootSkipSummary(root.id, { countMs: 1500 });
    const countMs = Math.round(performance.now() - t1);
    const t2 = performance.now();
    await e.setRootSettings(root.id, { exclude: [preview.folders[0].exclude], acceptLarge: true });
    const done = await until((r) => r.state === 'ok' && r.lastScanAt);
    return { asked, askMs, rows0, preview, before, summary: s, calls, countMs, done, indexMs: Math.round(performance.now() - t2) };
  });
  console.log(`scan-real ${SCALE} (Chromium ${browser.version()}, ${process.platform}): ${walk.entries} entries on disk, ${want.length} kept; `
    + `walk with sizes ${walk.walkMs} ms, listing only ${walk.listMs} ms, listing everything ${walk.allMs} ms; `
    + `engine: asked after ${eng.askMs} ms, ${eng.summary.skipped.files} skipped files in ${eng.summary.skipped.folders} folders counted in ${eng.countMs} ms, `
    + `${eng.done.fileCount} files indexed in ${eng.indexMs} ms`);
  expect(eng.asked).toMatchObject({ state: 'needs_attention', attention: { reason: 'large_folder', files: want.length } });
  expect(eng.rows0).toBe(0);
  expect(eng.preview).toMatchObject({ needsConfirm: true, files: want.length });
  expect(eng.preview.folders.reduce((n, f) => n + f.files, eng.preview.looseFiles)).toBe(want.length);
  expect(eng.before.uncounted).toBeGreaterThan(20);
  expect(eng.summary.skipped.uncounted).toBe(0);
  expect(Math.abs(eng.summary.skipped.files - skipped)).toBeLessThan(skipped * 0.01);
  expect(eng.summary.byReason.map((r) => r.reason)).toEqual(expect.arrayContaining(['deps', 'venv', 'gitignore', 'build-ambiguous', 'cache', 'build', 'vcs']));
  expect(eng.summary.projects.length).toBeGreaterThan(25);
  expect(eng.done.fileCount).toBe(want.length - eng.preview.folders[0].files);
  await context.close();
});
