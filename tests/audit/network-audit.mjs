// Network audit (docs/SPEC.md §12.1, G1/G2/G5). Owner: P15. Gating in CI (ci.yml network-audit) and run against the
// live site after each deploy (live-audit.yml).
//
//   node tests/audit/network-audit.mjs [--dist <dir>] [--url <site url>] [--browser chromium|firefox|webkit]
//                                      [--skip-no-sw] [--skip-controls] [--out <report.json>]
//
//   --dist  serve this built site (default: build one with tools/build-site.mjs into a temp dir and add the models
//           from node_modules/.cache/sift-models, as tests/web/e2e/setup.mjs does)
//   --url   audit a deployed site instead, e.g. https://faarisaahmed.github.io/file-organize/
//
// Every request of the browser context (pages, dedicated workers, the service worker) is recorded and anything not to
// the audited origin is ABORTED and reported. Session (with the service worker):
//   landing (no script, strict CSP) → "Open the web app" → service worker + cross-origin isolation → add the fixture
//   folder (OPFS directory behind a test-only showDirectoryPicker shim) → index → 20 searches → preview of every kind
//   in the real UI → tag, rename, undo → export (user data + index) → assert 0 requests under /app/models/ except the
//   pinned files of the small `auto` models the engine offers (the meaning table), and none before the folder →
//   downloadModels(['moonshine-base', 'silero-vad']) (the "Download" click) → exactly their pinned files are fetched → speech
//   indexing → reload offline (context.setOffline) → search again.
// Second run with serviceWorkers:'block': the app runs online-only, the ML lanes stay off, nothing leaks.
// Negative controls (the audit must be able to fail): a page embedding a third-party image, a worker that fetches
// https://example.com, and a model request without the download header must each be detected.
//
// The fixture folder is tests/_generated/fixtures (SIFT_FIXTURES overrides; generate with tools/make_fixtures.py);
// without it a small built-in library is used. Exit code 0 = all assertions passed.
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, copyFileSync, lstatSync, readdirSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const { chromium, firefox, webkit } = await import(path.join(ROOT, 'node_modules/playwright/index.mjs'));
const { startStaticServer } = await import(path.join(ROOT, 'tools/dev-server.mjs'));

const CATALOG = JSON.parse(readFileSync(path.join(ROOT, 'site/app/shared/models-web.json'), 'utf8'));
const SPEECH_IDS = ['moonshine-base', 'silero-vad'];
const SPEECH = CATALOG.models.filter((m) => SPEECH_IDS.includes(m.id));
const MODEL_CACHE = path.join(ROOT, 'node_modules/.cache/sift-models');
const FOLDER = 'Sift audit';

const SEARCHES = [
  'wifi password', 'passport', 'lighthouse', 'invoice', 'parse_invoice', 'symbol:InvoiceTotals', 'lang:python',
  'type:photos', 'type:pdf', 'kind:code', 'quota exceeded', 'harbour', 'ferry timetable', 'security deposit',
  'total vat', 'is:unnamed', '"blue drawer"', 'lighthouse -invoice', 'name:kestrel', 'last week',
];
const PREVIEW_KINDS = ['image', 'pdf', 'document', 'spreadsheet', 'presentation', 'text', 'code', 'audio', 'video',
  'archive', 'ebook', 'email', 'data'];

// ------------------------------------------------------------------------------------------------- arguments
function parseArgs(argv) {
  const o = { dist: null, url: null, browser: 'chromium', noSw: true, controls: true, out: path.join(ROOT, 'test-results/network-audit.json') };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dist') o.dist = path.resolve(argv[++i]);
    else if (a === '--url') o.url = argv[++i];
    else if (a === '--browser') o.browser = argv[++i];
    else if (a === '--skip-no-sw') o.noSw = false;
    else if (a === '--skip-controls') o.controls = false;
    else if (a === '--out') o.out = path.resolve(argv[++i]);
    else throw new Error(`unknown argument ${a}`);
  }
  if (o.url && !o.url.endsWith('/')) o.url += '/';
  return o;
}

