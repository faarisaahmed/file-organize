// Screenshot runner: the real browser app over the real fixture library, in CI only (docs/V2-PLAN.md §10; v1:
// docs/SPEC.md §14.7). Owner: W1-INFRA.
//
//   node tests/e2e/screenshots.mjs [outDir=test-results/screenshots] [--channel chrome] [--sets a,b|all|legacy]
//                                  [--final]   (= --sets legacy-final, the v1 flag)
//
// NEVER run this on a developer machine (a GPU sentinel kills local Chromium): dispatch the CI workflow instead:
//   gh workflow run ci.yml --ref main -f sets=<set,set> -f shots_only=true
//
// Sets are modules tests/e2e/shots/<set>.mjs (files starting with '_' are helpers):
//   export const set = { name: 'search', needs: 'fixtures' | 'demo' | 'landing' | 'fake',
//                        viewport: { width: 1440, height: 900 }, scale: 1,
//                        themes?: ['light', 'dark'], strict?: false, fake?: {FakeEngine options}, query?: '' };
//   export async function run(t) { … }
//   optional (needs 'fixtures' only): beforeIndex(t) with the Welcome sheet open, before the fixture folder is
//   dropped; whileIndexing(t) right after the drop, before the runner waits for the engine to go idle.
// `--sets all` = every set whose name does not start with 'legacy'; `--sets legacy` = the v1 sets (legacy-final,
// legacy-audit, legacy-ux, legacy-delight), kept for before/after comparisons.
//
// What each `needs` gets (t.page):
//   fixtures  one shared browser context: the real app (BrowserEngine, service worker, self-hosted models) after
//             the fixture folder (tools/make_fixtures.py) was dropped on the Welcome sheet with the "speech and
//             photos" switch as it defaults, indexed until idle (≤ 15 min). Sets run in order on the same page; the
//             context's device scale is the largest `scale` of the selected fixture sets.
//   demo      a fresh context on app/?demo (the sample library), ready
//   landing   a fresh context on the landing page, fonts loaded
//   fake      a fresh context on the app with the FakeEngine of tests/web/lib.mjs (set.fake options, default
//             {kind: 'web'})
// t: page, context, browser, set, env (site server, fixture dir), shoot(name, {themes, fullPage, clip, selector,
//    page, settleMs}), search(q), selectHit(q, relPath), focusRow(q, relPath?), runQuery(q), closeAll(),
//    escapeDialogs(n), waitThumbs(), waitIdle(opts), setViewport(w, h), newPage(), step(name, fn), fail(name, err),
//    log(msg), dir (this set's output dir), data (free-form object saved in report.json).
// Output: <out>/<set>/<nn>-<name>-<theme>.png (nn counts shoot() calls per set) and <out>/report.json.
// A failing step or set is recorded in report.json and never fails the job, except for strict sets (`final` and
// `legacy-final` by default): there console errors, requests that leave the origin, failed steps and PNGs of
// 400 KB or more fail the job (exit 1). Fixtures only, never real user data.
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const SHOTS_DIR = path.join(HERE, 'shots');
export const LEGACY_ORDER = ['legacy-final', 'legacy-audit', 'legacy-ux', 'legacy-delight'];
export const NEEDS = ['fixtures', 'demo', 'landing', 'fake'];
export const STRICT_SETS = ['final', 'legacy-final'];
export const PNG_LIMIT_KB = 400;
const DEFAULT_VIEWPORT = { width: 1440, height: 900 };

export function parseArgs(argv, root = path.resolve(HERE, '../..')) {
  const o = { out: null, channel: process.env.SIFT_PW_CHANNEL || undefined, sets: 'all' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--channel') o.channel = argv[++i];
    else if (a === '--sets') o.sets = argv[++i] || '';
    else if (a.startsWith('--sets=')) o.sets = a.slice(7);
    else if (a === '--final') o.sets = 'legacy-final';
    else if (a.startsWith('--')) throw new Error(`unknown argument ${a}`);
    else if (!o.out) o.out = a;
    else throw new Error(`unexpected argument ${a}`);
  }
  o.out = path.resolve(o.out || path.join(root, 'test-results/screenshots'));
  return o;
}

/** Set names available in a shots directory (helpers starting with '_' excluded). */
export function discoverSets(dir = SHOTS_DIR) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith('.mjs') && !f.startsWith('_')).map((f) => f.slice(0, -4)).sort();
}

