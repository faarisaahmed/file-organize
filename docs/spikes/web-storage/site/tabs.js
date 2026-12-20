// Multi-tab page: opens the shared database through the leader-election worker and exposes a few helpers
// for the Playwright runner (runs/run-tabs.mjs).  ?solo=1 skips the election to show the raw failure.
import { openDb } from './db-client.js';
const q = new URLSearchParams(location.search);
window.events = []; window.role = null;
try {
  const t0 = performance.now();
  const db = await openDb({ solo: q.get('solo') === '1', dir: '/sift-tabs' }, ev => { window.events.push({ ...ev, t: Math.round(performance.now()) }); if (ev.event === 'role') window.role = ev.role; });
  window.role = window.role || db.info.role;
  window.call = (op, args) => db.call(op, args);
  window.timeCall = async (op, args, n = 20) => { const ts = []; for (let i = 0; i < n; i++) { const t = performance.now(); await db.call(op, args); ts.push(performance.now() - t); } ts.sort((a, b) => a - b); return +ts[n >> 1].toFixed(2); };
  window.__ready = { ok: true, info: db.info, openMs: Math.round(performance.now() - t0) };
} catch (e) { window.__ready = { ok: false, error: String(e && e.message || e) }; }
document.getElementById('out').textContent = JSON.stringify(window.__ready);
