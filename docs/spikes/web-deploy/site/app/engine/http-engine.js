// HttpEngine: the UI inside the Mac app's native window, talking to the local Python server.
//
// Auth: the native shell opens  http://127.0.0.1:<port>/#token=<per-launch random>
//   1. the token is read from the URL fragment (never sent to a server, never in Referer or logs)
//      and immediately removed from the address bar / history;
//   2. it is exchanged once:  POST api/session  Authorization: Bearer <token>
//      -> Set-Cookie: sift_session=...; HttpOnly; SameSite=Strict; Path=/
//   3. from then on every same-origin request carries the cookie automatically. That matters
//      because <img src>, <video src> (Range requests) and EventSource cannot send an
//      Authorization header. No token ever appears in a URL that is fetched.
// A reload has no fragment any more; the cookie is still there, so step 2 is skipped.
import { NO_CAPABILITIES } from './contract.js';

export class HttpEngine {
  kind = 'http';
  #api; #listeners = new Map(); #es;

  /** @param {URL} api  e.g. http://127.0.0.1:53211/api/ */
  static async connect(api) {
    const e = new HttpEngine();
    e.#api = api;
    const token = new URLSearchParams(location.hash.slice(1)).get('token');
    if (token) {
      history.replaceState(null, '', location.pathname + location.search);
      await e.#fetch('session', { method: 'POST', headers: { Authorization: 'Bearer ' + token } });
    }
    // Capabilities come from the server: it knows what the machine can do (Vision OCR, Whisper...).
    e.capabilities = Object.freeze({ ...NO_CAPABILITIES, ...(await e.#fetch('capabilities')) });
    // One Server-Sent-Events stream multiplexes every job's progress; EventSource reconnects by
    // itself and resends Last-Event-ID so the server can replay what was missed.
    e.#es = new EventSource(new URL('events', api));
    for (const type of ['job', 'library']) {
      e.#es.addEventListener(type, (ev) => { for (const fn of e.#listeners.get(type) || []) fn(JSON.parse(ev.data)); });
    }
    await new Promise((resolve, reject) => { e.#es.onopen = resolve; e.#es.onerror = () => reject(new Error('event stream refused')); });
    e.#es.onerror = null;
    return e;
  }

  async #fetch(path, init = {}) {
    const res = await fetch(new URL(path, this.#api), { credentials: 'same-origin', ...init,
      headers: { ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...init.headers } });
    if (res.status === 401) throw Object.assign(new Error('Session expired - reopen Sift'), { code: 'EAUTH' });
    if (!res.ok) throw Object.assign(new Error(`${path}: HTTP ${res.status}`), { code: 'EHTTP' });
    return res.status === 204 ? undefined : res.json();
  }
  #post(path, body) { return this.#fetch(path, { method: 'POST', body: JSON.stringify(body ?? {}) }); }

  on(type, fn) {
    if (!this.#listeners.has(type)) this.#listeners.set(type, new Set());
    this.#listeners.get(type).add(fn);
    return () => this.#listeners.get(type).delete(fn);
  }
  addFiles() { throw Object.assign(new Error('not supported by this engine'), { code: 'ENOCAP' }); }
  addFolder(path) { return this.#post('sources', { path }); }             // no path => server opens the native dialog
  startJob(kind, params) { return this.#post('jobs', { kind, params }); }
  cancelJob(jobId) { return this.#post(`jobs/${encodeURIComponent(jobId)}/cancel`); }
  search(q, { limit = 50 } = {}) { return this.#fetch(`search?q=${encodeURIComponent(q)}&limit=${limit}`); }
  // Binary data is addressed by URL, never copied through JS: the element fetches it itself.
  async thumbnail(id, { size = 96 } = {}) {
    return { url: new URL(`files/${encodeURIComponent(id)}/thumb?size=${size}`, this.#api).href, release() {} };
  }
  reveal(id) { return this.#post(`files/${encodeURIComponent(id)}/reveal`); }
  selfTest() { return this.#fetch('selftest'); }   // (opts ignored: the HTTP engine's outbound policy is the server's business)
  async close() { this.#es?.close(); }
}
