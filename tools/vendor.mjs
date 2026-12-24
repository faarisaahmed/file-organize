// Vendoring (docs/SPEC.md §13.2). Owner: P00.
//
//   node tools/vendor.mjs            read tools/vendor.d/*.json, write site/app/vendor/** + vendor/manifest.json
//                                    + LICENSES/THIRD_PARTY.md
//   node tools/vendor.mjs --check    rebuild into a temp dir and fail (exit 1) if anything differs from
//                                    site/app/vendor/manifest.json or from the files on disk (CI)
//   node tools/vendor.mjs --hljs     refresh the committed site/app/lib/hljs/ from @highlightjs/cdn-assets
//
// Manifest (tools/vendor.d/<name>.json): {"name", "items":[…], "licenses":[…]}. A licence entry is
//   {"package", "file"?, "spdx"?}           text read from node_modules/<package>/<file> (default LICENSE), or, for
//                                            packages that ship no licence file, one override:
//   {"package", "repoFile":"LICENSES/x.txt"} text read from a repo-relative file (must stay inside the repo), or
//   {"package", "text":"…"}                  inline text.
// A licence text that cannot be found fails the run (and --check). Item kinds:
//   {"from":"node_modules/pkg/file.js", "to":"pkg/file.js"}          copy one file ('*' allowed in the last
//                                                                      path component when it matches exactly one;
//    "stripSourceMappingURL":true drops a trailing `//# sourceMappingURL=` comment: the .map is never shipped)
//   {"from":"node_modules/pkg/dir/", "to":"pkg/dir/", "dir":true,
//    "include":[".js",".wasm"]}                                         copy a directory (optional suffix filter)
//   {"bundle":"music-metadata", "entry":"node_modules/…/index.js",
//    "to":"music-metadata.js", "format":"esm"}                         esbuild bundle (minify, es2022, no legal comments)
//   {"url":"https://…", "sha256":"…", "to":"…", "gzip":true}           download once (build time only), verify,
//                                                                      cached in node_modules/.cache/sift-vendor/
//   {"text":"export { t as default } from './{{base:node_modules/…/x-*.mjs}}';\n", "to":"…"}
//                                                                      generated file; {{base:glob}} = matched basename
// Nothing here runs in the shipped app; third-party hosts are contacted only by "url" items, at build time.
//
// LICENSES/THIRD_PARTY.md also gets a generated "Models" section (W1-INFRA, docs/V2-PLAN.md §5.1, §7.7): every
// site/app/shared/models-web.json entry that is published (publish !== false; bundle flags do not matter) with its
// licence, upstream, pinned source and served files (derived files carry a note), and the licence text from its
// "licenceFile" (LICENSES/models/<id>.txt). A published model without a readable licence file fails the run.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VENDOR = path.join(ROOT, 'site/app/vendor');
const MANIFEST_DIR = path.join(ROOT, 'tools/vendor.d');
const CACHE = path.join(ROOT, 'node_modules/.cache/sift-vendor');
const LICENSES = path.join(ROOT, 'LICENSES');
const CATALOG = path.join(ROOT, 'site/app/shared/models-web.json');

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const rel = (p) => path.relative(ROOT, p).split(path.sep).join('/');

export function loadManifests(dir = MANIFEST_DIR) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort().map((f) => {
    const m = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    if (!m.name || !Array.isArray(m.items)) throw new Error(`${f}: needs "name" and "items"`);
    return m;
  });
}

function safeTo(to) {
  const n = path.posix.normalize(String(to));
  if (!n || n.startsWith('/') || n.startsWith('..') || n.includes('/../')) throw new Error(`bad "to": ${to}`);
  return n;
}

export function globOne(pattern) {
  const abs = path.join(ROOT, pattern);
  const base = path.basename(abs);
  if (!base.includes('*')) {
    if (!fs.existsSync(abs)) throw new Error(`missing ${pattern} (run npm ci)`);
    return abs;
  }
  const re = new RegExp('^' + base.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
  const dir = path.dirname(abs);
  const hits = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => re.test(f)) : [];
  if (hits.length !== 1) throw new Error(`${pattern}: expected exactly one match, got ${hits.length}`);
  return path.join(dir, hits[0]);
}

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? walk(p) : [p];
  });
}

