// CI performance run of the browser app (docs/V2-PLAN.md §6, §11.3 W2-SPEED; docs/v2-audit/web-engine.md §6).
// Owner: W2-SPEED.
//
//   node tests/e2e/perf.mjs [--files 25k|100k|<n>] [--app <checkout>] [--out test-results/perf] [--channel chrome]
//                           [--minutes 40] [--label <text>] [--helpers]
//
// NEVER run this on a developer machine (a GPU sentinel kills local Chromium): dispatch the CI workflow instead:
//   gh workflow run ci.yml --ref main -f perf=25k -f shots_only=true [-f perf_base=<commit>]
// perf_base measures a second build (that commit's site/ in its own checkout, --app) with this same script.
//
// What it does: builds the site of --app, writes a synthetic library (tests/e2e/perf/library.mjs), opens the real app
// in a cross-origin isolated page and loads the library through a directory <input> (setInputFiles), the way browsers
// without a folder picker add folders. While the engine works, every --every seconds: one burst of typed searches
// (every prefix of a few words, like keystrokes), a few new thumbnails, one status() call. Then the same searches when
// idle, three full rescans, and measureUserAgentSpecificMemory(). --helpers installs the photo and speech models first, so
// labels and speech are measured too (CI: the 5k size, the one that also finishes: end-to-end numbers). Nothing fails on slowness: numbers only (perf.json,
// perf.md). Exit 1 only when a metric could not be measured or the page made an off-origin request.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generate, MARKER, WORDS } from './perf/library.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MODEL_CACHE = path.join(ROOT, 'node_modules/.cache/sift-models');

export function parseArgs(argv) {
  const o = { files: 25000, app: ROOT, out: path.join(ROOT, 'test-results/perf'), channel: process.env.SIFT_PW_CHANNEL || undefined,
    minutes: 40, every: 30, label: '', helpers: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const v = () => { if (i + 1 >= argv.length) throw new Error(`${a} needs a value`); return argv[++i]; };
    if (a === '--files') o.files = parseCount(v());
    else if (a === '--app') o.app = path.resolve(v());
    else if (a === '--out') o.out = path.resolve(v());
    else if (a === '--channel') o.channel = v();
    else if (a === '--minutes') o.minutes = Number(v());
    else if (a === '--every') o.every = Number(v());
    else if (a === '--label') o.label = v();
    else if (a === '--helpers') o.helpers = true;
    else throw new Error(`unknown argument ${a}`);
  }
  if (!(o.minutes > 0) || !(o.every > 0)) throw new Error('--minutes and --every must be positive');
  return o;
}

/** '25k' -> 25000, '1200' -> 1200 */
export function parseCount(s) {
  const m = /^(\d+)(k?)$/i.exec(String(s).trim());
  if (!m || !Number(m[1])) throw new Error(`bad file count "${s}"`);
  return Number(m[1]) * (m[2] ? 1000 : 1);
}

/** Nearest-rank percentile, rounded to 0.1; null for an empty list. */
export function percentile(list, p) {
  if (!list.length) return null;
  const a = [...list].sort((x, y) => x - y);
  return Math.round(a[Math.min(a.length - 1, Math.max(0, Math.ceil((p / 100) * a.length) - 1))] * 10) / 10;
}
export const summary = (list) => ({ n: list.length, p50: percentile(list, 50), p95: percentile(list, 95), max: percentile(list, 100) });

/** [{stage, b, n}] (tasks finished per `sec`-second bucket) -> {stage: {done, activeMin, perMin}} over buckets with work. */
export function stageRates(rows, sec = 5) {
  const out = {};
  for (const r of rows) {
    const s = (out[r.stage] ||= { done: 0, buckets: 0 });
    s.done += r.n;
    s.buckets++;
  }
  for (const [k, s] of Object.entries(out)) {
    const min = (s.buckets * sec) / 60;
    out[k] = { done: s.done, activeMin: Math.round(min * 100) / 100, perMin: Math.round(s.done / min) };
  }
  return out;
}

/** Models a user installs from Helpers whose stages would otherwise stay blocked: photo labels and speech. */
const HELPERS = ['tinyclip-39m', 'moonshine-base', 'silero-vad'];

/** One line per kind of task that never ran, so that a missing rate is never read as "nothing to do". */
export function notRunNotes(failed) {
  return (failed || []).filter((f) => f.state === 5).map((f) => `${f.stage}: ${f.n} files not read (${f.error}), so there is no rate for it`);
}

