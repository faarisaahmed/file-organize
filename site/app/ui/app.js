// UI bootstrap (docs/SPEC.md §3.14, docs/V2-PLAN.md §3.4, §7.8). Owner: W1-SHELL (was P00).
// boot -> createEngine -> applyCapabilities -> status() + getSettings() into the store -> subscribe to every EVENTS
// type -> homedata (store `home`) -> mount views from a fixed import list (each exports mount(ctx)). Also owns Esc
// (§3.10, v2 order), the shell's body[data-sidebar] / body[data-pane] attributes and the "Sift stopped working"
// screen (store.backend === 'gone').
import { applyCapabilities, EVENTS, ERR } from '../engine/contract.js';
import { createEngine } from '../engine/index.js';
import { store } from './store.js';
import * as keys from './keys.js';
import * as dom from './dom.js';
import * as fmt from './format.js';
import { useWords } from './words.js';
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
import * as skips from './views/skips.js';
import * as folders from './views/folders.js';
import * as banners from './views/banners.js';
import * as toasts from './views/toasts.js';
import * as shortcuts from './views/shortcuts.js';
import * as sidebar from './views/sidebar.js';
import * as suggest from './views/suggest.js';
import * as quicklook from './views/quicklook.js';
import * as dropzone from './views/dropzone.js';
import * as contextmenu from './views/contextmenu.js';
import * as homedata from './homedata.js';

/** Fixed mount order (v1 views, then the v2 views of §7.8). */
export const VIEWS = Object.freeze({ topbar, chips, home, results, folders, preview, selection, tagging, organize, welcome,
  activity, settings, helpers, skips, banners, toasts, shortcuts, sidebar, suggest, quicklook, dropzone, contextmenu });
export const NARROW_PX = 1000;          // §3.1: under 1,000 px the preview is a slide-over and the sidebar a drawer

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
    case 'capabilities': st.set({ info: { ...(st.get('info') || {}), capabilities: (data && data.capabilities) || {} } }); break;
    case 'bye': if (!data || data.reason !== 'restart') st.set({ backend: 'gone' }); break;
    default: break;
  }
}

/**
 * Esc (§3.10, V2-PLAN §7.8): close the topmost of context menu/popover -> palette -> Quick Look -> sheet -> sidebar
 * drawer (narrow) -> preview -> selection. The preview closes when it is a slide-over (narrow windows) or when no
 * results are shown (opened from Home: nothing else would give Home its width back); next to results in a wide
 * window it stays docked.
 */
export function escape(st, width = globalThis.innerWidth || 1200) {
  if (st.get('popover')) { st.set({ popover: null }); return true; }
  if (st.get('palette')) { st.set({ palette: false }); return true; }
  if (st.get('quicklook') != null) { st.set({ quicklook: null }); return true; }
  if (st.get('sheet')) { st.set({ sheet: null }); return true; }
  if (width < NARROW_PX && st.get('sidebar') === 'shown') { st.set({ sidebar: 'hidden' }); return true; }
  const resultsMode = Boolean(String(st.get('q') || '').trim() || st.get('result'));
  if (st.get('previewId') != null && (width < NARROW_PX || !resultsMode)) { st.set({ previewId: null }); return true; }
  const sel = st.get('selection');
  if (sel && sel.size) { st.set({ selection: new Set() }); return true; }
  return false;
}

/**
 * body[data-pane] (§3.4): 'open' when a file is focused (previewId), the window is wide (>= 1,000 px) and the
 * result is not empty; 'closed' otherwise (results take the full width; narrow windows use the slide-over).
 */
export function paneState(st, width = globalThis.innerWidth || 1200) {
  if (st.get('previewId') == null || width < NARROW_PX) return 'closed';
  const r = st.get('result');
  if (r && !Number(r.total) && !(r.hits || []).length) return 'closed';
  return 'open';
}

/** True when a scroll event comes from the content under the bars (Home, results), not the inspector or a layer. */
function isContentScroll(t) {
  return Boolean(t && t.nodeType === 1 && t.closest && t.closest('.app-body') && !t.closest('.app-inspector'));
}

/**
 * Keep body[data-pane], body[data-sidebar] and body[data-scrolled] (the toolbar hairline, §3.4) in step with the
 * store, the window width and the content's scroll position.
 */
export function bindShell(st, body = globalThis.document && document.body) {
  if (!body) return () => {};
  const pane = () => { body.dataset.pane = paneState(st); };
  const side = () => { body.dataset.sidebar = st.get('sidebar') === 'hidden' ? 'hidden' : 'shown'; };
  const setScrolled = (v) => { const s = v ? 'true' : 'false'; if (body.dataset.scrolled !== s) body.dataset.scrolled = s; };
  const onScroll = (ev) => { if (isContentScroll(ev.target)) setScrolled(ev.target.scrollTop > 1); };
  const unscroll = () => setScrolled(false);   // a new view starts at the top
  const offs = [st.on('previewId', pane), st.on('result', pane), st.on('sidebar', side), st.on('q', unscroll),
    st.on('result', (v, old) => { if (Boolean(v) !== Boolean(old)) unscroll(); })];
  globalThis.addEventListener('resize', pane);
  const doc = body.ownerDocument;
  if (doc) doc.addEventListener('scroll', onScroll, { capture: true, passive: true });
  pane(); side(); setScrolled(false);
  return () => {
    offs.forEach((f) => f());
    globalThis.removeEventListener('resize', pane);
    if (doc) doc.removeEventListener('scroll', onScroll, { capture: true });
  };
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
  useWords(engine.info);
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
  engine.on('capabilities', (d) => applyCapabilities(document.body, (d && d.capabilities) || engine.capabilities || {}));
  store.on('backend', (v) => { if (v === 'gone') showGone(); });
  bindShell(store);
  const ctx = { engine, store, keys, dom, fmt, actions };
  try { homedata.start(ctx); } catch (e) { errors.push(e); }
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
