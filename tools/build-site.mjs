// site/ + vendor + models -> dist/ (docs/SPEC.md §13.6; lifted from the web-deploy spike). Owner: P00.
//
//   node tools/build-site.mjs [--out dist] [--base /file-organize/] [--models] [--tag v1.0.0 --sha256 <hex>]
//                             [--no-vendor-check] [--allow-missing-vendor]
//
// 1. copy site/ -> dist/ (not install.sh.tmpl, app/vendor/, app/models/, dotfiles); dist/install.sh rendered from
//    site/install.sh.tmpl with --tag/--sha256 when the template exists. --base rewrites the '/file-organize/'
//    sub-path in text files, so moving to a dedicated origin (§10.9) is a build flag.
// 2. copy site/app/vendor/ (must exist and pass `vendor.mjs --check`).
// 3. --models: every models-web.json entry with publish !== false: fetch base + (src || name) (build time only),
//    verify bytes + SHA-256, write dist/app/models/<id>/<name>. A null hash refuses the build.
// 4. dist/app/precache-manifest.js: self.SIFT_PRECACHE = {version, base, files:[{url, sha256, bytes, lazy}]} for
//    everything under dist/app/ except models/, sw.js and the manifest itself.
// 5. gates: file < 95 MB, dist < 600 MB, shell (non-lazy precache) < 3 MB gzip, no source maps, no third-party
//    URLs (tools/scan_external_urls.mjs, P15, when present).
// 6. dist/.nojekyll
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_BASE = '/file-organize/';
export const LIMITS = { fileBytes: 95 * 1024 * 1024, distBytes: 600 * 1024 * 1024, shellGzipBytes: 3 * 1024 * 1024 };
/** Lazy app code: cached on first use, verified (§10.6). Paths relative to dist/app/. */
export const LAZY_PREFIXES = ['vendor/pdfjs/', 'vendor/tesseract/', 'vendor/mediabunny', 'vendor/libheif/',
  'lib/hljs/languages/'];
// vendor/transformers/ (ORT wasm + its .mjs loader + transformers.min.js) is only needed once a model is installed:
// the P09 model download flow fetches all three through the service worker (which verifies and caches them), and the
// ML workers' module imports go through the same lazy path (§10.6, P09 SPEC-GAP 9).
export const LAZY_RE = [/^vendor\/transformers\/[^/]+\.(?:wasm|mjs|js)$/];
const TEXT_EXT = new Set(['.html', '.js', '.mjs', '.css', '.json', '.webmanifest', '.txt', '.svg', '.sh']);

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

export function parseArgs(argv) {
  const o = { out: 'dist', base: DEFAULT_BASE, models: false, tag: null, sha256: null, vendorCheck: true, allowMissingVendor: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out') o.out = argv[++i];
    else if (a === '--base') o.base = argv[++i];
    else if (a === '--models') o.models = true;
    else if (a === '--tag') o.tag = argv[++i];
    else if (a === '--sha256') o.sha256 = argv[++i];
    else if (a === '--no-vendor-check') o.vendorCheck = false;
    else if (a === '--allow-missing-vendor') o.allowMissingVendor = true;
    else throw new Error(`unknown argument ${a}`);
  }
  if (!o.base.startsWith('/') || !o.base.endsWith('/')) throw new Error('--base must start and end with /');
  return o;
}

function walk(dir, base = '') {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const r = base + e.name;
    return e.isDirectory() ? walk(path.join(dir, e.name), r + '/') : [r];
  });
}

export function isLazy(rel) {
  return LAZY_PREFIXES.some((p) => rel.startsWith(p)) || LAZY_RE.some((re) => re.test(rel));
}

