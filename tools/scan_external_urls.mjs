// Static half of the privacy audit (docs/SPEC.md §12 G1/G2, §13.2, §13.6): list every absolute http(s)/ws(s) URL that
// ships in a built site and FAIL unless each one is explained below. The runtime half is tests/audit/network-audit.mjs.
// Owner: P15 (lifted from docs/spikes/web-deploy/tools/scan-external-urls.mjs, made strict: an allowed host is allowed
// only in the files listed for it, so a new library or a new code path that adds the same host fails the build).
//
//   node tools/scan_external_urls.mjs <dir> [--json] [--allow host[,host]]
//
// Exit 0 = clean, 1 = unexplained URLs (printed with context), 2 = usage error. build-site.mjs runs it on dist/.
// Module use: import { scanDir, ALLOW } from './scan_external_urls.mjs'.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TEXT = /\.(?:html?|js|mjs|cjs|css|json|webmanifest|svg|txt|xml|sh)$/i;
const URL_RE = /\b(?:https?|wss?):\/\/([a-z0-9.-]+\.[a-z]{2,})(?::\d+)?(?:[/?#][^\s"'`)<>\\]*)?/gi;

/** Our own address (the Pages site and the repository it is built from). Links and the install command only. */
const OWN_SITE = 'faarisaahmed.github.io';
const OWN_REPO = /^https:\/\/github\.com\/faarisaahmed\/file-organize(?:[/?#]|$)/;

/**
 * Every host that may appear in the built site, where, and why it is never contacted at run time.
 * `files` are regexes on the path relative to the scanned directory. Hosts not listed here fail; listed hosts in other
 * files fail. "never fetched" claims about library defaults are backed by the network audit (0 requests off-origin).
 */
export const ALLOW = [
  { host: 'www.w3.org', files: [/./], why: 'XML/SVG namespace identifiers, compared as strings, never fetched' },
  { host: 'ns.adobe.com', files: [/^app\/vendor\/(?:exifr\.js|pdfjs\/pdf\.worker\.min\.mjs)$/], why: 'XMP/XFA namespace identifiers compared as strings' },
  { host: 'www.xfa.org', files: [/^app\/vendor\/pdfjs\/pdf\.worker\.min\.mjs$/], why: 'XFA namespace identifiers compared as strings' },
  { host: 'musicbrainz.org', files: [/^app\/vendor\/music-metadata\.js$/], why: 'ID3 UFID owner identifier compared as a string' },
  { host: 'example.com', files: [/^app\/vendor\/pdfjs\/pdf\.min\.mjs$/], why: 'pdf.js base for URL validation (new URL(x, base)), never fetched' },
  { host: 'foo.bar', files: [/^app\/vendor\/pdfjs\/pdf\.min\.mjs$/], why: 'pdf.js base for URL parsing, never fetched' },
  // licence and documentation references inside comments or error/warning strings
  { host: 'www.apache.org', files: [/^app\/vendor\/pdfjs\//], why: 'licence header comment' },
  { host: 'mozilla.org', files: [/^app\/vendor\/mediabunny\.min\.mjs$/], why: 'MPL licence header comment' },
  { host: 'www.webmproject.org', files: [/^app\/vendor\/mediabunny\.min\.mjs$/], why: 'text of an error message' },
  { host: 'aomediacodec.github.io', files: [/^app\/vendor\/mediabunny\.min\.mjs$/], why: 'text of an error message' },
  { host: 'emscripten.org', files: [/^app\/vendor\/sqlite\//], why: 'licence and doc comments' },
  { host: 'sqlite.org', files: [/^app\/vendor\/sqlite\//], why: 'doc comments and a console hint' },
  { host: 'fossil.wanderinghorse.net', files: [/^app\/vendor\/sqlite\//], why: 'doc comments' },
  { host: 'developer.mozilla.org', files: [/^app\/vendor\/transformers\//], why: 'text of an error message' },
  { host: 'web.dev', files: [/^app\/vendor\/transformers\//], why: 'text of a console warning' },
  { host: 'gist.github.com', files: [/^app\/vendor\/transformers\//], why: 'text of a warning' },
  { host: 'github.com', files: [/^app\/lib\/hljs\//, /^app\/vendor\/(?:exifr\.js|pdfjs\/|sqlite\/|transformers\/)/, /^app\/vendor\/manifest\.json$/],
    why: 'licence/issue links in comments and messages; vendor/manifest.json records where eng.traineddata came from at build time' },
  // pages the user may navigate to from the landing page (a link, never a request on load)
  { host: 'www.python.org', files: [/^index\.html$/], why: 'link to the Python 3.10 installer in the Mac setup steps' },
  // library defaults that WOULD fetch, disabled by configuration (§13.2); the network audit proves they are not used
  { host: 'cdn.jsdelivr.net', files: [/^app\/vendor\/tesseract\//, /^app\/vendor\/transformers\//],
    why: 'tesseract.js workerPath/corePath/langPath and onnxruntime wasmPaths defaults; engine/web/ml sets all of them to vendor/ paths' },
  { host: 'huggingface.co', files: [/^app\/vendor\/transformers\//, /^app\/shared\/models-(?:web|mac)\.json$/],
    why: 'transformers.js remoteHost default (engine/web/ml/tf.js sets remoteHost to this site and allowLocalModels=false); models-web.json "base" is read by the build only, models-mac.json by the Mac downloader' },
];

function walk(dir, base = '') {
  return fs.readdirSync(path.join(dir, base), { withFileTypes: true }).flatMap((e) => {
    const rel = base ? `${base}/${e.name}` : e.name;
    return e.isDirectory() ? walk(dir, rel) : e.isFile() ? [rel] : [];
  });
}

/** @returns {{ok:boolean, hits:{file:string, host:string, url:string, context:string}[], allowed:number, files:number}} */
export function scanDir(dir, { extraHosts = [] } = {}) {
  const hits = [];
  let allowed = 0;
  let files = 0;
  for (const rel of walk(dir).sort()) {
    if (!TEXT.test(rel)) continue;
    files++;
    const text = fs.readFileSync(path.join(dir, rel), 'utf8');
    for (const m of text.matchAll(URL_RE)) {
      const url = m[0];
      const host = m[1].toLowerCase();
      if (host === OWN_SITE || extraHosts.includes(host) || OWN_REPO.test(url)
        || ALLOW.some((a) => a.host === host && a.files.some((re) => re.test(rel)))) { allowed++; continue; }
      const context = text.slice(Math.max(0, m.index - 60), m.index + url.length + 20).replace(/\s+/g, ' ');
      hits.push({ file: rel, host, url, context });
    }
  }
  return { ok: hits.length === 0, hits, allowed, files };
}

function main(argv) {
  const args = argv.slice();
  const json = args.includes('--json');
  const ai = args.indexOf('--allow');
  const extraHosts = ai >= 0 ? String(args[ai + 1] || '').split(',').filter(Boolean) : [];
  const dir = args.find((a, i) => !a.startsWith('--') && (ai < 0 || i !== ai + 1));
  if (!dir || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    console.error('usage: node tools/scan_external_urls.mjs <dir> [--json] [--allow host,host]');
    return 2;
  }
  const r = scanDir(dir, { extraHosts });
  if (json) console.log(JSON.stringify(r, null, 1));
  else if (r.ok) console.log(`external-url scan: clean (${r.files} text files, ${r.allowed} explained references)`);
  else {
    const byHost = new Map();
    for (const h of r.hits) (byHost.get(h.host) || byHost.set(h.host, []).get(h.host)).push(h);
    for (const [host, list] of byHost) {
      console.error(`external host "${host}" (not allowed here):`);
      for (const h of list.slice(0, 8)) console.error(`  ${h.file}: …${h.context}…`);
      if (list.length > 8) console.error(`  … and ${list.length - 8} more`);
    }
  }
  return r.ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
