// View 'banners' (docs/SPEC.md §3.1, §3.9): one banner at a time at the top, highest severity first, each with one
// plain-language explanation and one primary action. Owner: W3-SHEETS (was P12).
// Sources: roots (macOS blocked access / reconnect / most files gone), storage (> 80% full), the Mac disk pause,
// the browser export reminder, and engine notices (warn/error → banner, info → a one-time toast; the
// 'organize_interrupted' notice is the recovery dialog of views/organize.js). Also the "new version" toast (§10.6),
// deferred while a batch is applying.
import { RPC_METHODS } from '../../engine/contract.js';
import { questionOf, questionBanner } from './skips.js';
import { put, bind, fx, pushToast, errorText, quiet, isWebKitBrowser, downloadBlob, isoDay } from './toasts.js';
import { accessAction, isWindowsApp } from '../words.js';

export const KEYS = [];

const RANK = { error: 3, warn: 2, info: 1 };
const NO_NOTICE_METHODS = ['wipeAll', 'removeRoot', 'applyPlan', 'emptySiftTrash', 'deleteTag', 'deleteSaved'];
const DAY = 86400;

function lsGet(key) { try { return globalThis.localStorage ? localStorage.getItem(key) : null; } catch { return null; } }
function lsSet(key, v) { try { if (globalThis.localStorage) localStorage.setItem(key, v); } catch { /* blocked */ } }
/** Small per-browser preferences of the sheets (export snooze, closed offers). */
export function uiPrefs() { try { return JSON.parse(lsGet('sift.ui') || '{}') || {}; } catch { return {}; } }
export function setUiPrefs(patch) { lsSet('sift.ui', JSON.stringify({ ...uiPrefs(), ...patch })); }

/**
 * Compute every banner that applies now, sorted by severity. Pure apart from `now` and `prefs`.
 * @returns {{id, level, text:(string|{b:string})[], actions:{label, primary?, run}[], dismiss?:Function}[]}
 */
export function computeBanners(s, ctx, { now = Date.now() / 1000, prefs = uiPrefs(), lastExportAt = Number(lsGet('sift.lastExportAt')) || 0, webkit = isWebKitBrowser() } = {}) {
  const { engine, store } = ctx;
  const isMac = (engine.info && engine.info.engine) === 'mac';
  const F = fx(ctx.fmt);
  const out = [];
  const call = (method, ...args) => async () => {
    try { await engine[method](...args); } catch (e) { if (!quiet(e)) pushToast(store, errorText(e)); }
  };

  for (const r of s.roots || []) {
    if (questionOf(r)) out.push(questionBanner(r, { store, call }));
    else if (r.state === 'needs_attention') {
      const why = r.attention && r.attention.reason === 'volume_changed'
        ? ['The drive with ', { b: r.name }, ' looks different. Was it replaced, or is a drive missing?']
        : ['Most of ', { b: r.name }, ' seems to be gone. Was it moved, or is a drive missing?'];
      out.push({ id: `attention:${r.id}`, level: 'warn', order: 9, text: [...why, ' Nothing is marked missing until you answer.'],
        actions: [{ label: 'Check again', primary: true, run: call('rescan', r.id) }, { label: 'They were deleted', run: call('rescan', r.id, { acceptMissing: true }) }] });
    } else if (r.state === 'needs_permission') {
      out.push(isWindowsApp(engine.info)
        ? { id: `access:${r.id}`, level: 'warn', order: 8, text: ['Sift can’t read ', { b: r.name }, '. Windows says that this folder belongs to someone else. Files already found stay searchable.'],
          actions: [{ label: accessAction(engine.info), primary: true, run: call('reconnectRoot', r.id) }] }
        : isMac
        ? { id: `tcc:${r.id}`, level: 'warn', order: 8, text: ['Sift can’t read ', { b: r.name }, ' because access was turned off. Open System Settings → Privacy & Security → Files and Folders → Sift, and turn on ', { b: r.name }, '. Files already found stay searchable.'],
          actions: [{ label: accessAction(engine.info), primary: true, run: call('reconnectRoot', r.id) }] }
        : { id: `reconnect:${r.id}`, level: 'warn', order: 8, text: ['Reconnect ', { b: r.name }, ' to see changes and open files.'],
          actions: [{ label: accessAction(engine.info), primary: true, run: call('reconnectRoot', r.id) }] });
    }
  }

  const q = s.queue;
  if (isMac && q && q.paused && q.pauseReason === 'disk') {
    out.push({ id: 'disk', level: 'warn', order: 7, text: ['Indexing paused: less than 5 GB free.'], actions: [] });
  }

  const st = s.storage;
  if (st && st.quota > 0 && st.usage / st.quota > 0.8) {
    out.push({ id: 'storage-full', level: 'warn', order: 6, dismissable: true,
      text: [`Sift’s storage in this browser is ${Math.round((st.usage / st.quota) * 100)}% full (${F.bytes(st.usage)} of ${F.bytes(st.quota)}).`],
      actions: [{ label: 'Manage storage', primary: true, run: () => store.set({ sheet: 'settings', sheetArgs: { section: 'privacy' } }) }] });
  }

  // Export reminder (browser): user data exists, auto backup off, no export for 7 days (3 on Safari).
  if (!isMac && s.settings && !s.settings['backup.autoExport']) {
    const days = webkit ? 3 : 7;
    const since = Math.max(lastExportAt, Number(s.settings['ui.firstRunAt']) || now, Number(prefs.exportSnoozedAt) || 0);
    const home = s.home;
    const hasData = home && ((home.tags && home.tags.length) || (home.saved && home.saved.length));
    if (hasData && now - since > days * DAY) {
      out.push({ id: 'export-reminder', level: 'info', order: 2, dismissable: true, onDismiss: () => setUiPrefs({ exportSnoozedAt: Math.round(now) }),
        text: ['Browsers can clear website data. Export your tags and saved searches to keep a copy.'],
        actions: [{ label: 'Export tags', primary: true, run: async () => {
          try {
            const doc = await engine.exportUserData();
            downloadBlob(doc, `Sift tags ${isoDay()}.sift.json`);
            lsSet('sift.lastExportAt', String(Math.round(Date.now() / 1000)));
          } catch (e) { if (!quiet(e)) pushToast(store, errorText(e)); }
        } }] });
    }
  }

  for (const n of s.notices || []) {
    if (!n || n.code === 'organize_interrupted' || n.level === 'info') continue;
    const acts = (n.actions && n.actions.length ? n.actions : n.action ? [n.action] : [])
      .filter((a) => a && RPC_METHODS.includes(a.method) && !NO_NOTICE_METHODS.includes(a.method) && typeof engine[a.method] === 'function');
    out.push({ id: `notice:${n.id}`, notice: n, level: n.level === 'error' ? 'error' : 'warn', order: 5, text: [n.message], dismissable: true,
      onDismiss: () => engine.dismissNotice(n.id).catch(() => {}),
      actions: acts.map((a, i) => ({ label: a.label, primary: i === 0, run: async () => {
        try {
          const r = await engine[a.method](...(a.args || []));
          if (r && r.planId) store.set({ popover: null, sheet: 'organize', sheetArgs: { plan: r, req: null } });
          return 'done';
        } catch (e) { if (!quiet(e)) pushToast(store, errorText(e)); return null; }
      } })) });
  }
  out.sort((a, b) => (RANK[b.level] - RANK[a.level]) || (b.order - a.order));
  return out;
}

