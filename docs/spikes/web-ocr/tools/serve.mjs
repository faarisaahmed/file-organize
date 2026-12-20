// Plain static file server that mimics GitHub Pages for the spike:
//  - site/ is mounted under the sub-path /file-organize/   (anything else -> 404)
//  - NO special response headers (no COOP/COEP/CSP) - only Content-Type/Length and Range support
//    (GitHub Pages does honour Range requests; <video> needs them for served files).
// Usage: node tools/serve.mjs [port]      or  import { startServer } from './serve.mjs'
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'site');
const PREFIX = '/file-organize/';
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.wasm': 'application/wasm', '.png': 'image/png', '.jpg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.avif': 'image/avif', '.svg': 'image/svg+xml', '.mp4': 'video/mp4', '.webm': 'video/webm',
  '.txt': 'text/plain; charset=utf-8', '.gz': 'application/gzip', '.onnx': 'application/octet-stream' };

export function startServer(port = 0, log = []) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    log.push(url.pathname);
    if (!url.pathname.startsWith(PREFIX)) { res.writeHead(404).end('not found (outside /file-organize/)'); return; }
    let rel = decodeURIComponent(url.pathname.slice(PREFIX.length)) || 'index.html';
    if (rel.endsWith('/')) rel += 'index.html';
    const file = path.join(ROOT, rel);
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404).end('404'); return; }
    const size = fs.statSync(file).size;
    const headers = { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Accept-Ranges': 'bytes' };
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (m) {
      const start = m[1] ? +m[1] : size - +m[2]; const end = m[1] && m[2] ? Math.min(+m[2], size - 1) : size - 1;
      res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
      fs.createReadStream(file, { start, end }).pipe(res);
    } else {
      res.writeHead(200, { ...headers, 'Content-Length': size });
      fs.createReadStream(file).pipe(res);
    }
  });
  return new Promise(r => server.listen(port, '127.0.0.1', () => r({ server, port: server.address().port, log,
    base: `http://127.0.0.1:${server.address().port}${PREFIX}` })));
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const s = await startServer(+process.argv[2] || 8765); console.log('serving', s.base);
}
