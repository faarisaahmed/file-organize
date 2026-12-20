// Plain static file server that mimics GitHub Pages for the spike:
//   * serves ./site under the sub-path /file-organize/   (everything else is 404)
//   * sends NO special headers: no COOP/COEP, no CSP, no CORS. Only Content-Type/Length.
//   * `--coi` (comparison only) adds COOP/COEP so we can show what GitHub Pages can NOT do.
// Usage: node tools/server.mjs [port=8787] [--coi] [--root=site]
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const port = Number(args.find(a => /^\d+$/.test(a)) || 8787);
const coi = args.includes('--coi');
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', (args.find(a => a.startsWith('--root=')) || '--root=site').slice(7));
const MOUNT = '/file-organize/';
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.wasm': 'application/wasm', '.sql': 'text/plain; charset=utf-8',
  '.zip': 'application/zip', '.whl': 'application/octet-stream', '.png': 'image/png', '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json', '.py': 'text/plain; charset=utf-8' };

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/file-organize') { res.writeHead(301, { Location: MOUNT }); return res.end(); }
  if (!url.pathname.startsWith(MOUNT)) { res.writeHead(404); return res.end('not found (outside /file-organize/)'); }
  let rel = decodeURIComponent(url.pathname.slice(MOUNT.length)) || 'index.html';
  if (rel.endsWith('/')) rel += 'index.html';
  const file = path.join(root, rel);
  if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end('404'); }
  const headers = { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Content-Length': fs.statSync(file).size };
  if (coi) { headers['Cross-Origin-Opener-Policy'] = 'same-origin'; headers['Cross-Origin-Embedder-Policy'] = 'require-corp'; }
  res.writeHead(200, headers);
  fs.createReadStream(file).pipe(res);
}).listen(port, '127.0.0.1', () => console.log(`serving ${root} at http://127.0.0.1:${port}${MOUNT}${coi ? ' (WITH COOP/COEP)' : ' (no special headers)'}`));