/** 'all' | 'legacy' | 'a,b' (mixable: 'legacy,search') -> ordered, de-duplicated set names; unknown names throw. */
export function resolveSets(spec, available) {
  const have = new Set(available);
  const out = [];
  const add = (n) => { if (!out.includes(n)) out.push(n); };
  for (const raw of String(spec || 'all').split(',').map((s) => s.trim()).filter(Boolean)) {
    if (raw === 'all') available.filter((n) => !n.startsWith('legacy')).forEach(add);
    else if (raw === 'legacy') {
      LEGACY_ORDER.filter((n) => have.has(n)).forEach(add);
      available.filter((n) => n.startsWith('legacy') && !LEGACY_ORDER.includes(n)).forEach(add);
    } else if (have.has(raw)) add(raw);
    else throw new Error(`unknown screenshot set "${raw}" (have: ${available.join(', ') || 'none'})`);
  }
  return out;
}

/** Validate and complete a module's `set` export. */
export function normalizeSet(name, s = {}) {
  const set = { ...s, name: s.name || name };
  if (set.name !== name) throw new Error(`shots/${name}.mjs: set.name is "${set.name}", expected "${name}"`);
  set.needs = set.needs || 'fixtures';
  if (!NEEDS.includes(set.needs)) throw new Error(`shots/${name}.mjs: needs must be one of ${NEEDS.join(', ')}`);
  set.viewport = { ...DEFAULT_VIEWPORT, ...(set.viewport || {}) };
  set.scale = Number(set.scale) > 0 ? Number(set.scale) : 1;
  set.themes = Array.isArray(set.themes) && set.themes.length ? set.themes : ['light', 'dark'];
  set.strict = typeof set.strict === 'boolean' ? set.strict : STRICT_SETS.includes(name);
  return set;
}

export function slug(name) {
  return String(name).toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/^-+|-+$/g, '') || 'shot';
}

/** <set>/<nn>-<name>-<theme>.png */
export function shotFile(setName, n, name, theme) {
  return `${setName}/${String(n).padStart(2, '0')}-${slug(name)}-${theme}.png`;
}

const msg = (e) => String((e && e.message) || e).slice(0, 300);

/**
 * Import and validate the selected modules. A module that fails to import, has no run(t) or an invalid `set` never
 * stops the others: it comes back in `broken` as {name, error}.
 * @returns {Promise<{mods:{name:string, mod:object, set:object}[], broken:{name:string, error:string}[]}>}
 */
export async function loadSets(names, dir = SHOTS_DIR) {
  const mods = [];
  const broken = [];
  for (const name of names) {
    try {
      const mod = await import(pathToFileURL(path.join(dir, `${name}.mjs`)).href);
      if (typeof mod.run !== 'function') throw new Error(`shots/${name}.mjs exports no run(t)`);
      mods.push({ name, mod, set: normalizeSet(name, mod.set) });
    } catch (e) { broken.push({ name, error: msg(e) }); }
  }
  return { mods, broken };
}