const row = (cells) => `| ${cells.join(' | ')} |`;
const ms = (s) => (s && s.n ? `${s.p50} / ${s.p95} ms (n ${s.n})` : 'not measured');
const sec = (v) => (v == null ? 'not measured' : `${v} s`);

export function toMarkdown(r) {
  const L = [`# Sift browser performance: ${r.label || r.commit}`, '',
    `${r.library.files} files (${Math.round(r.library.bytes / 1048576)} MB), ${r.env.cores} cores, ${r.env.deviceMemory ?? '?'} GB reported memory, `
    + `cross-origin isolated: ${r.env.isolated}, ${r.env.ua}`, '',
    row(['Metric', 'Value']), row(['---', '---']),
    row(['Names searchable', sec(r.namesSec)]),
    row(['Text of every file searchable (meta and text done)', r.contentSec == null ? `not within ${r.minutes} min` : `${r.contentSec} s`]),
    row(['Files read per minute (all files / that time)', r.filesPerMin ?? 'not measured']),
    row(['Everything done (OCR included)', r.idleSec == null ? `not within ${r.minutes} min` : `${r.idleSec} s`]),
    row(['As you type, while indexing (p50 / p95)', ms(r.typingBusy)]),
    row(['  of that inside the search itself', ms(r.searchBusy)]),
    row(['As you type, idle (p50 / p95)', ms(r.typingIdle)]),
    row(['Submitted search, idle (p50 / p95)', ms(r.submitIdle)]),
    row(['New thumbnail, while indexing (p50 / p95)', ms(r.thumbBusy)]),
    row(['status() call, while indexing (p50 / p95)', ms(r.statusBusy)]),
    row(['Full rescan, nothing changed (first, second, third)', r.rescans && r.rescans.length ? `${r.rescans.join(' s, ')} s` : sec(r.rescanSec)]),
    row(['Photo and speech models installed', (r.helpers || []).join(', ') || 'no']),
    row(['Memory (measureUserAgentSpecificMemory)', r.memoryMb == null ? 'not measured' : `${r.memoryMb} MB`]),
    row(['Index storage used', r.storageMb == null ? 'not measured' : `${r.storageMb} MB`]), '',
    row(['Stage', 'Done', 'Active minutes', 'Per active minute']), row(['---', '---', '---', '---'])];
  for (const [k, s] of Object.entries(r.stages || {})) L.push(row([k, s.done, s.activeMin, s.perMin]));
  if (r.notes.length) L.push('', ...r.notes.map((n) => `- ${n}`));
  return L.join('\n') + '\n';
}

function buildSite(app, dist) {
  execFileSync(process.execPath, [path.join(app, 'tools/build-site.mjs'), '--out', dist], { cwd: app, stdio: ['ignore', 'ignore', 'inherit'] });
  // the models this build publishes, from the build cache of the workflow (absent ones are simply not offered)
  const cat = JSON.parse(readFileSync(path.join(app, 'site/app/shared/models-web.json'), 'utf8'));
  const placed = [];
  for (const m of cat.models) {
    const files = (m.files || []).filter((f) => f.serve !== false);
    if (!files.length || !files.every((f) => f.sha256 && existsSync(path.join(MODEL_CACHE, String(f.sha256))))) continue;
    for (const f of files) {
      const dst = path.join(dist, 'app/models', m.id, f.name);
      mkdirSync(path.dirname(dst), { recursive: true });
      copyFileSync(path.join(MODEL_CACHE, String(f.sha256)), dst);
    }
    placed.push(m.id);
  }
  return placed;
}

const sleep = (t) => new Promise((r) => setTimeout(r, t));
const r1 = (v) => Math.round(v * 10) / 10;