// ------------------------------------------------------------------------------------------------- reporting
const results = [];
let failed = 0;
function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail: detail === undefined ? null : detail });
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail !== undefined && !ok ? ' :: ' + JSON.stringify(detail).slice(0, 2000) : ''}`);
}
const log = (s) => console.log(`     ${s}`);

// ------------------------------------------------------------------------------------------------- site
function walkFiles(dir, base = '') {
  const out = [];
  for (const e of readdirSync(path.join(dir, base)).sort()) {
    const rel = base ? `${base}/${e}` : e;
    const st = lstatSync(path.join(dir, rel));
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) out.push(...walkFiles(dir, rel));
    else if (st.isFile() && rel !== 'manifest.json') out.push(rel);
  }
  return out;
}

function buildLocalSite() {
  const dist = mkdtempSync(path.join(os.tmpdir(), 'sift-audit-dist-'));
  execFileSync(process.execPath, [path.join(ROOT, 'tools/build-site.mjs'), '--out', dist], { cwd: ROOT, stdio: 'pipe' });
  for (const m of CATALOG.models) {
    if (m.publish === false) continue;
    for (const f of m.files) {
      const src = path.join(MODEL_CACHE, String(f.sha256));
      if (!existsSync(src)) continue;
      const dst = path.join(dist, 'app/models', m.id, f.name);
      mkdirSync(path.dirname(dst), { recursive: true });
      copyFileSync(src, dst);
    }
  }
  return dist;
}

/** Files for the OPFS folder: {rel, b64}. Generated fixtures when present, else a small built-in library. */
function libraryFiles() {
  const env = process.env.SIFT_FIXTURES;
  const dir = env && existsSync(path.join(env, 'manifest.json')) ? env : path.join(ROOT, 'tests/_generated/fixtures');
  if (existsSync(path.join(dir, 'manifest.json'))) {
    return { source: dir, files: walkFiles(dir).map((rel) => ({ rel, b64: readFileSync(path.join(dir, rel)).toString('base64') })) };
  }
  const text = {
    'notes/wifi.txt': 'Guest wifi password: lighthouse4821\n',
    'notes/todo.md': '# Todo\n- renew passport\n- ferry timetable change\n',
    'code/parse_invoice.py': 'class InvoiceTotals:\n    pass\n\n\ndef parse_invoice(text):\n    return InvoiceTotals()\n',
    'code/main.go': 'package main\n\n// lighthouse beacon\nfunc main() {}\n',
    'docs/page.html': '<!doctype html><title>Ferry</title><img src="https://example.com/tracker.png"><p>ferry timetable change</p>',
    'images/remote.svg': '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="40" height="40"><image href="https://example.com/a.png" width="40" height="40"/><text x="2" y="20">harbour</text></svg>',
    'data/report.csv': 'item,total vat\nrope,12\n',
  };
  return { source: 'built-in', files: Object.entries(text).map(([rel, t]) => ({ rel, b64: Buffer.from(t).toString('base64') })) };
}

// ------------------------------------------------------------------------------------------------- browser helpers
/** Record every request of the context; abort and record anything not to `origin`. */
async function netLog(context, origin) {
  const all = [];
  const external = [];
  const local = (u) => /^(data|blob|about|chrome-extension|chrome):/.test(u) || u.startsWith(origin + '/');
  const note = (url, from, method = 'GET', type = '') => {
    all.push({ url, from, method, type, t: Date.now() });
    if (!local(url)) external.push({ url, from });
  };
  context.on('request', (r) => note(r.url(), r.serviceWorker && r.serviceWorker() ? 'sw' : 'page', r.method(), r.resourceType()));
  context.on('serviceworker', (w) => { try { w.on('request', (r) => note(r.url(), 'sw', r.method(), r.resourceType())); } catch { /* not supported */ } });
  await context.route((u) => !local(String(u)), (route) => { note(route.request().url(), 'route'); return route.abort('blockedbyclient'); });
  const steps = [];
  const step = (label) => steps.push({ label, t: Date.now() });
  const stepAt = (t) => { let l = 'start'; for (const x of steps) if (x.t <= t) l = x.label; return l; };
  // A model request = any request under /app/models/ that can return bytes. HEAD requests (the engine's "is this model
  // published here?" probe, answered by the service worker without the network) are listed separately.
  const isModel = (r) => /\/app\/models\//.test(r.url);
  const modelLog = () => all.filter(isModel).map((r) => `${stepAt(r.t)}: ${r.from} ${r.method} ${new URL(r.url).pathname}`);
  const models = (since = 0, until = Infinity) => [...new Set(all.filter((r) => r.t >= since && r.t < until && isModel(r) && r.method !== 'HEAD').map((r) => new URL(r.url).pathname))].sort();
  const probes = () => [...new Set(all.filter((r) => isModel(r) && r.method === 'HEAD').map((r) => new URL(r.url).pathname))].sort();
  return { all, external: () => external.slice(), models, probes, step, modelLog };
}

function pageErrors(page) {
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + (e && e.message)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  return errors;
}

async function waitReady(page, timeout = 90000) {
  await page.waitForFunction(() => globalThis.__sift && globalThis.__sift.ready === true && globalThis.__sift.engine
    && globalThis.__sift.engine.info, null, { timeout });
}

async function fillFolder(page, files) {
  await page.evaluate(async (nm) => {
    const root = await navigator.storage.getDirectory();
    try { await root.removeEntry(nm, { recursive: true }); } catch { /* none */ }
    const top = await root.getDirectoryHandle(nm, { create: true });
    window.__auditFolder = top;
    window.showDirectoryPicker = async () => top;           // test-only shim (§12.1)
  }, FOLDER);
  for (const f of files) {
    await page.evaluate(async ([rel, data]) => {
      const parts = rel.split('/');
      let dir = window.__auditFolder;
      for (const p of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(p, { create: true });
      const bin = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
      const w = await (await dir.getFileHandle(parts[parts.length - 1], { create: true })).createWritable();
      await w.write(bin);
      await w.close();
    }, [f.rel, f.b64]);
  }
}

/**
 * Add the OPFS folder the way a user does: the Welcome sheet's "Choose a folder" (showDirectoryPicker shim), with
 * "Also turn speech and photos into searchable text" UNCHECKED (so nothing may be downloaded).
 */
async function addFolderThroughWelcome(page) {
  const sheet = page.locator('.sheet, [role="dialog"]').filter({ hasText: 'Choose a folder' }).first();
  await sheet.waitFor({ state: 'visible', timeout: 30000 });
  const box = page.locator('.welcome-speech input[type="checkbox"]');
  try { await box.waitFor({ state: 'visible', timeout: 10000 }); } catch { /* no models offered (no service worker) */ }
  let speechOffered = false;
  if (await box.isVisible()) { speechOffered = true; if (await box.isChecked()) await box.uncheck(); }
  await page.getByRole('button', { name: 'Choose a folder' }).first().click();
  await sheet.waitFor({ state: 'hidden', timeout: 30000 });
  return { speechOffered };
}

/**
 * The files the page may fetch without a click: those of the `auto` models of the pinned catalogue that this engine
 * lists (a model nothing uses is not listed, and then nothing may be fetched for it).
 */
function autoFiles(site, listed) {
  const ids = new Set((listed || []).map((m) => m.id));
  return CATALOG.models.filter((m) => m.auto === true && m.publish !== false && ids.has(m.id))
    .flatMap((m) => m.files.filter((f) => f.serve !== false).map((f) => new URL(`app/models/${m.id}/${f.name}`, site.url).pathname));
}

async function state(page) {
  return page.evaluate(async () => {
    const s = await globalThis.__sift.engine.status();
    const q = s.queue || {};
    let queued = 0; let running = 0; let blocked = 0; let failed = 0; let done = 0;
    for (const l of Object.values(q.stages || q.lanes || {})) {
      queued += l.queued || 0; running += l.running || 0; blocked += l.blocked || 0; failed += l.failed || 0; done += l.done || 0;
    }
    return {
      queued, running, blocked, failed, done, scanning: (q.scanning || []).length, blockedByReason: q.blockedByReason || {},
      models: (s.models || []).map((m) => ({ id: m.id, state: m.state, error: m.error || null })),
      roots: (s.roots || []).map((r) => ({ id: r.id, state: r.state, fileCount: r.fileCount })),
    };
  });
}

/**
 * Wait until nothing is queued, running or scanning (tasks blocked on a model that is not installed are allowed).
 * stalledOk: also return once nothing has run for 8 s while tasks stay queued (the ML lanes are off without the
 * service worker, §10.6, so their tasks wait).
 */
async function waitQuiet(page, { timeoutMs = 10 * 60000, stalledOk = false } = {}) {
  const t0 = Date.now();
  let last = '';
  let since = 0;
  let progress = '';
  let progressAt = Date.now();
  for (;;) {
    const s = await state(page);
    const moving = s.models.some((m) => ['downloading', 'verifying', 'preparing'].includes(m.state));
    const p = `${s.done}/${s.failed}/${s.running}/${s.scanning}`;
    if (p !== progress) { progress = p; progressAt = Date.now(); }
    const settled = s.running === 0 && s.scanning === 0 && !moving && s.roots.length > 0;
    const quiet = settled && (s.queued === 0 || (stalledOk && Date.now() - progressAt > 8000));
    const line = `queued ${s.queued} running ${s.running} blocked ${s.blocked} failed ${s.failed} done ${s.done} models ${s.models.map((m) => `${m.id}:${m.state}`).join(',')}`;
    if (line !== last) { log(`[${((Date.now() - t0) / 1000).toFixed(0)}s] ${line}`); last = line; }
    if (quiet) { if (!since) since = Date.now(); if (Date.now() - since > 1500) return { ...s, ms: Date.now() - t0 }; } else since = 0;
    if (Date.now() - t0 > timeoutMs) return { ...s, ms: Date.now() - t0, timedOut: true };
    await page.waitForTimeout(500);
  }
}

const search = (page, q, limit = 50) => page.evaluate(async ([query, n]) => {
  const r = await globalThis.__sift.engine.search(query, { limit: n, mode: 'submit' });
  return { total: r.total, hits: r.hits.map((h) => ({ id: h.id, relPath: h.relPath, kind: h.kind, name: h.name, reason: h.reason && h.reason.kind })) };
}, [q, limit]);

async function uiSearch(page, q) {
  const input = page.locator('#search-input');
  await input.fill('');
  for (let i = 0; i < 4; i++) await input.press('Backspace');
  await input.fill(q);
  await input.press('Enter');
}

async function waitBatch(page, batchId, timeout = 60000) {
  const t0 = Date.now();
  for (;;) {
    const b = await page.evaluate(async (id) => (await globalThis.__sift.engine.listBatches({ limit: 20 })).find((x) => x.id === id) || null, batchId);
    if (b && ['done', 'failed', 'partial', 'undone', 'interrupted'].includes(b.state)) return b;
    if (Date.now() - t0 > timeout) return b || { state: 'timeout' };
    await page.waitForTimeout(300);
  }
}

// ------------------------------------------------------------------------------------------------- sessions
async function fullSession(btype, site, lib) {
  const browser = await btype.launch();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'allow', acceptDownloads: true });
  const net = await netLog(context, site.origin);
  const page = await context.newPage();
  const errors = pageErrors(page);
  try {
    // landing
    net.step('landing');
    await page.goto(site.url);
    const landing = await page.evaluate(() => ({
      scripts: document.querySelectorAll('script').length,
      csp: document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.content || '',
      sw: Boolean(navigator.serviceWorker && navigator.serviceWorker.controller),
      links: [...document.querySelectorAll('#open-web,#try-demo,#get-mac')].map((a) => a.getAttribute('href')),
    }));
    check('landing: no script, strict CSP, no service worker', landing.scripts === 0 && /default-src 'none'/.test(landing.csp) && !landing.sw, landing);
    check('landing: Open the web app / Try the sample library / Get the Mac app', JSON.stringify(landing.links) === JSON.stringify(['./app/', './app/?demo', '#mac']), landing.links);
    await page.goto(site.url + 'privacy.html');
    check('privacy page loads', /How Sift keeps your files private/.test(await page.textContent('h1')));
    await page.goto(site.url);
    await page.click('#open-web');
    await waitReady(page);
    const info = await page.evaluate(() => ({ coi: globalThis.crossOriginIsolated, sw: Boolean(navigator.serviceWorker.controller), engine: globalThis.__sift.engine.info.engine, demo: Boolean(globalThis.__sift.engine.info.demo) }));
    check('app: real web engine under the service worker, cross-origin isolated', info.engine === 'web' && !info.demo && info.sw && info.coi, info);

    // add the folder and index (no models yet, except `auto` ones, which may only start once a folder exists)
    check('no model file or probe before the first folder', net.models().length === 0 && (opts.url || net.probes().length === 0), net.modelLog());
    net.step('add folder');
    await fillFolder(page, lib.files);
    const welcome = await addFolderThroughWelcome(page);
    log(`welcome: ${JSON.stringify(welcome)}; ${lib.files.length} files from ${lib.source}`);
    const idle1 = await waitQuiet(page);
    check('indexing settles (models not installed)', !idle1.timedOut, idle1);

    // 20 searches
    net.step('searches');
    const counts = [];
    for (const q of SEARCHES) counts.push([q, (await search(page, q)).total]);
    log(`searches: ${counts.map(([q, n]) => `${q}=${n}`).join(', ')}`);
    check('20 searches ran', counts.length === 20 && counts.some(([, n]) => n > 0), counts);

    // preview of every kind in the real UI
    net.step('previews');
    const previewed = [];
    for (const k of PREVIEW_KINDS) {
      const r = await search(page, `kind:${k}`, 5);
      if (!r.hits.length) continue;
      await uiSearch(page, `kind:${k}`);
      const row = page.locator(`#hit-${r.hits[0].id}`);
      try {
        net.step(`preview ${k}`);
        await row.waitFor({ state: 'visible', timeout: 15000 });
        await row.click();
        await page.waitForTimeout(1500);
        previewed.push(`${k}:${r.hits[0].relPath}`);
      } catch (e) { previewed.push(`${k}:not shown (${e.message.split('\n')[0]})`); }
    }
    log(`previews: ${previewed.join(' | ')}`);
    check('previewed files of every kind present', previewed.length > 0 && previewed.every((p) => !/not shown/.test(p)), previewed);

    // tag, rename, undo
    net.step('organize');
    const target = (await search(page, 'lighthouse', 50)).hits.find((h) => ['code', 'text', 'document'].includes(h.kind)) || (await search(page, 'kind:code', 5)).hits[0];
    const org = await page.evaluate(async (t) => {
      const e = globalThis.__sift.engine;
      await e.tagFiles([t.id], ['audit']);
      const tags = await e.listTags();
      const plan = await e.planOrganize({ op: 'rename', items: [{ id: t.id, newName: 'renamed by audit' + (t.relPath.match(/\.[^./]+$/) || [''])[0] }] });
      const { batchId } = await e.applyPlan(plan.planId, plan.planHash);
      return { tags: tags.map((x) => x.name), batchId, items: plan.items.length };
    }, target);
    const b1 = await waitBatch(page, org.batchId);
    const undo = await page.evaluate(async (bid) => {
      const e = globalThis.__sift.engine;
      const plan = await e.planOrganize({ op: 'undo', batchId: bid });
      return (await e.applyPlan(plan.planId, plan.planHash)).batchId;
    }, org.batchId);
    const b2 = await waitBatch(page, undo);
    check('tag, rename, undo', org.tags.includes('audit') && b1.state === 'done' && b2.state === 'done', { target: target && target.relPath, org, rename: b1.state, undo: b2.state });

    // export
    net.step('export');
    const exp = await page.evaluate(async () => {
      const e = globalThis.__sift.engine;
      const doc = await e.exportUserData();
      let idx = null;
      try { const r = await e.exportIndex(); idx = { name: r.name, blob: String(r.blobUrl).slice(0, 5) }; } catch (x) { idx = { error: x.code || x.message }; }
      return { userdata: Boolean(doc && doc.format), idx };
    });
    check('export user data and index', exp.userdata && (exp.idx.blob === 'blob:' || exp.idx.error === 'E_UNSUPPORTED'), exp);

    // models: nothing until the Download click, except the pinned files of the `auto` models the engine offers
    const auto = autoFiles(site, idle1.models);
    const early = net.models();
    check(auto.length ? 'before Download: only the pinned files of the auto models' : '0 requests to /app/models/ before Download',
      early.every((u) => auto.includes(u)), net.modelLog());
    // an unpublished model is not in the served catalogue, so the page never asks whether it is there (the live site may
    // still be an older build)
    if (opts.url) log(`HEAD probes (answered by the service worker): ${net.probes().join(', ') || 'none'}`);
    else check('no HEAD probe for a model this site does not serve', net.probes().length === 0, net.probes());
    net.step('download');
    const t0 = Date.now();
    await page.evaluate((ids) => globalThis.__sift.engine.downloadModels(ids), SPEECH_IDS);
    const idle2 = await waitQuiet(page, { timeoutMs: 15 * 60000 });
    check('speech models installed after Download', SPEECH_IDS.every((id) => idle2.models.some((m) => m.id === id && m.state === 'ready')), idle2.models);
    const want = SPEECH.flatMap((m) => m.files.map((f) => new URL(`app/models/${m.id}/${f.name}`, site.url).pathname)).sort();
    check('exactly the pinned speech files were fetched', JSON.stringify(net.models(t0)) === JSON.stringify(want), { got: net.models(t0), want });
    const said = await search(page, 'said:passport');
    log(`said:passport → ${said.hits.map((h) => h.relPath).join(', ') || 'none'}`);

    // offline
    await context.setOffline(true);
    await page.reload();
    await waitReady(page);
    const off = await search(page, 'lighthouse');
    check('offline: app starts from the cache and search works', off.total > 0, off.total);
    await context.setOffline(false);

    check('no request left the origin (with service worker)', net.external().length === 0, net.external());
    check('no console errors (with service worker)', errors.length === 0, errors);
    log(`requests: ${net.all.length} total`);
  } finally {
    await context.close();
    await browser.close();
  }
}