function copySite(out, base, opts) {
  const site = path.join(ROOT, 'site');
  for (const rel of walk(site).sort()) {
    const parts = rel.split('/');
    if (parts.some((p) => p.startsWith('.'))) continue;
    if (rel === 'install.sh.tmpl' || rel.startsWith('app/vendor/') || rel.startsWith('app/models/')) continue;
    const src = path.join(site, rel);
    const dest = path.join(out, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (base !== DEFAULT_BASE && TEXT_EXT.has(path.extname(rel))) {
      fs.writeFileSync(dest, fs.readFileSync(src, 'utf8').replaceAll(DEFAULT_BASE, base));
    } else fs.copyFileSync(src, dest);
  }
  const tmpl = path.join(site, 'install.sh.tmpl');
  if (fs.existsSync(tmpl)) {
    if (!opts.tag || !opts.sha256) console.warn('build-site: install.sh.tmpl present but --tag/--sha256 not given; install.sh not rendered');
    else fs.writeFileSync(path.join(out, 'install.sh'), renderInstallSh(fs.readFileSync(tmpl, 'utf8'), opts.tag, opts.sha256), { mode: 0o755 });
  }
}

/** site/install.sh.tmpl -> dist/install.sh (§4: placeholders @TAG@ and @SHA256@, §13.3). Refuses a malformed tag or
 *  hash, a template without both placeholders, and any placeholder left over, so the curl|bash installer can never
 *  ship without its pinned tag and SHA-256 check. */
export function renderInstallSh(tmpl, tag, sha256) {
  if (!/^v\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(String(tag))) throw new Error(`build-site: bad --tag ${JSON.stringify(tag)} (want vX.Y.Z)`);
  if (!/^[0-9a-f]{64}$/.test(String(sha256))) throw new Error('build-site: --sha256 must be 64 lower-case hex digits');
  for (const ph of ['@TAG@', '@SHA256@']) {
    if (!tmpl.includes(ph)) throw new Error(`build-site: install.sh.tmpl has no ${ph} placeholder`);
  }
  const outText = tmpl.replaceAll('@TAG@', tag).replaceAll('@SHA256@', sha256);
  const left = outText.match(/@[A-Z0-9_]+@|\{\{[A-Z0-9_]+\}\}/);
  if (left) throw new Error(`build-site: install.sh still contains the placeholder ${left[0]}`);
  return outText;
}

function copyVendor(out, opts) {
  const vendor = path.join(ROOT, 'site/app/vendor');
  if (!fs.existsSync(path.join(vendor, 'manifest.json'))) {
    if (opts.allowMissingVendor) { console.warn('build-site: site/app/vendor missing (run npm run vendor); continuing'); return; }
    throw new Error('site/app/vendor is missing: run `npm run vendor` first');
  }
  if (opts.vendorCheck) execFileSync(process.execPath, [path.join(ROOT, 'tools/vendor.mjs'), '--check'], { stdio: 'inherit' });
  fs.cpSync(vendor, path.join(out, 'app/vendor'), { recursive: true });
}

async function fetchModels(out) {
  const spec = JSON.parse(fs.readFileSync(path.join(ROOT, 'site/app/shared/models-web.json'), 'utf8'));
  const cache = path.join(ROOT, 'node_modules/.cache/sift-models');
  for (const m of spec.models) {
    if (m.publish === false) { console.log(`models: skip ${m.id} (publish:false)`); continue; }
    for (const f of m.files) {
      if (!f.sha256 || !f.bytes) throw new Error(`models: ${m.id}/${f.name} has no pinned sha256/bytes; refusing to publish`);
      const dest = path.join(out, 'app/models', m.id, f.name);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const cached = path.join(cache, f.sha256);
      let buf = fs.existsSync(cached) ? fs.readFileSync(cached) : null;
      if (!buf || sha256(buf) !== f.sha256) {
        const url = new URL(f.src || f.name, m.base).href;
        const res = await fetch(url, { redirect: 'follow' });
        if (!res.ok) throw new Error(`models: ${url}: HTTP ${res.status}`);
        buf = Buffer.from(await res.arrayBuffer());
        fs.mkdirSync(cache, { recursive: true });
        fs.writeFileSync(cached, buf);
      }
      if (buf.length !== f.bytes || sha256(buf) !== f.sha256) throw new Error(`models: ${m.id}/${f.name}: size/hash mismatch`);
      fs.writeFileSync(dest, buf);
      console.log(`models: ${m.id}/${f.name} ${(buf.length / 1048576).toFixed(2)} MB`);
    }
  }
}

function gitShort() {
  try { return execFileSync('git', ['rev-parse', '--short=8', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim(); } catch { return 'nogit'; }
}

export function precache(appDir, base) {
  const files = [];
  for (const rel of walk(appDir).sort()) {
    if (rel.startsWith('models/') || rel === 'sw.js' || rel === 'precache-manifest.js') continue;
    if (rel.split('/').some((p) => p.startsWith('.'))) continue;
    const buf = fs.readFileSync(path.join(appDir, rel));
    files.push({ url: './' + rel, sha256: sha256(buf), bytes: buf.length, lazy: isLazy(rel) });
  }
  const h = crypto.createHash('sha256');
  const swp = path.join(appDir, 'sw.js');
  if (fs.existsSync(swp)) h.update(fs.readFileSync(swp));
  for (const f of files) h.update(`${f.url}\0${f.sha256}\n`);
  const version = `${gitShort()}-${h.digest('hex').slice(0, 12)}`;
  const body = `// GENERATED by tools/build-site.mjs - do not edit.\nself.SIFT_PRECACHE = ${JSON.stringify({ version, base, files }, null, 1)};\n`;
  fs.writeFileSync(path.join(appDir, 'precache-manifest.js'), body);
  return { version, files };
}

export function gates(out, files, appDir) {
  const problems = [];
  let total = 0;
  for (const rel of walk(out)) {
    const size = fs.statSync(path.join(out, rel)).size;
    total += size;
    if (size >= LIMITS.fileBytes) problems.push(`${rel} is ${(size / 1048576).toFixed(1)} MB (limit 95 MB)`);
    if (rel.endsWith('.map')) problems.push(`source map shipped: ${rel}`);
  }
  if (total >= LIMITS.distBytes) problems.push(`dist is ${(total / 1048576).toFixed(1)} MB (limit 600 MB)`);
  let shell = 0;
  for (const f of files) if (!f.lazy) shell += zlib.gzipSync(fs.readFileSync(path.join(appDir, f.url.slice(2)))).length;
  if (shell >= LIMITS.shellGzipBytes) problems.push(`shell is ${(shell / 1048576).toFixed(2)} MB gzip (limit 3 MB)`);
  const scanner = path.join(ROOT, 'tools/scan_external_urls.mjs');
  if (fs.existsSync(scanner)) {
    try { execFileSync(process.execPath, [scanner, out], { stdio: 'inherit' }); } catch { problems.push('scan_external_urls.mjs found third-party URLs'); }
  } else console.warn('build-site: tools/scan_external_urls.mjs not present yet (P15); URL gate skipped');
  return { problems, total, shell };
}

export async function build(opts) {
  const out = path.resolve(ROOT, opts.out);
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  copySite(out, opts.base, opts);
  copyVendor(out, opts);
  if (opts.models) await fetchModels(out);
  const appDir = path.join(out, 'app');
  const { version, files } = precache(appDir, opts.base);
  const g = gates(out, files, appDir);
  fs.writeFileSync(path.join(out, '.nojekyll'), '');
  const lazy = files.filter((f) => f.lazy).length;
  console.log(`build-site: ${version}; ${files.length} precache files (${lazy} lazy); shell ${(g.shell / 1024).toFixed(0)} KB gzip; ` +
    `dist ${(g.total / 1048576).toFixed(2)} MB -> ${path.relative(ROOT, out) || out}`);
  if (g.problems.length) {
    console.error('build-site gates failed:\n  ' + g.problems.join('\n  '));
    process.exitCode = 1;
  }
  return { out, version, files, ...g };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  build(parseArgs(process.argv.slice(2))).catch((e) => { console.error(String(e && e.stack || e)); process.exit(1); });
}
