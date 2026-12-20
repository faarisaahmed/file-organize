// What the deploy workflow runs: site/ (committed, hand-written, unbundled) -> _site/ (published).
//   1. copy site/ verbatim            2. vendor large assets pinned in assets.lock.json
//   3. scan for third-party URLs      4. generate app/precache-manifest.js        5. size report
//   node tools/build-site.mjs [outDir=_site]
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const here = path.dirname(new URL(import.meta.url).pathname), root = path.dirname(here);
const out = path.resolve(process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : '_site');
const run = (script, ...a) => execFileSync(process.execPath, [path.join(here, script), ...a], { stdio: 'inherit' });

fs.rmSync(out, { recursive: true, force: true });
fs.cpSync(path.join(root, 'site'), out, { recursive: true });
run('vendor-assets.mjs', path.join(root, 'assets.lock.json'), out, ...(process.env.ASSET_CACHE ? ['--cache', process.env.ASSET_CACHE] : []));
run('scan-external-urls.mjs', out, '--allow', 'github.com');       // github.com: the "Get the Mac app" link (a navigation, not a subresource)
run('gen-precache.mjs', path.join(out, 'app'));

const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
const all = walk(out).map((f) => [f, fs.statSync(f).size]);
const total = all.reduce((a, [, s]) => a + s, 0), biggest = all.sort((a, b) => b[1] - a[1])[0];
console.log(`site: ${all.length} files, ${(total / 1048576).toFixed(2)} MB (limit 1024 MB); largest ${path.relative(out, biggest[0])} ${(biggest[1] / 1048576).toFixed(2)} MB`);
if (total > 1024 ** 3) { console.error('site exceeds the 1 GB GitHub Pages limit'); process.exit(1); }
