// Static half of the privacy audit: list every absolute http(s)/ws(s) URL string that ships in the
// site, and FAIL if a host is not on the allowlist. The runtime half is tests/network-audit.mjs.
// Vendored libraries routinely embed CDN defaults (cdn.jsdelivr.net, huggingface.co, unpkg.com);
// this catches them at build time so every one is either configured away or consciously allowed.
//
//   node tools/scan-external-urls.mjs <siteDir> [--allow host,host]
import fs from 'node:fs';
import path from 'node:path';

const [siteDir, ...rest] = process.argv.slice(2);
const allow = new Set(['www.w3.org' /* XML namespaces, never fetched */,
  ...(rest[0] === '--allow' ? rest[1].split(',') : [])]);
const TEXT = /\.(html|js|mjs|css|json|webmanifest|svg|txt)$/i;
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
const hits = new Map();
for (const f of walk(siteDir)) {
  if (!TEXT.test(f)) continue;
  for (const m of fs.readFileSync(f, 'utf8').matchAll(/\b(?:https?|wss?):\/\/([a-z0-9.-]+\.[a-z]{2,})(?:[:/][^\s"'`)<>]*)?/gi)) {
    const host = m[1].toLowerCase();
    if (allow.has(host)) continue;
    if (!hits.has(host)) hits.set(host, new Set());
    hits.get(host).add(path.relative(siteDir, f));
  }
}
if (!hits.size) { console.log('external-url scan: clean'); process.exit(0); }
for (const [host, files] of hits) console.log(`external host "${host}" referenced in: ${[...files].join(', ')}`);
process.exit(1);
