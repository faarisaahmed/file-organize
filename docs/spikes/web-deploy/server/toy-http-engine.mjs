// Stand-in for the Mac app's local Python engine, in ~150 lines of Node, to prove the seam.
// It serves the SAME site/app directory at the ROOT of a loopback origin and adds /api/*.
//
// What the real Python server must copy from here:
//   * bind 127.0.0.1 on a random port; mint a random per-launch token; open the window at
//     http://127.0.0.1:<port>/#token=<token>
//   * GET  /engine.json            -> {"engine":"http","api":"./api/"}   (overrides the static file)
//   * POST /api/session            Authorization: Bearer <token>  -> Set-Cookie (HttpOnly; SameSite=Strict)
//   * every /api/* request: Host header must be exactly 127.0.0.1:<port> (DNS-rebinding defence),
//     the session cookie must match, and non-GET requests must carry a same-origin Origin header
//   * GET  /api/events             Server-Sent Events, one stream for all jobs, with ids for replay
//   * it CAN send real response headers, so it sends the full CSP incl. frame-ancestors 'none'
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { serveFile } from './static-server.mjs';

const CSP = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self' blob: data:; " +
  "media-src 'self' blob:; font-src 'self'; connect-src 'self'; worker-src 'self' blob:; manifest-src 'self'; " +
  "frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const SAMPLE = [
  ['invoice-2026-03.pdf', undefined, 'invoice total due march acme'],
  ['train.py', 'Python', 'import torch def train model epochs'],
  ['server.rs', 'Rust', 'fn main tokio listener bind'],
  ['whiteboard.jpg', undefined, 'roadmap q3 launch (text found in photo)'],
  ['standup.m4a', undefined, 'we should ship the search feature (speech)'],
  ['notes.txt', undefined, 'remember to renew passport'],
];

export async function startToyHttpEngine({ appDir, port = 0 } = {}) {
  const token = crypto.randomBytes(24).toString('base64url');
  const sessions = new Set(), files = new Map(), jobs = new Map(), streams = new Set();
  const calls = [];                       // audit trail for the tests
  let eventId = 0, origin = '';

  const broadcast = (type, data) => { const msg = `id: ${++eventId}\nevent: ${type}\ndata: ${JSON.stringify(data)}\n\n`; for (const s of streams) s.write(msg); };
  const json = (res, status, body) => { res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); };
  const readBody = (req) => new Promise((r) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { try { r(b ? JSON.parse(b) : {}); } catch { r({}); } }); });
  const cookie = (req) => /(?:^|;\s*)sift_session=([^;]+)/.exec(req.headers.cookie || '')?.[1];

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, origin);
    const p = u.pathname;
    // ---- static app at the root, engine.json overridden
    if (!p.startsWith('/api/')) {
      if (p === '/engine.json') return json(res, 200, { engine: 'http', api: './api/' });
      const file = path.join(appDir, p.endsWith('/') ? p + 'index.html' : p);
      if (file.startsWith(appDir) && serveFile(req, res, file, { pagesHeaders: false, extraHeaders: { 'Cache-Control': 'no-store', 'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff' } })) return;
      res.writeHead(404); return res.end('not found');
    }
    // ---- API guards
    calls.push(`${req.method} ${p}`);
    if (req.headers.host !== new URL(origin).host) return json(res, 403, { error: 'bad host' });
    if (req.method !== 'GET' && req.headers.origin !== origin) return json(res, 403, { error: 'bad origin' });
    if (p === '/api/session' && req.method === 'POST') {
      const given = Buffer.from((req.headers.authorization || '').replace(/^Bearer /, ''));
      if (given.length !== token.length || !crypto.timingSafeEqual(given, Buffer.from(token))) return json(res, 401, { error: 'bad token' });
      const sid = crypto.randomBytes(24).toString('base64url');
      sessions.add(sid);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': `sift_session=${sid}; HttpOnly; SameSite=Strict; Path=/` });
      return res.end('{"ok":true}');
    }
    if (!sessions.has(cookie(req))) return json(res, 401, { error: 'no session' });

    // ---- API
    let m;
    if (p === '/api/capabilities') return json(res, 200, {
      nativeFolderDialog: true, persistentFolderAccess: true, watchFolders: true, renameFiles: true, moveFiles: true,
      systemTrash: true, revealInFileManager: true, openWithDefaultApp: true, ocrImages: true, ocrVideoFrames: true,
      transcribeAudio: true, threads: true, offline: true, jobsSurviveReload: true });
    if (p === '/api/selftest') return json(res, 200, { wasm: null, threads: true, files: files.size });
    if (p === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write(': connected\n\n');
      streams.add(res); req.on('close', () => streams.delete(res));
      return;
    }
    if (p === '/api/sources' && req.method === 'POST') {                 // real engine: NSOpenPanel, then walk the folder
      for (const [name, lang, text] of SAMPLE) { const id = 'h' + (files.size + 1); files.set(id, { id, name, lang, text, indexed: false }); }
      broadcast('library', { count: files.size });
      return json(res, 200, { added: SAMPLE.length });
    }
    if (p === '/api/jobs' && req.method === 'POST') {
      const { kind, params } = await readBody(req);
      const id = 'j' + (jobs.size + 1), job = { cancelled: false };
      jobs.set(id, job);
      (async () => {
        const todo = [...files.values()]; let done = 0;
        for (const f of todo) {
          await new Promise((r) => setTimeout(r, params?.delayMs ?? 0));
          if (job.cancelled) return broadcast('job', { id, kind, state: 'cancelled', done, total: todo.length });
          f.indexed = true;
          broadcast('job', { id, kind, state: 'running', done: ++done, total: todo.length, label: f.name });
        }
        broadcast('job', { id, kind, state: 'done', done, total: todo.length });
      })();
      return json(res, 200, { jobId: id });
    }
    if ((m = /^\/api\/jobs\/([^/]+)\/cancel$/.exec(p)) && req.method === 'POST') { if (jobs.has(m[1])) jobs.get(m[1]).cancelled = true; return json(res, 200, {}); }
    if (p === '/api/search') {
      const terms = (u.searchParams.get('q') || '').toLowerCase().split(/\s+/).filter(Boolean);
      const hits = [...files.values()].filter((f) => f.indexed && terms.every((t) => (f.name + ' ' + f.text).toLowerCase().includes(t)))
        .map(({ id, name, lang, text }) => ({ id, name, lang, snippet: text }));
      return json(res, 200, { total: hits.length, hits });
    }
    if ((m = /^\/api\/files\/([^/]+)\/thumb$/.exec(p))) {              // real engine: QuickLook thumbnail bytes
      const f = files.get(m[1]); if (!f) return json(res, 404, {});
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96"><rect width="96" height="96" fill="#16a34a"/><text x="48" y="56" font-size="20" fill="#fff" text-anchor="middle">${f.name.split('.').pop()}</text></svg>`;
      res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'private, max-age=3600' });
      return res.end(svg);
    }
    if ((m = /^\/api\/files\/([^/]+)\/reveal$/.exec(p)) && req.method === 'POST') return json(res, 200, {});   // real engine: `open -R`
    json(res, 404, { error: 'no such endpoint' });
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  origin = `http://127.0.0.1:${server.address().port}`;
  return { origin, token, launchUrl: `${origin}/#token=${token}`, calls,
    close: () => new Promise((r) => { for (const s of streams) s.end(); server.closeAllConnections?.(); server.close(r); }) };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const s = await startToyHttpEngine({ appDir: path.resolve(process.argv[2] || 'site/app'), port: Number(process.argv[3] || 0) });
  console.log('open', s.launchUrl);
}