async function noSwSession(btype, site, lib) {
  const browser = await btype.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: 'block' });
  const net = await netLog(context, site.origin);
  const page = await context.newPage();
  const errors = pageErrors(page);
  try {
    await page.goto(site.url + 'app/');
    await waitReady(page);
    const info = await page.evaluate(() => ({ sw: Boolean(navigator.serviceWorker && navigator.serviceWorker.controller), engine: globalThis.__sift.engine.info.engine }));
    check('no-SW: real web engine starts without a service worker', info.engine === 'web' && !info.sw, info);
    await fillFolder(page, lib.files);
    const beforeFolder = Date.now();
    log(`no-SW welcome: ${JSON.stringify(await addFolderThroughWelcome(page))}`);
    const idle = await waitQuiet(page, { stalledOk: true, timeoutMs: 5 * 60000 });
    check('no-SW: indexing settles (ML tasks wait)', !idle.timedOut, idle);
    let n = 0;
    for (const q of SEARCHES.slice(0, 8)) n += (await search(page, q)).total;
    check('no-SW: searches work', n > 0, n);
    // the user may still download the speech model (same origin, pinned hashes), but no ML lane may start: no
    // tesseract/ORT worker is loaded and nothing is transcribed
    const beforeDownload = Date.now();
    const dl = await page.evaluate(async (ids) => {
      try { await globalThis.__sift.engine.downloadModels(ids); return 'accepted'; } catch (e) { return e.code || e.message; }
    }, SPEECH_IDS);
    await waitQuiet(page, { stalledOk: true, timeoutMs: 5 * 60000 });
    await page.waitForTimeout(10000);
    const s = await state(page);
    const said = await search(page, 'said:passport');
    const ocr = await search(page, 'ocr:harbour');
    // the download flow fetch()es the runtime files to show the true size (§10.7); an ML lane would load them as code
    const mlCode = net.all.filter((r) => /\/app\/vendor\/(tesseract|transformers)\//.test(r.url) && r.type !== 'fetch')
      .map((r) => `${r.type} ${new URL(r.url).pathname}`);
    const want = SPEECH.flatMap((m) => m.files.map((f) => new URL(`app/models/${m.id}/${f.name}`, site.url).pathname));
    log(`no-SW downloadModels → ${dl}; models ${JSON.stringify(s.models)}; fetched ${net.models().length} model files`);
    check('no-SW: ML lanes stay off (no ML worker code loaded, nothing transcribed or read from pictures)',
      mlCode.length === 0 && said.total === 0 && ocr.total === 0, { mlCode, said: said.total, ocr: ocr.total });
    const auto = autoFiles(site, s.models);
    check('no-SW: only pinned model files: the auto models after the folder, the rest after Download',
      net.models().every((u) => want.includes(u) || auto.includes(u)) && net.models(0, beforeFolder).length === 0
        && net.models(0, beforeDownload).every((u) => auto.includes(u)), net.modelLog());
    if (!opts.url) check('no-SW: no HEAD probe for a model this site does not serve', net.probes().length === 0, net.probes());
    check('no request left the origin (service worker blocked)', net.external().length === 0, net.external());
    check('no console errors (service worker blocked)', errors.length === 0, errors);
  } finally {
    await context.close();
    await browser.close();
  }
}