async function fetchPinned(item) {
  if (!/^[0-9a-f]{64}$/.test(item.sha256 || '')) throw new Error(`${item.url}: "url" items need a pinned sha256`);
  const cached = path.join(CACHE, item.sha256);
  if (fs.existsSync(cached)) {
    const buf = fs.readFileSync(cached);
    if (sha256(buf) === item.sha256) return buf;
    fs.rmSync(cached);
  }
  const res = await fetch(item.url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`${item.url}: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const got = sha256(buf);
  if (got !== item.sha256) throw new Error(`${item.url}: sha256 ${got} != pinned ${item.sha256}`);
  fs.mkdirSync(CACHE, { recursive: true });
  fs.writeFileSync(cached, buf);
  return buf;
}

async function bundle(item) {
  const esbuild = await import('esbuild');
  const r = await esbuild.build({
    entryPoints: [path.join(ROOT, item.entry)], bundle: true, write: false, minify: true, legalComments: 'none',
    format: item.format || 'esm', target: 'es2022', platform: 'browser', sourcemap: false, logLevel: 'silent',
    absWorkingDir: ROOT, define: item.define || {}, external: item.external || [],
    mainFields: ['browser', 'module', 'main'], conditions: ['browser', 'import', 'module', 'default'],
  });
  return Buffer.from(r.outputFiles[0].contents);
}

/** Produce every output of every manifest into `out`; returns [{file, sha256, bytes, from}]. */
export async function vendorInto(out, manifests = loadManifests(), log = () => {}) {
  const files = [];
  const put = (to, buf, from) => {
    const dest = path.join(out, safeTo(to));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, buf);
    files.push({ file: safeTo(to), sha256: sha256(buf), bytes: buf.length, from });
    log(`${(buf.length / 1024).toFixed(0).padStart(8)} KB  ${safeTo(to)}`);
  };
  for (const m of manifests) {
    for (const item of m.items) {
      if (item.dir) {
        const src = path.join(ROOT, item.from);
        if (!fs.existsSync(src)) throw new Error(`missing ${item.from} (run npm ci)`);
        for (const f of walk(src).sort()) {
          if (item.include && !item.include.some((s) => f.endsWith(s))) continue;
          put(path.posix.join(item.to, path.relative(src, f).split(path.sep).join('/')), fs.readFileSync(f), rel(f));
        }
      } else if (item.from) {
        const src = globOne(item.from);
        let buf = fs.readFileSync(src);
        if (item.stripSourceMappingURL) buf = stripSourceMappingURL(buf);
        put(item.to, buf, rel(src));
      } else if (item.bundle) {
        put(item.to, await bundle(item), `bundle:${item.bundle}`);
      } else if (item.url) {
        let buf = await fetchPinned(item);
        if (item.gzip) buf = zlib.gzipSync(buf, { level: 9, mtime: 0 });
        put(item.to, buf, item.url);
      } else if (typeof item.text === 'string') {
        const text = item.text.replace(/\{\{base:([^}]+)\}\}/g, (_, g) => path.basename(globOne(g)));
        put(item.to, Buffer.from(text), 'generated');
      } else {
        throw new Error(`${m.name}: unknown item ${JSON.stringify(item)}`);
      }
    }
  }
  files.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  return files;
}

/** Drop a trailing `//# sourceMappingURL=…` line (the .map files are never vendored). */
export function stripSourceMappingURL(buf) {
  return Buffer.from(String(buf).replace(/\n?\/\/# sourceMappingURL=[^\n]*\n?$/, '\n'));
}

function lockVersion(pkg) {
  const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));
  const e = lock.packages && lock.packages[`node_modules/${pkg}`];
  return e ? e.version : '?';
}

/** The licence text of one manifest licence entry (see the header): inline `text`, a repo-relative `repoFile`, or
 * node_modules/<package>/<file>. Throws when it cannot be found, so a missing licence never ships silently. */
export function licenceText(l, root = ROOT) {
  if (typeof l.text === 'string') {
    if (!l.text.trim()) throw new Error(`licence for ${l.package}: empty inline text`);
    return l.text.trim();
  }
  let file;
  if (l.repoFile) {
    file = path.resolve(root, l.repoFile);
    const rel = path.relative(root, file);
    if (path.isAbsolute(l.repoFile) || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`licence for ${l.package}: repoFile must be a path inside the repo: ${l.repoFile}`);
    }
  } else file = path.join(root, 'node_modules', l.package, l.file || 'LICENSE');
  if (!fs.existsSync(file)) throw new Error(`licence for ${l.package}: ${path.relative(root, file)} not found`);
  return fs.readFileSync(file, 'utf8').trim();
}

export function loadCatalog(file = CATALOG) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

const DERIVE_NOTES = {
  'static-int8': 'int8 table quantised from the published fp32 table (tools/derive_model.py static-int8)',
  'onnx-extract': 'graph split of the published ONNX model, weights unchanged (tools/derive_model.py onnx-extract)',
  'onnx-meta': "read from the published ONNX model's metadata (tools/derive_model.py onnx-meta)",
};

/** The generated "Models" section: published catalogue entries only (publish !== false), independent of bundle. */
export function modelsMarkdown(catalog, root = ROOT) {
  const lines = [
    '## Models (served from this site by the browser app; fetched at build time from pinned revisions, verified by SHA-256, not committed)',
    '',
  ];
  const published = (catalog && catalog.models || []).filter((m) => m && m.publish !== false);
  for (const m of published) {
    if (!m.licenceFile) throw new Error(`model ${m.id}: published but has no "licenceFile"`);
    lines.push(`### ${m.id}${m.label ? ` (${m.label})` : ''}`, '');
    lines.push(`License: ${m.licence || '?'}`, '');
    if (m.upstream) lines.push(`Upstream: ${m.upstream}`, '');
    if (m.base) lines.push(`Pinned source: ${m.base}`, '');
    lines.push('Files served:', '');
    for (const f of m.files || []) {
      if (f.serve === false) continue;
      const src = f.src && f.src !== f.name ? ` (from \`${f.src}\`)` : '';
      const note = f.derive ? ` - derived from \`${f.derive.from}\`: ${DERIVE_NOTES[f.derive.op] || f.derive.op}` : '';
      lines.push(`- \`${f.name}\`${src}, ${f.bytes} bytes${note}`);
    }
    lines.push('');
    lines.push('```', licenceText({ package: m.id, repoFile: m.licenceFile }, root), '```', '');
  }
  if (!published.length) lines.push('(none)', '');
  return lines;
}

export function thirdPartyMarkdown(manifests, catalog = loadCatalog()) {
  const lines = [
    '# Third-party software in Sift',
    '',
    'GENERATED by `node tools/vendor.mjs` - do not edit by hand.',
    '',
    '## Browser libraries (vendored into `site/app/vendor/` at build time, not committed)',
    '',
  ];
  const seen = new Set();
  for (const m of manifests) {
    for (const l of m.licenses || []) {
      if (seen.has(l.package)) continue;
      seen.add(l.package);
      lines.push(`### ${l.package} ${lockVersion(l.package)} (${m.name})`, '');
      if (l.spdx) lines.push(`License: ${l.spdx}`, '');
      lines.push('```', licenceText(l), '```', '');
    }
  }
  if (!seen.size) lines.push('(none yet)', '');
  lines.push(
    '## Committed third-party files',
    '',
    `- \`site/app/lib/hljs/\`: highlight.js ${lockVersion('@highlightjs/cdn-assets')} (BSD-3-Clause, see \`site/app/lib/hljs/LICENSE\`).`,
    '- `site/app/shared/languages.json`: derived from GitHub Linguist data (MIT, see `LICENSES/linguist-MIT.txt`).',
    '- `mac/vendor/silero_vad_v6.onnx`: Silero VAD v6 (MIT, see `LICENSES/silero-MIT.txt`).',
    '',
    '## Python packages',
    '',
    'Pinned with hashes in `requirements.lock.txt`. `mutagen` is GPL-2.0-or-later and `pillow_heif` bundles',
    'LGPL/GPL codecs (its binary wheels are GPL-2.0 as a whole, because of x265); both are used unmodified.',
    '',
    '- **Mac app:** the user installs them into their own virtualenv; Sift does not redistribute them. ffmpeg/ffprobe come',
    '  from Homebrew and are not bundled.',
    '- **Windows program** (built by CI for tests, not released): `requirements-win.lock.txt`. The program contains the',
    '  packages, `mutagen` and `pillow_heif` with its codecs included, and an LGPL build of ffmpeg as a separate program. So',
    '  the GPL applies to passing on that program as a whole, although Sift\'s own source is MIT. The program lists all parts',
    '  with their licences and where their source is (`licences()` in `tools/win_build.py`).',
    '',
    '## Mac app models',
    '',
    'Downloaded by the Mac app only on explicit request, verified by SHA-256; licences are listed per model in',
    '`site/app/shared/models-mac.json` and shown in Settings → Helpers.',
    '',
    ...modelsMarkdown(catalog),
  );
  return lines.join('\n');
}

function refreshHljs() {
  const S = path.join(ROOT, 'node_modules/@highlightjs/cdn-assets');
  const D = path.join(ROOT, 'site/app/lib/hljs');
  fs.mkdirSync(path.join(D, 'languages'), { recursive: true });
  fs.mkdirSync(path.join(D, 'styles'), { recursive: true });
  fs.copyFileSync(path.join(S, 'es/core.min.js'), path.join(D, 'core.min.js'));
  for (const f of fs.readdirSync(path.join(S, 'es/languages')).filter((x) => x.endsWith('.min.js'))) {
    fs.copyFileSync(path.join(S, 'es/languages', f), path.join(D, 'languages', f));
  }
  for (const f of ['github.min.css', 'github-dark.min.css']) fs.copyFileSync(path.join(S, 'styles', f), path.join(D, 'styles', f));
  fs.copyFileSync(path.join(S, 'LICENSE'), path.join(D, 'LICENSE'));
  console.log('refreshed site/app/lib/hljs');
}

async function main(argv) {
  if (argv.includes('--hljs')) return refreshHljs();
  const manifests = loadManifests();
  const check = argv.includes('--check');
  const md = thirdPartyMarkdown(manifests);
  if (check) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sift-vendor-'));
    try {
      const files = await vendorInto(tmp, manifests);
      const mpath = path.join(VENDOR, 'manifest.json');
      const problems = [];
      if (!fs.existsSync(mpath)) problems.push('site/app/vendor/manifest.json is missing (run npm run vendor)');
      else {
        const have = JSON.parse(fs.readFileSync(mpath, 'utf8')).files || [];
        const key = (f) => `${f.file} ${f.sha256} ${f.bytes}`;
        const a = new Set(have.map(key)), b = new Set(files.map(key));
        for (const k of b) if (!a.has(k)) problems.push(`differs from manifest: ${k}`);
        for (const k of a) if (!b.has(k)) problems.push(`stale manifest entry: ${k}`);
        for (const f of have) {
          const p = path.join(VENDOR, f.file);
          if (!fs.existsSync(p) || sha256(fs.readFileSync(p)) !== f.sha256) problems.push(`on disk differs: ${f.file}`);
        }
      }
      const tp = path.join(LICENSES, 'THIRD_PARTY.md');
      if (!fs.existsSync(tp) || fs.readFileSync(tp, 'utf8') !== md) problems.push('LICENSES/THIRD_PARTY.md is out of date');
      if (problems.length) {
        console.error(problems.join('\n'));
        process.exitCode = 1;
      } else console.log(`vendor --check: ${files.length} files match`);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    return;
  }
  fs.rmSync(VENDOR, { recursive: true, force: true });
  fs.mkdirSync(VENDOR, { recursive: true });
  const files = await vendorInto(VENDOR, manifests, (s) => console.log(s));
  fs.writeFileSync(path.join(VENDOR, 'manifest.json'), JSON.stringify({ files }, null, 1) + '\n');
  fs.mkdirSync(LICENSES, { recursive: true });
  fs.writeFileSync(path.join(LICENSES, 'THIRD_PARTY.md'), md);
  const total = files.reduce((n, f) => n + f.bytes, 0);
  console.log(`vendored ${files.length} files, ${(total / 1048576).toFixed(2)} MB`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((e) => { console.error(String(e && e.stack || e)); process.exit(1); });
}