async function main(argv) {
  const opts = parseArgs(argv);
  const names = resolveSets(opts.sets, discoverSets());
  mkdirSync(opts.out, { recursive: true });
  const report = { sets: {}, setup: null, models: null, errors: [], external: [], selected: names, started: new Date().toISOString() };
  const save = () => writeFileSync(path.join(opts.out, 'report.json'), JSON.stringify(report, null, 1));
  if (!names.length) {
    console.log(`screenshots: no sets selected by "${opts.sets}" (available: ${discoverSets().join(', ') || 'none'})`);
    save();
    return 0;
  }
  const { mods, broken } = await loadSets(names);
  for (const b of broken) {
    // recorded and skipped, so one package's broken module does not cost everyone else's screenshots
    report.sets[b.name] = { shots: [], failed: [{ step: 'load', error: b.error }], console: [], external: [], ms: 0, data: {} };
    console.error(`[${b.name}] load: FAILED ${b.error}`);
    if (STRICT_SETS.includes(b.name)) report.errors.push(`${b.name} load: ${b.error}`);
  }
  if (!mods.length) {
    save();
    console.error('screenshots: none of the selected sets could be loaded');
    return 1;
  }

  const { chromium } = await import('playwright');
  const setup = await import('../web/e2e/setup.mjs');
  const lib = await import('./shots/_lib.mjs');
  const env = await setup.setupSite();
  const browser = await chromium.launch({ channel: opts.channel });
  const log = (s) => console.error(s);

  /** A tracked browser context: console errors and off-origin requests, sliced per set. */
  async function newContext(viewport, scale) {
    const context = await browser.newContext({ viewport, deviceScaleFactor: scale, serviceWorkers: 'allow' });
    const net = await setup.guardNetwork(context, env.srv.origin);
    const errors = [];
    const watch = (p) => {
      p.on('pageerror', (e) => errors.push('pageerror: ' + (e && e.message)));
      p.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
      return p;
    };
    const page = watch(await context.newPage());
    return { context, net, errors, watch, page };
  }

  const counters = {};
  function makeT(entry, ctx) {
    const { set } = entry;
    const rep = report.sets[set.name];
    const dir = path.join(opts.out, set.name);
    const t = {
      set, env, browser, context: ctx.context, page: ctx.page, dir, data: rep.data, log,
      async shoot(name, o = {}) {
        const page = o.page || t.page;
        const themes = o.themes || set.themes;
        const n = (counters[set.name] = (counters[set.name] || 0) + 1);   // per set, across hooks and run
        mkdirSync(dir, { recursive: true });
        for (const theme of themes) {
          await page.emulateMedia({ colorScheme: theme });
          await page.waitForTimeout(o.settleMs ?? 400);
          // a <picture> takes another file for the other theme: wait until every picture that loads is drawn
          await page.evaluate(() => Promise.race([Promise.all([...document.images].filter((im) => im.loading !== 'lazy').map((im) => im.decode().catch(() => {}))),
            new Promise((r) => setTimeout(r, 4000))])).catch(() => {});
          const rel = shotFile(set.name, n, name, theme);
          const file = path.join(opts.out, rel);
          if (o.selector) await page.locator(o.selector).first().screenshot({ path: file });
          else await page.screenshot({ path: file, fullPage: Boolean(o.fullPage), clip: o.clip });
          const kb = Math.round(statSync(file).size / 1024);
          rep.shots.push({ file: rel, kb });
          if (set.strict && kb >= PNG_LIMIT_KB) report.errors.push(`${rel} is ${kb} KB (limit ${PNG_LIMIT_KB} KB)`);
        }
        await page.emulateMedia({ colorScheme: 'light' });
      },
      fail(step, e) {
        rep.failed.push({ step, error: msg(e) });
        log(`[${set.name}] ${step}: FAILED ${msg(e)}`);
        if (set.strict) report.errors.push(`${set.name} ${step}: ${msg(e)}`);
      },
      async step(step, fn) {
        try { await fn(); return true; } catch (e) { t.fail(step, e); return false; }
      },
      newPage: async () => ctx.watch(await ctx.context.newPage()),
      search: (q) => lib.search(t.page, q),
      selectHit: (q, rel) => lib.selectHit(t.page, q, rel),
      focusRow: (q, rel) => lib.focusRow(t.page, q, rel),
      runQuery: (q, o) => setup.runQuery(t.page, q, o),
      closeAll: () => lib.closeAll(t.page),
      escapeDialogs: (k) => lib.escapeDialogs(t.page, k),
      waitThumbs: (ms) => lib.waitThumbs(t.page, ms),
      waitIdle: (o = {}) => setup.waitIdle(t.page, { log, ...o }),
      setViewport: (width, height) => t.page.setViewportSize({ width, height }),
    };
    return t;
  }

  /** Run fn for a set, attributing console errors and off-origin requests that happen meanwhile. */
  async function attributed(entry, ctx, fn) {
    const rep = report.sets[entry.set.name];
    const e0 = ctx.errors.length;
    const x0 = ctx.net.external().length;
    const t0 = Date.now();
    try { await fn(); } catch (e) { makeT(entry, ctx).fail('run', e); }
    rep.ms += Date.now() - t0;
    const errs = ctx.errors.slice(e0);
    const ext = ctx.net.external().slice(x0).map((r) => r.url);
    rep.console.push(...errs.map((s) => s.slice(0, 300)));
    rep.external.push(...ext);
    if (entry.set.strict) {
      report.errors.push(...errs.map((s) => `${entry.set.name}: ${s.slice(0, 300)}`));
      report.external.push(...ext);
    }
  }

  for (const e of mods) {
    report.sets[e.name] = { needs: e.set.needs, viewport: e.set.viewport, scale: e.set.scale, strict: e.set.strict,
      shots: [], failed: [], console: [], external: [], ms: 0, data: {} };
  }
  const byNeed = (need) => mods.filter((e) => e.set.needs === need);
  try {
    // cheap sets first, each in its own context
    for (const need of ['landing', 'demo', 'fake']) {
      for (const entry of byNeed(need)) {
        const ctx = await newContext(entry.set.viewport, entry.set.scale);
        try {
          await attributed(entry, ctx, async () => {
            if (need === 'landing') {
              await ctx.page.goto(env.srv.url);
              await ctx.page.locator('#open-web').waitFor({ timeout: 30000 }).catch(() => {});
              await ctx.page.evaluate(() => document.fonts.ready);
            } else if (need === 'demo') {
              await ctx.page.goto(env.srv.appUrl + '?demo');
              await ctx.page.waitForFunction(() => globalThis.__sift && globalThis.__sift.ready === true, null, { timeout: 60000 });
              await ctx.page.waitForTimeout(2500);
            } else {
              const { openApp } = await import('../web/lib.mjs');
              await openApp(ctx.page, env.srv, { engine: 'fake', fake: entry.set.fake || { kind: 'web' }, query: entry.set.query || '' });
            }
            await entry.mod.run(makeT(entry, ctx));
          });
        } finally {
          await ctx.context.close().catch(() => {});
          save();
        }
      }
    }

    // fixture sets: one context, the real engine indexes the fixture folder once
    const fx = byNeed('fixtures');
    if (fx.length) {
      const scale = Math.max(...fx.map((e) => e.set.scale));
      const ctx = await newContext(fx[0].set.viewport, scale);
      ctx.page.on('console', (m) => { if (m.type() === 'warning') log('console warning: ' + m.text()); });
      const strictFx = fx.some((e) => e.set.strict);
      report.setup = { scale, ms: 0, console: [], external: [], failed: null };
      const s0 = Date.now();
      let ready = false;
      try {
        await setup.openRealApp(ctx.page, env.srv);
        await ctx.page.locator('.welcome-speech input[type="checkbox"]').waitFor({ timeout: 30000 });
        for (const e of fx) if (typeof e.mod.beforeIndex === 'function') await attributed(e, ctx, () => e.mod.beforeIndex(makeT(e, ctx)));
        await lib.dropFolder(ctx.context, ctx.page, env.fxDir);
        for (const e of fx) if (typeof e.mod.whileIndexing === 'function') await attributed(e, ctx, () => e.mod.whileIndexing(makeT(e, ctx)));
        const idle = await setup.waitIdle(ctx.page, { timeoutMs: 15 * 60000, log });
        report.models = Object.fromEntries(idle.models.map((m) => [m.id, m.state]));
        if (idle.timedOut) throw new Error('indexing did not finish in 15 min');
        // close whatever sheet is still open (the Welcome "done" step) and let Home settle
        await lib.escapeDialogs(ctx.page, 3, 300);
        await ctx.page.waitForTimeout(800);
        ready = true;
      } catch (e) {
        report.setup.failed = msg(e);
        log(`fixtures setup: FAILED ${msg(e)}`);
        if (strictFx) report.errors.push(`fixtures setup: ${msg(e)}`);
      }
      report.setup.ms = Date.now() - s0;
      // errors before any set ran belong to the setup (hooks attribute their own)
      report.setup.console = ctx.errors.map((s) => s.slice(0, 300));
      report.setup.external = ctx.net.external().map((r) => r.url);
      if (strictFx) {
        report.errors.push(...report.setup.console.map((s) => `fixtures setup: ${s}`));
        report.external.push(...report.setup.external);
      }
      ctx.errors.length = 0;
      save();
      for (const entry of fx) {
        if (!ready) { report.sets[entry.name].failed.push({ step: 'setup', error: report.setup.failed }); continue; }
        await attributed(entry, ctx, async () => {
          await ctx.page.setViewportSize(entry.set.viewport);
          await entry.mod.run(makeT(entry, ctx));
        });
        await lib.closeAll(ctx.page).catch(() => {});
        save();
      }
      await ctx.context.close().catch(() => {});
    }
  } finally {
    await browser.close().catch(() => {});
    await env.close();
    report.finished = new Date().toISOString();
    save();
  }
  const summary = Object.fromEntries(Object.entries(report.sets).map(([k, v]) => [k, { shots: v.shots.length, failed: v.failed.length, console: v.console.length, external: v.external.length }]));
  console.log(JSON.stringify({ summary, errors: report.errors, external: report.external, models: report.models }, null, 1));
  return report.errors.length || report.external.length ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => { console.error(String((e && e.stack) || e)); process.exit(1); });
}
