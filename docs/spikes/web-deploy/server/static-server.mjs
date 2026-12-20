// Plain static file server that mimics GitHub Pages as closely as is useful for testing.
//
//   * mounts ONE directory under a URL prefix (e.g. /file-organize/) - anything outside is 404
//   * sends exactly the headers GitHub Pages sends (measured with curl against a real
//     *.github.io site on 2026-12-19): Content-Type, Content-Length, ETag, Last-Modified,
//     Accept-Ranges, `Cache-Control: max-age=600`, `Access-Control-Allow-Origin: *`
//   * sends NO COOP / COEP / CORP / CSP headers (Pages cannot)
//   * /prefix  ->  301 /prefix/   and   dir/ -> dir/index.html   and 404 -> /404.html (like Pages)
//   * supports Range requests (Pages does: verified `206` with curl)
//
// Usage as a module:   const s = await startStaticServer({ root, prefix: '/file-organize/' })
//                      s.origin, s.url, s.log (array of {method,url,status}), s.setRoot(dir),
//                      s.pause() / s.resume() (simulate the network going away), s.close()
// Usage from the CLI:  node server/static-server.mjs <root> [prefix] [port]
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json',
  '.wasm': 'application/wasm', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8', '.bin': 'application/octet-stream', '.onnx': 'application/octet-stream',
  '.woff2': 'font/woff2',
};

export function serveFile(req, res, file, { pagesHeaders = true, extraHeaders = {} } = {}) {
  let st;
  try { st = fs.statSync(file); } catch { return false; }
  if (st.isDirectory()) return false;
  const headers = {
    'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
    'Last-Modified': st.mtime.toUTCString(),
    'ETag': `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`,
    'Accept-Ranges': 'bytes',
    ...(pagesHeaders ? { 'Cache-Control': 'max-age=600', 'Access-Control-Allow-Origin': '*' } : {}),
    ...extraHeaders,
  };
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (range && (range[1] || range[2])) {
    const start = range[1] ? Number(range[1]) : Math.max(0, st.size - Number(range[2]));
    const end = range[1] && range[2] ? Math.min(Number(range[2]), st.size - 1) : st.size - 1;
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
    res.bodyBytes = req.method === 'HEAD' ? 0 : end - start + 1;
    if (req.method === 'HEAD') return res.end(), true;
    fs.createReadStream(file, { start, end }).pipe(res);
    return true;
  }
  res.writeHead(200, { ...headers, 'Content-Length': st.size });
  res.bodyBytes = req.method === 'HEAD' ? 0 : st.size;
  if (req.method === 'HEAD') return res.end(), true;
  fs.createReadStream(file).pipe(res);
  return true;
}

export async function startStaticServer({ root, prefix = '/', port = 0, host = '127.0.0.1' } = {}) {
  if (!prefix.startsWith('/') || !prefix.endsWith('/')) throw new Error('prefix must start and end with /');
  let currentRoot = path.resolve(root);
  const log = [];
  let bytesSent = 0;
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const done = (status) => log.push({ method: req.method, url: u.pathname + u.search, status, range: req.headers.range });
    res.on('finish', () => { bytesSent += res.bodyBytes || 0; });
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return done(405); }
    let p = decodeURIComponent(u.pathname);
    if (p + '/' === prefix) { res.writeHead(301, { Location: prefix }); res.end(); return done(301); }
    if (!p.startsWith(prefix)) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('outside mount'); return done(404); }
    let rel = p.slice(prefix.length);
    const abs = path.join(currentRoot, rel);
    if (!abs.startsWith(currentRoot)) { res.writeHead(403); res.end(); return done(403); }
    let file = abs;
    try {
      if (fs.statSync(abs).isDirectory()) {
        if (!p.endsWith('/')) { res.writeHead(301, { Location: p + '/' }); res.end(); return done(301); }
        file = path.join(abs, 'index.html');
      }
    } catch { /* fallthrough to 404 */ }
    if (serveFile(req, res, file)) return done(req.headers.range ? 206 : 200);
    const nf = path.join(currentRoot, '404.html');
    res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(fs.existsSync(nf) ? fs.readFileSync(nf) : 'Not found');
    done(404);
  });
  await new Promise((r) => server.listen(port, host, r));
  const origin = `http://${host}:${server.address().port}`;
  return {
    server, origin, prefix, url: origin + prefix, log,
    get bytesSent() { return bytesSent; },
    setRoot(dir) { currentRoot = path.resolve(dir); },
    // pause(): stop listening (connection refused, like a dead network); resume(): same port again
    pause: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }),
    resume: () => new Promise((r) => server.listen(Number(new URL(origin).port), host, r)),
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [root = 'site', prefix = '/file-organize/', port = '8080'] = process.argv.slice(2);
  const s = await startStaticServer({ root, prefix, port: Number(port) });
  console.log(`serving ${path.resolve(root)} at ${s.url}`);
}