async function controls(btype, site) {
  // controls 1 and 2: pages on their own local origin (not CSP-protected, so the request really leaves the page)
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sift-audit-controls-'));
  writeFileSync(path.join(dir, 'img.html'), '<!doctype html><title>c1</title><img src="https://example.com/sift-audit-control.png">');
  writeFileSync(path.join(dir, 'worker.html'), '<!doctype html><title>c2</title><script>new Worker("./w.js")</script>');
  writeFileSync(path.join(dir, 'w.js'), 'fetch("https://example.com/sift-audit-worker").catch(() => {});');
  const srv = await startStaticServer({ root: dir, prefix: '/c/', port: 0 });
  const browser = await btype.launch();
  try {
    for (const [name, file] of [['third-party image', 'img.html'], ['worker fetch(https://example.com)', 'worker.html']]) {
      const context = await browser.newContext();
      const net = await netLog(context, srv.origin);
      const page = await context.newPage();
      await page.goto(srv.url + file);
      await page.waitForTimeout(2000);
      check(`negative control detected: ${name}`, net.external().some((r) => r.url.startsWith('https://example.com/')), net.external());
      await context.close();
    }
    // control 3: a model request without the download header, inside the real app under its service worker
    const context = await browser.newContext({ serviceWorkers: 'allow' });
    const net = await netLog(context, site.origin);
    const page = await context.newPage();
    await page.goto(site.url + 'app/');
    await waitReady(page);
    const url = `./models/${SPEECH[0].id}/config.json`;
    const res = await page.evaluate(async (u) => { try { const r = await fetch(u); return r.status; } catch (e) { return 'refused: ' + e.message; } }, url);
    check('negative control detected: model request without the download header', net.models().length > 0, { status: res, models: net.models() });
    log(`model request without header → ${res} (the service worker ${res === 200 ? 'served it' : 'refused it'})`);
    await context.close();
  } finally {
    await browser.close();
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

// ------------------------------------------------------------------------------------------------- main
const opts = parseArgs(process.argv.slice(2));
const btype = { chromium, firefox, webkit }[opts.browser];
if (!btype) throw new Error(`unknown browser ${opts.browser}`);
let srv = null;
let tmpDist = null;
let site;
if (opts.url) {
  const u = new URL(opts.url);
  site = { url: opts.url, origin: u.origin };
} else {
  const dist = opts.dist || (tmpDist = buildLocalSite());
  srv = await startStaticServer({ root: dist, prefix: '/file-organize/', port: 0 });
  site = { url: srv.url, origin: srv.origin };
}
console.log(`network audit (${opts.browser}) of ${site.url}`);
const lib = libraryFiles();
const t0 = Date.now();
try {
  await fullSession(btype, site, lib);
  if (opts.noSw) await noSwSession(btype, site, lib);
  if (opts.controls) await controls(btype, site);
} catch (e) {
  check('audit ran to the end', false, String(e && e.stack || e));
} finally {
  if (srv) await srv.close();
  if (tmpDist) rmSync(tmpDist, { recursive: true, force: true });
}
mkdirSync(path.dirname(opts.out), { recursive: true });
writeFileSync(opts.out, JSON.stringify({ site: site.url, browser: opts.browser, library: lib.source, ms: Date.now() - t0, failed, results }, null, 1));
console.log(`network audit: ${results.length - failed}/${results.length} checks passed in ${((Date.now() - t0) / 1000).toFixed(0)} s -> ${path.relative(ROOT, opts.out)}`);
process.exitCode = failed ? 1 : 0;
