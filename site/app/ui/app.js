// UI bootstrap (docs/SPEC.md §3.14). Owner: P00.
// boot -> createEngine -> applyCapabilities -> status() + getSettings() into the store -> subscribe to every EVENTS
// type -> mount views from a fixed import list (each exports mount(ctx)). Also owns Esc (§3.10) and the
// "Sift stopped working" screen (store.backend === 'gone').
import { applyCapabilities, EVENTS, ERR } from '../engine/contract.js';
import { createEngine } from '../engine/index.js';
import { store } from './store.js';
import * as keys from './keys.js';
import * as dom from './dom.js';
import * as fmt from './format.js';
import * as actions from './actions.js';
import * as topbar from './views/topbar.js';
import * as chips from './views/chips.js';
import * as home from './views/home.js';
import * as results from './views/results.js';
import * as preview from './views/preview.js';
import * as selection from './views/selection.js';
import * as tagging from './views/tagging.js';
import * as organize from './views/organize.js';
import * as welcome from './views/welcome.js';
import * as activity from './views/activity.js';
import * as settings from './views/settings.js';
import * as helpers from './views/helpers.js';
import * as folders from './views/folders.js';
import * as banners from './views/banners.js';
import * as toasts from './views/toasts.js';
import * as shortcuts from './views/shortcuts.js';

/** Fixed mount order. */
export const VIEWS = Object.freeze({ topbar, chips, home, results, preview, selection, tagging, organize, welcome,
  activity, settings, helpers, folders, banners, toasts, shortcuts });
export const NARROW_PX = 1000;          // §3.1: under 1,000 px the preview is a slide-over

/** Event -> store mapping (§3.14). Exported for tests. */
export function applyEvent(st, type, data) {
  switch (type) {
    case 'queue': st.set({ queue: data }); break;
    case 'library': {
      const t = st.get('libraryTick');
      st.set({ libraryTick: { n: (t ? t.n : 0) + 1, ids: (data && data.ids) || null } });
      break;
    }
    case 'roots': st.set({ roots: data || [] }); break;
    case 'models': {
      const list = [...(st.get('models') || [])];
      const i = list.findIndex((m) => m.id === data.id);
      if (i >= 0) list[i] = data; else list.push(data);
      st.set({ models: list });
      break;
    }
    case 'batch': st.set({ batch: data }); break;
    case 'notice': {
      const list = (st.get('notices') || []).filter((n) => n.id !== data.id);
      list.push(data);
      st.set({ notices: list });
      break;
    }
    case 'settings': st.set({ settings: data || {} }); break;
    case 'storage': st.set({ storage: data }); break;
    case 'update': st.set({ update: data }); break;
    case 'bye': if (!data || data.reason !== 'restart') st.set({ backend: 'gone' }); break;
    default: break;
  }
}

/**
 * Esc (§3.10): close the topmost of popover -> sheet -> preview -> selection. The preview closes when it is a
 * slide-over (narrow windows) or when no results are shown (opened from Home: nothing else would give Home its
 * width back); next to results in a wide window it stays docked.
 */
export function escape(st, width = globalThis.innerWidth || 1200) {
  if (st.get('popover')) { st.set({ popover: null }); return true; }
  if (st.get('sheet')) { st.set({ sheet: null }); return true; }
  const resultsMode = Boolean(String(st.get('q') || '').trim() || st.get('result'));
  if (st.get('previewId') != null && (width < NARROW_PX || !resultsMode)) { st.set({ previewId: null }); return true; }
  const sel = st.get('selection');
  if (sel && sel.size) { st.set({ selection: new Set() }); return true; }
  return false;
}

function showGone() {
  if (document.getElementById('gone')) return;
  document.body.appendChild(dom.h('div', { id: 'gone', class: 'gone', role: 'alertdialog', 'aria-labelledby': 'gone-title' },
    dom.h('h1', { id: 'gone-title' }, 'Sift stopped working'),
    dom.h('p', null, 'Open Sift again to continue. Your files and tags are safe.')));
}

/**
 * @param {{cfg?:object, sw?:object}} [opts]
 * @returns {Promise<{engine:object, store:object, errors:Error[]}>}
 */
export async function start(opts = {}) {
  const errors = [];
  keys.install();
  keys.register('Escape', () => escape(store), { scope: 'global', label: 'Close', owner: 'P00' });
  try { await dom.loadIcons(); } catch (e) { errors.push(e); }
  const engine = await createEngine(opts.cfg);
  applyCapabilities(document.body, engine.capabilities || {});
  store.set({ info: engine.info });
  try {
    const s = await engine.status();
    store.set({ queue: s.queue || null, roots: s.roots || [], models: s.models || [], notices: s.notices || [],
      settings: s.settings || {}, storage: s.storage || null });
  } catch (e) { errors.push(e); }
  try { store.set({ settings: await engine.getSettings() }); } catch (e) {
    // wave 0: getSettings is not served yet (status() already carried the settings)
    if (e.code !== ERR.NOT_IMPLEMENTED && e.code !== ERR.NOT_FOUND) errors.push(e);
  }
  for (const type of EVENTS) engine.on(type, (data) => applyEvent(store, type, data));
  store.on('backend', (v) => { if (v === 'gone') showGone(); });
  const ctx = { engine, store, keys, dom, fmt, actions };
  for (const [name, view] of Object.entries(VIEWS)) {
    try { view.mount(ctx); } catch (e) { e.view = name; errors.push(e); console.error(`view ${name} failed to mount`, e); }
  }
  applyCapabilities(document.body, engine.capabilities || {});
  const app = document.getElementById('app');
  if (app) app.hidden = false;
  const splash = document.getElementById('splash');
  if (splash) splash.hidden = true;
  globalThis.__sift = { engine, store, errors, ready: true };
  return { engine, store, errors };
}
