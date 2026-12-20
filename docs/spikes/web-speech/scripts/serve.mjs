#!/usr/bin/env node
// Plain static file server that mimics GitHub Pages for the purposes of this spike:
//   * the site is mounted under the sub-path /file-organize/ (anything else is 404)
//   * NO special response headers: no COOP, no COEP, no CORP, no CSP
//   * Range requests are honoured (Pages/Fastly does that too)
// Usage: node scripts/serve.mjs [port] [--log file]      (import { startServer } to embed it in a test)
import http from 'node:http';
import { createReadStream, statSync, appendFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'site');
export const BASE = '/file-organize/';
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.wasm': 'application/wasm',
  '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.flac': 'audio/flac', '.ogg': 'audio/ogg', '.opus': 'audio/ogg',
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

export function startServer({ port = 0, logFile = null, onRequest = null } = {}) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const log = (status, bytes) => {
      onRequest?.({ method: req.method, path: url.pathname, status, bytes, range: req.headers.range || null });
      if (logFile) appendFileSync(logFile, `${req.method} ${url.pathname} ${status} ${bytes}\n`);
    };
    if (!url.pathname.startsWith(BASE)) { res.writeHead(404); res.end('not found (outside sub-path)'); return log(404, 0); }
    let rel = decodeURIComponent(url.pathname.slice(BASE.length));
    if (rel === '' || rel.endsWith('/')) rel += 'index.html';
    const file = path.join(ROOT, rel);
    if (!file.startsWith(ROOT)) { res.writeHead(403); res.end(); return log(403, 0); }
    let st; try { st = statSync(file); } catch { res.writeHead(404); res.end('not found'); return log(404, 0); }
    if (st.isDirectory()) { res.writeHead(404); res.end(); return log(404, 0); }
    const headers = { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'accept-ranges': 'bytes' };
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (m && (m[1] || m[2])) {
      const start = m[1] ? +m[1] : st.size - +m[2];
      const end = m[1] && m[2] ? Math.min(+m[2], st.size - 1) : st.size - 1;
      res.writeHead(206, { ...headers, 'content-range': `bytes ${start}-${end}/${st.size}`, 'content-length': end - start + 1 });
      if (req.method === 'HEAD') res.end(); else createReadStream(file, { start, end }).pipe(res);
      return log(206, end - start + 1);
    }
    res.writeHead(200, { ...headers, 'content-length': st.size });
    if (req.method === 'HEAD') res.end(); else createReadStream(file).pipe(res);
    log(200, st.size);
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => {
    const origin = `http://localhost:${server.address().port}`;
    resolve({ server, origin, url: origin + BASE, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) });
  }));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = +(process.argv[2] || 8787);
  const li = process.argv.indexOf('--log');
  const s = await startServer({ port, logFile: li > 0 ? process.argv[li + 1] : null });
  console.log('serving', ROOT, 'at', s.url);
}
