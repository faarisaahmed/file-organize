// Static server that mimics GitHub Pages (docs/SPEC.md §13.4; lifted from the web-deploy spike). Owner: P00.
//
//   node tools/dev-server.mjs [--root dist|site] [--prefix /file-organize/] [--port 8080] [--host 127.0.0.1]
//
// Default root: dist/ when it exists, else site/. Mounts ONE directory under the prefix; sends exactly the headers
// Pages sends (Content-Type, Content-Length, ETag, Last-Modified, Accept-Ranges, Cache-Control max-age=600,
// Access-Control-Allow-Origin *) and NO COOP/COEP/CORP/CSP headers; /prefix -> 301 /prefix/; dir/ -> index.html;
// 404 -> /404.html; Range requests (206).
// Module use: const s = await startStaticServer({root, prefix}); s.origin, s.url, s.log, s.setRoot(dir),
// s.pause(), s.resume(), s.close().
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json',
  '.wasm': 'application/wasm', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8', '.bin': 'application/octet-stream', '.onnx': 'application/octet-stream',
  '.woff2': 'font/woff2', '.gz': 'application/gzip', '.md': 'text/markdown; charset=utf-8', '.sh': 'text/x-sh',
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
    if (start > end || start >= st.size) {
      res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
      res.end();
      return true;
    }
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
    res.bodyBytes = req.method === 'HEAD' ? 0 : end - start + 1;
    if (req.method === 'HEAD') { res.end(); return true; }
    fs.createReadStream(file, { start, end }).pipe(res);
    return true;
  }
  res.writeHead(200, { ...headers, 'Content-Length': st.size });
  res.bodyBytes = req.method === 'HEAD' ? 0 : st.size;
  if (req.method === 'HEAD') { res.end(); return true; }
  fs.createReadStream(file).pipe(res);
  return true;
}

export async function startStaticServer({ root, prefix = '/file-organize/', port = 0, host = '127.0.0.1', quiet = true } = {}) {
  if (!prefix.startsWith('/') || !prefix.endsWith('/')) throw new Error('prefix must start and end with /');
  let currentRoot = path.resolve(root || defaultRoot());
  const log = [];
  let bytesSent = 0;
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const done = (status) => {
      log.push({ method: req.method, url: u.pathname + u.search, status, range: req.headers.range,
        at: Date.now(), referer: req.headers.referer, dest: req.headers['sec-fetch-dest'], download: req.headers['x-sift-model-download'] });
      if (!quiet) console.log(`${status} ${req.method} ${u.pathname}${u.search}`);
    };
    res.on('finish', () => { bytesSent += res.bodyBytes || 0; });
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return done(405); }
    let p;
    try { p = decodeURIComponent(u.pathname); } catch { res.writeHead(400); res.end(); return done(400); }
    if (p + '/' === prefix) { res.writeHead(301, { Location: prefix }); res.end(); return done(301); }
    if (!p.startsWith(prefix)) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('outside mount'); return done(404); }
    const relp = p.slice(prefix.length);
    const abs = path.join(currentRoot, relp);
    if (abs !== currentRoot && !abs.startsWith(currentRoot + path.sep)) { res.writeHead(403); res.end(); return done(403); }
    if (relp.split('/').some((s) => s.startsWith('.') && s !== '.well-known')) {     // Pages does not publish dotfiles
      res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found'); return done(404);
    }
    let file = abs;
    try {
      if (fs.statSync(abs).isDirectory()) {
        if (!p.endsWith('/')) { res.writeHead(301, { Location: p + '/' }); res.end(); return done(301); }
        file = path.join(abs, 'index.html');
      }
    } catch { /* 404 below */ }
    if (serveFile(req, res, file)) return done(res.statusCode);
    const nf = path.join(currentRoot, '404.html');
    res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(fs.existsSync(nf) ? fs.readFileSync(nf) : 'Not found');
    done(404);
  });
  await new Promise((r) => server.listen(port, host, r));
  const origin = `http://${host}:${server.address().port}`;
  return {
    server, origin, prefix, url: origin + prefix, log,
    get root() { return currentRoot; },
    get bytesSent() { return bytesSent; },
    setRoot(dir) { currentRoot = path.resolve(dir); },
    pause: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }),
    resume: () => new Promise((r) => server.listen(Number(new URL(origin).port), host, r)),
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }),
  };
}

export function defaultRoot() {
  const dist = path.join(ROOT, 'dist');
  return fs.existsSync(path.join(dist, 'app/index.html')) ? dist : path.join(ROOT, 'site');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const a = process.argv.slice(2);
  const opt = (n, d) => { const i = a.indexOf(n); return i >= 0 ? a[i + 1] : d; };
  const s = await startStaticServer({
    root: opt('--root', null) ? path.resolve(opt('--root')) : defaultRoot(),
    prefix: opt('--prefix', '/file-organize/'), port: Number(opt('--port', '8080')), host: opt('--host', '127.0.0.1'),
    quiet: a.includes('--quiet'),
  });
  console.log(`serving ${s.root} at ${s.url}  (app: ${s.url}app/)`);
}