async function main(argv) {
  const o = parseArgs(argv);
  const log = (s) => console.error(`[${new Date().toISOString().slice(11, 19)}] ${s}`);
  mkdirSync(o.out, { recursive: true });
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'sift-perf-'));
  const res = { label: o.label, commit: '', minutes: o.minutes, notes: [], errors: [], samples: [], started: new Date().toISOString() };
  const save = () => {
    writeFileSync(path.join(o.out, 'perf.json'), JSON.stringify(res, null, 1));
    if (res.library && res.env) writeFileSync(path.join(o.out, 'perf.md'), toMarkdown(res));
  };
  let browser = null;
  let srv = null;
  try {
    res.commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: o.app, encoding: 'utf8' }).trim();
    const dist = path.join(tmp, 'dist');
    res.models = buildSite(o.app, dist);
    const libDir = path.join(tmp, 'Perf library');
    mkdirSync(libDir);
    const g0 = Date.now();
    res.library = generate(libDir, o.files);
    log(`library: ${JSON.stringify(res.library)} in ${Date.now() - g0} ms; models ${res.models.join(', ') || 'none'}`);

    const { startStaticServer } = await import('../../tools/dev-server.mjs');
    srv = await startStaticServer({ root: dist });
    const { chromium } = await import('playwright');
    browser = await chromium.launch({ channel: o.channel });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'allow' });
    const external = [];
    context.on('request', (q) => { const u = q.url(); if (!/^(data|blob|about|chrome-extension):/.test(u) && !u.startsWith(srv.origin + '/')) external.push(u); });
    await context.addInitScript(() => { globalThis.__SIFT_TEST__ = {}; });        // the leader's read-only _query; no fakes
    const page = await context.newPage();
    page.setDefaultTimeout(0);
    page.on('pageerror', (e) => res.errors.push(`pageerror: ${String(e && e.message).slice(0, 300)}`));
    page.on('crash', () => res.errors.push('the page crashed'));
    await page.goto(srv.url + 'app/');
    await page.waitForFunction(() => globalThis.__sift && globalThis.__sift.ready === true && globalThis.__sift.engine && globalThis.__sift.engine.info, null, { timeout: 120000 });
    res.env = await page.evaluate(() => ({ ua: (/Chrome\/[\d.]+/.exec(navigator.userAgent) || [navigator.userAgent])[0], cores: navigator.hardwareConcurrency,
      deviceMemory: navigator.deviceMemory ?? null, isolated: globalThis.crossOriginIsolated === true }));
    await page.evaluate(() => {
      const e = globalThis.__sift.engine;
      const nap = (t) => new Promise((r) => setTimeout(r, t));
      globalThis.__perf = {
        q: (sql, p) => e._rpc.call('_query', [sql, p || []]),
        /** Every prefix of every word, one after the other, like keystrokes. */
        async type(words, gap = 80, took = []) {
          const out = [];
          for (const w of words) for (let i = 1; i <= w.length; i++) {
            const t = performance.now();
            const x = await e.search(w.slice(0, i), { mode: 'typing', channel: 'perf' });
            out.push(performance.now() - t);
            took.push(x.tookMs);
            await nap(gap);
          }
          return out;
        },
        async typeTimed(words) { const took = []; const total = await this.type(words, 80, took); return { total, took: took.filter((x) => typeof x === 'number') }; },
        async submit(words) {
          const out = [];
          for (const w of words) { const t = performance.now(); await e.search(w, { mode: 'submit', channel: 'perf' }); out.push(performance.now() - t); await nap(60); }
          return out;
        },
        async thumbs(ids) {
          const out = [];
          for (const id of ids) {
            const t = performance.now();
            const u = await e.thumbnailUrl(id, { size: 256 });
            out.push({ ms: performance.now() - t, ok: Boolean(u) });
            if (u) e.releaseUrl(u);
          }
          return out;
        },
        async status() { const t = performance.now(); const s = await e.status(); return { ms: performance.now() - t, queue: s.queue, models: s.models || [], storage: s.storage || null }; },
      };
      const input = document.createElement('input');
      input.type = 'file';
      input.id = 'perf-dir';
      input.multiple = true;
      input.webkitdirectory = true;
      input.setAttribute('webkitdirectory', '');
      input.hidden = true;
      document.body.appendChild(input);
    });

    if (o.helpers) {
      const h0 = Date.now();
      res.helpers = await page.evaluate(async (want) => {
        const e = globalThis.__sift.engine;
        const ids = (await e.listModels()).map((m) => m.id).filter((id) => want.includes(id));
        if (ids.length) e.downloadModels(ids).catch(() => {});
        for (let i = 0; i < 600; i++) {
          const now = (await e.listModels()).filter((m) => ids.includes(m.id));
          if (now.every((m) => m.state === 'ready')) return ids;
          await new Promise((r) => setTimeout(r, 500));
        }
        return (await e.listModels()).filter((m) => ids.includes(m.id) && m.state === 'ready').map((m) => m.id);
      }, HELPERS);
      if (res.helpers.length < HELPERS.length) res.notes.push(`models not installed: ${HELPERS.filter((h) => !res.helpers.includes(h)).join(', ')}`);
      log(`helpers installed in ${r1((Date.now() - h0) / 1000)} s: ${res.helpers.join(', ') || 'none'}`);
    }

    const i0 = Date.now();
    await page.locator('#perf-dir').setInputFiles(libDir);
    res.inputSec = r1((Date.now() - i0) / 1000);
    log(`directory input filled in ${res.inputSec} s`);

    // epoch seconds of the page's clock, the same clock as tasks.updated_at
    const t0 = await page.evaluate(() => {
      const files = [...document.getElementById('perf-dir').files];
      const at = Date.now() / 1000;
      globalThis.__perf.added = globalThis.__sift.engine.addRoot({ source: 'files', files, name: 'Perf library' })
        .then((r) => r, (e) => ({ error: String((e && e.message) || e) }));
      return at;
    });
    const start = Date.now();
    const since = () => r1((Date.now() - start) / 1000);
    const count = () => page.evaluate(() => globalThis.__perf.q('SELECT count(*) AS n FROM files').then((x) => x[0].n));
    const typing = [];
    const took = [];
    const thumbs = [];
    const statuses = [];
    const seen = new Set();
    let wi = 0;
    const nextWords = (k) => Array.from({ length: k }, () => WORDS[(wi++ * 7) % WORDS.length]);

    let n = 0;
    while (n < res.library.files && Date.now() - start < 15 * 60000) { await sleep(500); n = await count(); }
    if (n >= res.library.files) {
      const hit = await page.evaluate(() => globalThis.__sift.engine.search('disk 0', { mode: 'typing', channel: 'perf' }).then((x) => x.total ?? (x.hits || []).length));
      if (hit) res.namesSec = since();
      else res.notes.push('every file row was there, but the name search found nothing');
    } else res.notes.push(`only ${n} of ${res.library.files} files were listed after 15 min`);
    const added = await page.evaluate(() => globalThis.__perf.added);
    if (added && added.error) throw new Error(`addRoot failed: ${added.error}`);
    log(`names searchable after ${res.namesSec} s (${n} files)`);
    save();

    const contentLeft = "SELECT count(*) AS n FROM tasks WHERE stage IN ('meta', 'text') AND state IN (0, 1)";
    let idle = false;
    let quiet = 0;
    while (Date.now() - start < o.minutes * 60000) {
      const typed = await page.evaluate((w) => globalThis.__perf.typeTimed(w), nextWords(3));
      typing.push(...typed.total);
      took.push(...typed.took);
      const ids = (await page.evaluate(() => globalThis.__perf.q("SELECT id FROM files WHERE kind IN ('image', 'pdf') ORDER BY (id * 7919) % 10007, id LIMIT 600"))).map((x) => x.id)
        .filter((id) => !seen.has(id)).slice(0, 3);
      ids.forEach((id) => seen.add(id));
      thumbs.push(...await page.evaluate((x) => globalThis.__perf.thumbs(x), ids));
      const wait = Date.now() + o.every * 1000;
      do {
        const s = await page.evaluate(() => globalThis.__perf.status());
        statuses.push(s.ms);
        let open = (s.queue.scanning || []).length;
        for (const v of Object.values(s.queue.stages || {})) open += (v.queued || 0) + (v.running || 0);
        for (const m of s.models) if (['downloading', 'verifying'].includes(m.state)) open++;
        quiet = open ? 0 : quiet + 1;
        if (quiet >= 3) { idle = true; break; }
        await sleep(2000);
      } while (Date.now() < wait);
      const left = (await page.evaluate((q) => globalThis.__perf.q(q), contentLeft))[0].n;
      const st = await page.evaluate(() => globalThis.__perf.q('SELECT stage, state, count(*) AS n FROM tasks GROUP BY stage, state'));
      res.samples.push({ sec: since(), contentLeft: left, typing: summary(typed.total), search: summary(typed.took), tasks: st.map((x) => [x.stage, x.state, x.n]) });
      log(`${since()} s: meta+text left ${left}; typing p95 ${percentile(typing, 95)} ms, now ${percentile(typed.total, 95)} (search ${percentile(typed.took, 95)}); ${st.map((x) => `${x.stage}:${x.state}=${x.n}`).join(' ')}`);
      if (idle) break;
    }
    const left = (await page.evaluate((q) => globalThis.__perf.q(q), contentLeft))[0].n;
    if (!left) {
      const last = (await page.evaluate(() => globalThis.__perf.q("SELECT max(updated_at) AS t FROM tasks WHERE stage IN ('meta', 'text')")))[0].t;
      res.contentSec = r1(last - t0);
      res.filesPerMin = Math.round(res.library.files / (res.contentSec / 60));
    }
    if (idle) res.idleSec = r1((await page.evaluate(() => globalThis.__perf.q('SELECT max(updated_at) AS t FROM tasks WHERE state IN (2, 3, 4)')))[0].t - t0);
    res.stages = stageRates(await page.evaluate(() => globalThis.__perf.q(
      'SELECT stage, CAST(updated_at / 5 AS INTEGER) AS b, count(*) AS n FROM tasks WHERE state IN (2, 3, 4) GROUP BY stage, b')));
    res.failed = await page.evaluate(() => globalThis.__perf.q('SELECT stage, state, error, count(*) AS n FROM tasks WHERE state IN (3, 4, 5) GROUP BY stage, state, error'));
    res.notes.push(...notRunNotes(res.failed));
    res.typingBusy = summary(typing);
    res.searchBusy = summary(took);
    res.thumbBusy = summary(thumbs.filter((t) => t.ok).map((t) => t.ms));
    res.thumbsMissing = thumbs.filter((t) => !t.ok).length;
    res.statusBusy = summary(statuses);
    save();

    if (!idle) {
      // out of time: a paused queue gives the same quiet engine
      res.notes.push(`the queue was not empty after ${o.minutes} min: idle numbers were taken with indexing paused`);
      await page.evaluate(() => globalThis.__sift.engine.pause());
    }
    await sleep(6000);
    res.typingIdle = summary(await page.evaluate((w) => globalThis.__perf.type(w, 40), nextWords(10)));
    res.submitIdle = summary(await page.evaluate((w) => globalThis.__perf.submit(w), nextWords(20)));
    const marker = await page.evaluate((m) => globalThis.__sift.engine.search(m, { mode: 'submit', channel: 'perf' }).then((x) => (x.hits || []).length), MARKER);
    if (!left && marker < 1) res.errors.push('the marker word was not found by its content');

    // three in a row: what only the first one pays is the cold cache of the index, not the scan
    res.rescans = [];
    const scanned = async () => (await page.evaluate(() => globalThis.__perf.q('SELECT max(last_scan_at) AS t FROM roots')))[0].t;
    for (let k = 0; k < 3; k++) {
      const before = await scanned();
      const s0 = Date.now();
      await page.evaluate(() => globalThis.__sift.engine.rescan(null));
      let now = before;
      while (now === before && Date.now() - s0 < 5 * 60000) { await sleep(50); now = await scanned(); }
      if (now == null || now === before) break;
      res.rescans.push(Math.round((Date.now() - s0) / 10) / 100);
      await sleep(500);
    }
    if (res.rescans.length) res.rescanSec = res.rescans[0];

    // resolves after a garbage collection, which can take a while
    const mem = await page.evaluate(() => (typeof performance.measureUserAgentSpecificMemory === 'function'
      ? Promise.race([performance.measureUserAgentSpecificMemory().then((m) => m.bytes, (e) => String(e)), new Promise((r) => setTimeout(() => r('timed out'), 120000))])
      : 'not available'));
    if (typeof mem === 'number') res.memoryMb = Math.round(mem / 1048576);
    else res.notes.push(`memory: ${mem}`);
    const est = await page.evaluate(() => navigator.storage.estimate().then((e) => e.usage, () => null));
    if (est != null) res.storageMb = Math.round(est / 1048576);
    res.external = external;
    for (const k of ['namesSec', 'rescanSec', 'memoryMb']) if (res[k] == null) res.errors.push(`${k} was not measured`);
    for (const k of ['typingBusy', 'typingIdle', 'thumbBusy']) if (!res[k] || !res[k].n) res.errors.push(`${k} was not measured`);
    if (external.length) res.errors.push(`off-origin requests: ${external.slice(0, 3).join(' ')}`);
  } catch (e) {
    res.errors.push(String((e && e.stack) || e).slice(0, 1200));
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (srv) await srv.close().catch(() => {});
    rmSync(tmp, { recursive: true, force: true });
    res.finished = new Date().toISOString();
    save();
  }
  if (existsSync(path.join(o.out, 'perf.md'))) console.log(readFileSync(path.join(o.out, 'perf.md'), 'utf8'));
  for (const e of res.errors) console.error(`perf: ${e}`);
  return res.errors.length ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { console.error(e); process.exit(1); });
}
