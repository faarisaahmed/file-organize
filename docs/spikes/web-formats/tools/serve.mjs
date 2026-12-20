// serve.mjs - a deliberately dumb static file server that mimics GitHub Pages for this project:
//   * the site lives under the sub-path /file-organize/  (so absolute "/vendor/..." URLs would 404, like on Pages)
//   * NO special response headers: no COOP/COEP, no CSP, no CORS - only Content-Type and Content-Length
//   * dev-only extra mounts: /file-organize/samples/ and /file-organize/samples_code/ (test inputs, never deployed)
//   node tools/serve.mjs [port]      ->  http://127.0.0.1:8787/file-organize/
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = '/file-organize/';
const MOUNTS = [[BASE + 'samples/', path.join(ROOT, 'samples')], [BASE + 'samples_code/', path.join(ROOT, 'samples_code')], [BASE, path.join(ROOT, 'site')]];
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.pdf': 'application/pdf' };

export function startServer(port = 8787) {
  const server = http.createServer((req, res) => {
    const url = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    for (const [prefix, dir] of MOUNTS) {
      if (!url.startsWith(prefix)) continue;
      let file = path.join(dir, url.slice(prefix.length));
      if (!file.startsWith(dir)) break;
      if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
      if (!fs.existsSync(file)) continue;
      const body = fs.readFileSync(file);
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Content-Length': body.length });
      return res.end(body);
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('404');
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}
if (process.argv[1] === fileURLToPath(import.meta.url)) { const port = Number(process.argv[2] || 8787); await startServer(port); console.log(`http://127.0.0.1:${port}${BASE}`); }