export function mount(ctx) {
  bind(ctx);
  const { dom, store } = ctx;
  const h = dom.h;
  const root = dom.slot('banners');
  if (!root) return () => {};
  dom.clear(root);
  const hidden = new Set();          // banners dismissed or acted on in this session
  const toasted = new Set();         // info notices already shown as toasts
  const box = h('div', { class: 'banner-host' });
  put(root, box);

  const render = () => {
    const s = { roots: store.get('roots'), queue: store.get('queue'), storage: store.get('storage'), settings: store.get('settings'), notices: store.get('notices'), home: store.get('home') };
    // info notices → one toast each (e.g. "Sift keeps reading in the background…", "Sift had trouble reading X")
    for (const n of s.notices || []) {
      if (n && n.level === 'info' && n.code !== 'organize_interrupted' && !toasted.has(n.id)) {
        toasted.add(n.id);
        pushToast(store, n.message);
        ctx.engine.dismissNotice(n.id).catch(() => {});
      }
    }
    const list = computeBanners(s, ctx).filter((b) => !hidden.has(b.id));
    dom.clear(box);
    if (!list.length) { box.hidden = true; return; }
    box.hidden = false;
    const b = list[0];
    const dismiss = () => { hidden.add(b.id); if (b.onDismiss) b.onDismiss(); render(); };
    const text = h('p', { class: 'banner-text' }, b.text.map((t) => (typeof t === 'string' ? t : h('strong', null, t.b))));
    const actions = h('div', { class: 'banner-actions' }, b.actions.map((a) => h('button', { type: 'button', class: ['btn', 'btn-sm', a.primary && 'primary'], onclick: async (ev) => {
      ev.currentTarget.disabled = true;
      const r = await a.run();
      if (b.notice && r === 'done') hidden.add(b.id);
      if (b.id === 'export-reminder') hidden.add(b.id);
      render();
    } }, a.label)),
    list.length > 1 ? h('span', { class: 'badge banner-more', title: `${list.length - 1} more after this one` }, `+${list.length - 1}`) : null,
    b.dismissable ? h('button', { type: 'button', class: 'icon-btn sm banner-x', 'aria-label': 'Dismiss', title: 'Dismiss', onclick: dismiss }, dom.icon('x')) : null);
    put(box, h('div', { class: ['banner', `is-${b.level}`], role: b.level === 'error' ? 'alert' : 'status', 'data-banner': b.id },
      h('span', { class: 'banner-icon', 'aria-hidden': 'true' }, dom.icon(b.icon || (b.level === 'info' ? 'info' : 'warning'))), text, actions));
  };
  const offs = ['roots', 'queue', 'storage', 'settings', 'notices', 'home'].map((k) => store.on(k, render));
  render();

  // "A new version of Sift is ready. [Reload]" — deferred while a batch is applying (§3.9, §10.6).
  let updatePending = false;
  const offerUpdate = () => {
    if (!updatePending) return;
    const b = store.get('batch');
    if (b && b.state === 'applying') return;
    updatePending = false;
    pushToast(store, 'A new version of Sift is ready.', { label: 'Reload', run: reloadForUpdate }, 60000);
  };
  offs.push(store.on('update', (u) => { if (u) { updatePending = true; offerUpdate(); } }), store.on('batch', offerUpdate));
  if (store.get('update')) { updatePending = true; offerUpdate(); }

  return () => { offs.forEach((f) => f()); dom.clear(root); };
}

async function reloadForUpdate() {
  try {
    const sw = navigator.serviceWorker;
    const reg = sw && (await sw.getRegistration());
    if (reg && reg.waiting) {
      sw.addEventListener('controllerchange', () => location.reload(), { once: true });
      reg.waiting.postMessage('skipWaiting');
      setTimeout(() => location.reload(), 4000);
      return;
    }
  } catch { /* fall through */ }
  location.reload();
}
