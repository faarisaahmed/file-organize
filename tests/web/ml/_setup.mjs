// Shared setup for the P09 browser ML specs (docs/SPEC.md §14.1 P09). Owner: P09.
// Builds the real site (tools/build-site.mjs --no-vendor-check) into a temp dir, then adds, test-only:
//   app/__p09__/            harness page + worker (fixtures/harness.*, fixtures/mlhost.js)
//   app/__p09__/fx/         the generated fixtures (tools/make_fixtures.py; generated when missing), and under
//                           clip/ the photos of tests/web/ml/fixtures/photos
//   app/models/<id>/<name>  model files copied from the model cache (node_modules/.cache/sift-models/<sha256>,
//                           filled by tools/build-site.mjs --models), so the in-app
//                           downloader fetches them from this origin exactly as from GitHub Pages
// and serves it with the Pages-like server (tests/web/lib.mjs startServer). Nothing here reaches the network.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, copyFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchModels } from '../../../tools/build-site.mjs';
import { startServer, requestLog, collectErrors } from '../lib.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const MODEL_CACHE = path.join(ROOT, 'node_modules/.cache/sift-models');
export const CATALOG = JSON.parse(readFileSync(path.join(ROOT, 'site/app/shared/models-web.json'), 'utf8'));
/** Small CC0 photos named like a camera names them (sources: README.md there). */
export const PHOTOS = path.join(HERE, 'fixtures/photos');
export const SPEECH_TEXT = 'The passport is in the blue drawer next to the lighthouse photo';

export function fixturesDir() {
  const env = process.env.SIFT_FIXTURES;
  if (env && existsSync(path.join(env, 'manifest.json'))) return env;
  const dir = path.join(ROOT, 'tests/_generated/fixtures');
  if (!existsSync(path.join(dir, 'manifest.json'))) {
    const py = existsSync(path.join(ROOT, '.venv/bin/python')) ? path.join(ROOT, '.venv/bin/python') : 'python3';
    execFileSync(py, [path.join(ROOT, 'tools/make_fixtures.py'), '--out', dir], { cwd: ROOT, stdio: 'pipe' });
  }
  return dir;
}

/** Path of a cached model file, or null (the file was never fetched on this machine). */
export function cachedModelFile(f) {
  const p = path.join(MODEL_CACHE, String(f.sha256));
  if (existsSync(p)) return p;
  return null;
}

export function modelAvailable(id) {
  const m = CATALOG.models.find((x) => x.id === id);
  return Boolean(m) && m.files.every((f) => f.sha256 && cachedModelFile(f));
}

/**
 * Put models in the model cache when they are missing (CI's web job starts without one): the pinned build-time fetch
 * and derivation of tools/build-site.mjs, for these ids only. A lock keeps two spec files from doing it twice at once.
 */
export async function ensureModels(ids) {
  const missing = () => ids.filter((id) => !modelAvailable(id));
  if (!missing().length) return;
  const lock = path.join(MODEL_CACHE, '.ensure-models.lock');
  mkdirSync(MODEL_CACHE, { recursive: true });
  const until = Date.now() + 8 * 60000;
  for (;;) {
    try { mkdirSync(lock); break; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      if (Date.now() > until) throw new Error(`${lock} is held by another test run (delete it if none is running)`);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  const out = mkdtempSync(path.join(os.tmpdir(), 'sift-models-'));
  try {
    const want = missing();
    if (want.length) await fetchModels(out, { spec: { models: CATALOG.models.filter((m) => want.includes(m.id)) } });
  } finally {
    rmSync(out, { recursive: true, force: true });
    rmSync(lock, { recursive: true, force: true });
  }
}

/**
 * @param {{models?:string[], tamper?:{id:string, name:string}}} [o] models to place on the server (default: all
 *   that are cached); tamper flips one byte of one served file (hash-mismatch test).
 */
export async function setup(o = {}) {
  const dist = mkdtempSync(path.join(os.tmpdir(), 'sift-p09-dist-'));
  execFileSync(process.execPath, [path.join(ROOT, 'tools/build-site.mjs'), '--out', dist, '--no-vendor-check', '--unpublished'], { cwd: ROOT, stdio: 'pipe' });
  const p09 = path.join(dist, 'app/__p09__');
  mkdirSync(p09, { recursive: true });
  for (const f of ['harness.html', 'harness.js', 'mlhost.js']) copyFileSync(path.join(HERE, 'fixtures', f), path.join(p09, f));
  cpSync(fixturesDir(), path.join(p09, 'fx'), { recursive: true });
  cpSync(PHOTOS, path.join(p09, 'fx/clip'), { recursive: true });
  const ids = o.models || CATALOG.models.map((m) => m.id).filter(modelAvailable);
  for (const id of ids) {
    const m = CATALOG.models.find((x) => x.id === id);
    for (const f of m.files) {
      const src = cachedModelFile(f);
      if (!src) continue;
      const dst = path.join(dist, 'app/models', id, f.name);
      mkdirSync(path.dirname(dst), { recursive: true });
      copyFileSync(src, dst);
      if (o.tamper && o.tamper.id === id && o.tamper.name === f.name) {
        const b = readFileSync(dst);
        b[b.length >> 1] ^= 0xff;
        writeFileSync(dst, b);
      }
    }
  }
  const srv = await startServer({ root: dist });
  return {
    srv, dist,
    harnessUrl: (qs = '') => srv.appUrl + '__p09__/harness.html' + (qs ? `?${qs}` : ''),
    async close() { try { await srv.close(); } catch { /* closed */ } rmSync(dist, { recursive: true, force: true }); },
  };
}

/** Open the harness, wait for SW control + COI + the ml worker, configure the MlClient. */
export async function openHarness(page, env, { qs = '', config = {}, timeout = 60000 } = {}) {
  const requests = requestLog(page, env.srv.origin);
  const errors = collectErrors(page);
  await page.goto(env.harnessUrl(qs));
  await page.waitForFunction(() => window.__p09 && window.__p09.ready, null, { timeout });
  await page.evaluate((c) => window.__p09.call('configure', c), config);
  return { requests, errors };
}

export const call = (page, method, ...args) => page.evaluate(([m, a]) => window.__p09.call(m, ...a), [method, args]);
/** Call a harness method with a fixture File as its first argument. */
export const callWithFile = (page, method, rel, ...args) => page.evaluate(([m, r, a]) => window.__p09.withFile(m, r, ...a), [method, rel, args]);

/** Word error rate (tokens: lower-case words). */
export function wer(ref, hyp) {
  const t = (s) => String(s).toLowerCase().replace(/[^a-z0-9' ]+/g, ' ').split(/\s+/).filter(Boolean);
  const r = t(ref); const h = t(hyp);
  const d = Array.from({ length: r.length + 1 }, (_, i) => [i, ...Array(h.length).fill(0)]);
  for (let j = 1; j <= h.length; j++) d[0][j] = j;
  for (let i = 1; i <= r.length; i++) for (let j = 1; j <= h.length; j++) {
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (r[i - 1] === h[j - 1] ? 0 : 1));
  }
  return d[r.length][h.length] / Math.max(1, r.length);
}
