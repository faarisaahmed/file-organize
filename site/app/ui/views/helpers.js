// View 'helpers' (docs/SPEC.md §3.8 Helpers card, §3.9 model states, §10.7): optional downloads (speech, photo
// labels). Owner: P12.
//   • the Helpers card at the top of Home (offer → progress → checking → preparing → failed/try again);
//   • the 'helpers' sheet (every helper with Download / Cancel / Remove and progress);
//   • modelRow(), shared with Settings → Helpers.
import { put, bind, sheetFrame, bindSheet, fx, plural, pushToast, errorText, quiet, progressBar } from './toasts.js';
import { bundleInfo } from './welcome.js';

export const KEYS = [];

const ACTIVE = ['downloading', 'verifying', 'preparing'];

// "Starting download…" between the click and the engine's first `models` event for that model: the id maps to the
// model object the store held at the click; a newer object (any event for it) ends the overlay.
const starting = new Map();
const startListeners = new Set();
const notifyStart = () => { for (const f of [...startListeners]) f(); };
/** Subscribe to start/cancel of a download (to re-render). */
export function onStarting(fn) { startListeners.add(fn); return () => startListeners.delete(fn); }
/** The models with the "starting" overlay applied. */
export function withStarting(models) {
  const list = models || [];
  if (!starting.size) return list;
  return list.map((m) => {
    if (!m || !starting.has(m.id)) return m;
    if (starting.get(m.id) !== m || ACTIVE.includes(m.state) || m.state === 'ready') { starting.delete(m.id); return m; }
    return { ...m, state: 'downloading', received: null, error: null };
  });
}
/** downloadModels(ids) with the immediate "Starting download…" state. */
export async function startDownload(engine, store, ids) {
  const models = store.get('models') || [];
  const want = ids.includes('bundle') ? models.filter((m) => m && m.bundle && m.state !== 'ready') : models.filter((m) => m && ids.includes(m.id));
  for (const m of want) starting.set(m.id, m);
  notifyStart();
  try { return await engine.downloadModels(ids); } catch (e) { for (const m of want) starting.delete(m.id); notifyStart(); throw e; }
}
/** cancelDownload(id), ending the overlay too. */
export async function cancelModel(engine, id) {
  const had = starting.delete(id);
  if (had) notifyStart();
  return engine.cancelDownload(id);
}

/** Failure text for a model (§3.9 "Download failed" / "Offline when downloading"). */
export function failText(m, F) {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return "You're offline. This needs a one-time download; try again when connected.";
  if (m.error === 'E_HASH_MISMATCH') return "The download didn't match the expected file, so it was discarded.";
  if (m.error === 'E_NO_SPACE' || m.error === 'E_QUOTA') return 'There is not enough free space for this download.';
  if (m.received) return `Download stopped at ${F.bytes(m.received)}: connection lost.`;
  return 'The download stopped: connection lost.';
}

/** One-line state of a model. */
export function stateText(m, F) {
  switch (m.state) {
    case 'ready': return 'Ready';
    case 'downloading': return m.received != null ? `${F.bytes(m.received)} of ${F.bytes(m.downloadBytes || m.bytes)}` : 'Starting download…';
    case 'verifying': return 'Checking download…';
    case 'preparing': return `Preparing ${/speech|whisper/i.test(`${m.id} ${m.label}`) ? 'speech model' : 'helper'} (first time only, ~30 s)`;
    case 'failed': return failText(m, F);
    default: return 'Not downloaded';
  }
}

/** A model row: label, unlock sentence, size · host · licence, state + progress, Download / Cancel / Remove. */
export function modelRow(ctx, m, { compact = false } = {}) {
  const { dom, engine, store } = ctx;
  const h = dom.h;
  const F = fx(ctx.fmt);
  const size = F.bytes(m.state === 'ready' ? m.bytes : (m.downloadBytes || m.bytes));
  const status = h('p', { class: ['model-state', `is-${m.state}`], role: 'status' }, stateText(m, F));
  const act = (label, kind, fn, cls) => h('button', { type: 'button', class: ['btn', cls], 'data-act': kind, 'data-model': m.id, onclick: async (ev) => {
    // aria-disabled rather than disabled: a disabled button drops keyboard focus, and the re-rendered row should
    // keep it (Download → Cancel).
    const b = ev.currentTarget;
    if (b.getAttribute('aria-disabled') === 'true') return;
    b.setAttribute('aria-disabled', 'true');
    try { await fn(); } catch (e) {
      if (!quiet(e)) { status.textContent = errorText(e); status.className = 'model-state is-failed'; }
    }
    b.removeAttribute('aria-disabled');
  } }, label);
  let buttons;
  if (m.state === 'ready') buttons = act('Remove', 'remove', async () => { await engine.removeModel(m.id); pushToast(store, `Removed ${m.label}. You can download it again any time.`); }, 'ghost');
  else if (ACTIVE.includes(m.state)) buttons = act('Cancel', 'cancel', () => cancelModel(engine, m.id), '');
  else buttons = act(m.state === 'failed' ? 'Try again' : `Download ${size}`, 'download', () => startDownload(engine, store, [m.id]), 'primary');
  let bar = null;
  if (m.state === 'downloading' || m.state === 'verifying' || m.state === 'preparing') {
    bar = progressBar(h, `${m.label} download`);
    const total = m.downloadBytes || m.bytes;
    bar.set(m.state === 'downloading' && m.received != null && total ? m.received / total : null);
  }
  return h('li', { class: ['model-row', compact && 'is-compact', `is-${m.state}`], 'data-model': m.id },
    h('div', { class: 'model-icon', 'aria-hidden': 'true' }, dom.icon(/clip|label|photo/i.test(`${m.id} ${m.label}`) ? 'photo' : /tesseract|ocr|text in/i.test(`${m.id} ${m.label}`) ? 'text' : 'wave')),
    h('div', { class: 'model-main' },
      h('p', { class: 'model-label' }, m.label),
      h('p', { class: 'model-purpose' }, m.purpose),
      h('p', { class: 'model-facts' }, [size, m.host === 'this site' ? 'from this site' : `from ${m.host}`, m.licence ? `${m.licence} licence` : null].filter(Boolean).join(' · ')),
      bar, status),
    h('div', { class: 'model-actions' }, buttons));
}

/** Re-render a list of model rows in place, keeping keyboard focus on the same button when possible. */
export function renderModelList(ctx, ul, models, opts) {
  const a = document.activeElement;
  const keep = a && ul.contains(a) && a.dataset ? { model: a.dataset.model } : null;
  ctx.dom.clear(ul);
  for (const m of withStarting(models)) put(ul, modelRow(ctx, m, opts));
  if (keep && keep.model) {
    const b = ul.querySelector(`button[data-model="${CSS.escape(keep.model)}"]`);
    if (b) b.focus({ preventScroll: true });
  }
}

/** The Helpers card rule (§3.8). av = {audio, video}. */
export function cardState({ roots, models, settings, av, q }) {
  const b = bundleInfo(models);
  const bundle = (models || []).filter((m) => m && m.bundle);
  if (!bundle.length || q) return null;
  if (settings && settings['helpers.cardDismissed']) return null;
  const first = (roots || [])[0];
  if (!first || first.lastScanAt == null || first.state === 'scanning') return null;
  if (!av || av.audio + av.video < 1) return null;
  if (bundle.every((m) => m.state === 'ready')) return null;
  const active = bundle.find((m) => ACTIVE.includes(m.state));
  const failed = bundle.find((m) => m.state === 'failed');
  return { mode: active ? active.state : failed ? 'failed' : 'offer', model: active || failed || null, bundle: b };
}

function avFromHome(home) {
  const shelves = (home && home.shelves) || [];
  const sum = (ids) => shelves.filter((s) => ids.includes(s.id)).reduce((n, s) => n + (s.count || 0), 0);
  return { audio: sum(['recordings', 'music', 'audio']), video: sum(['screen-recordings', 'videos', 'video']) };
}

export function mount(ctx) {
  bind(ctx);
  const { dom, store, engine } = ctx;
  const h = dom.h;
  const root = dom.slot('helpers');
  if (!root) return () => {};
  dom.clear(root);
  const F = fx(ctx.fmt);

  // ---------------------------------------------------------------- Home card
  // The card lives at the top of Home: its own host element is placed just before #view-home (P11's slot), so it
  // scrolls with Home without touching P11's DOM.
  const card = h('section', { class: 'helpers-card', 'aria-label': 'Optional download', hidden: true });
  const home = document.getElementById('view-home');
  if (home && home.parentNode) home.parentNode.insertBefore(card, home); else put(root, card);
  let av = null;
  let avBusy = false;
  const loadAv = async () => {
    if (avBusy) return;
    avBusy = true;
    try {
      const f = await engine.facets('', { channel: 'helpers' });
      const kinds = (f && f.kinds) || [];
      const n = (vals) => kinds.filter((k) => vals.includes(k.value)).reduce((s, k) => s + (k.count || 0), 0);
      av = { audio: n(['audio', 'recordings']), video: n(['videos', 'video']) };
    } catch (e) {
      if (!quiet(e)) av = avFromHome(store.get('home'));
    } finally { avBusy = false; renderCard(); }
  };
  let avTimer = null;
  const refreshAv = () => { clearTimeout(avTimer); avTimer = setTimeout(loadAv, 400); };

  const renderCard = () => {
    const st = cardState({ roots: store.get('roots'), models: withStarting(store.get('models')), settings: store.get('settings'), av, q: store.get('q') });
    dom.clear(card);
    card.hidden = !st;
    if (!st) return;
    card.className = `helpers-card is-${st.mode}`;
    const b = st.bundle;
    const parts = [];
    if (av.audio) parts.push(plural(av.audio, 'recording'));
    if (av.video) parts.push(plural(av.video, 'video'));
    const what = b.labels ? "by what's said and what's in photos" : "by what's said";
    const host = b.host === 'this site' ? 'this site' : `${b.host} (fixed, verified versions)`;
    const icon = h('div', { class: 'card-icon', 'aria-hidden': 'true' }, dom.icon('wave'));
    if (st.mode === 'offer') {
      put(card, icon, h('div', { class: 'card-main' },
        h('p', { class: 'card-title' }, `${parts.join(' and ')} could be searched ${what}.`),
        h('p', { class: 'card-text' }, `One-time download: ${F.bytes(b.bytes)} from ${host}. After that, everything stays offline.`)),
      h('div', { class: 'card-actions' },
        h('button', { type: 'button', class: 'btn ghost', onclick: async () => {
          try { await engine.setSettings({ 'helpers.cardDismissed': true }); } catch (e) { if (!quiet(e)) pushToast(store, errorText(e)); }
          card.hidden = true;
          pushToast(store, 'You can download it later in Settings → Helpers.');
        } }, 'Not now'),
        h('button', { type: 'button', class: 'btn primary', 'data-act': 'download', onclick: async (ev) => {
          ev.currentTarget.disabled = true;
          const b = ev.currentTarget;
          try { await startDownload(engine, store, ['bundle']); } catch (e) { if (!quiet(e)) pushToast(store, errorText(e)); b.disabled = false; }
        } }, `Download ${F.bytes(b.bytes)}`)));
      return;
    }
    const m = st.model;
    const text = stateText(m, F);
    const bar = progressBar(h, `${m.label} download`);
    const total = m.downloadBytes || m.bytes;
    bar.set(m.state === 'downloading' && m.received != null && total ? m.received / total : null);
    put(card, icon, h('div', { class: 'card-main' },
      h('p', { class: 'card-title' }, st.mode === 'failed' ? `${m.label}: download stopped` : `Getting ${m.label.toLowerCase()}`),
      st.mode === 'failed' ? null : bar,
      h('p', { class: ['card-text', st.mode === 'failed' && 'is-error'], role: 'status' }, text)),
    h('div', { class: 'card-actions' }, st.mode === 'failed'
      ? h('button', { type: 'button', class: 'btn primary', onclick: async () => { try { await startDownload(engine, store, ['bundle']); } catch (e) { if (!quiet(e)) pushToast(store, errorText(e)); } } }, 'Try again')
      : h('button', { type: 'button', class: 'btn', onclick: async () => { try { await cancelModel(engine, m.id); } catch (e) { if (!quiet(e)) pushToast(store, errorText(e)); } } }, 'Cancel')));
  };
  const offs = ['roots', 'models', 'settings', 'q'].map((k) => store.on(k, renderCard));
  offs.push(onStarting(renderCard), store.on('libraryTick', refreshAv), store.on('roots', refreshAv), store.on('home', () => { if (!av) av = avFromHome(store.get('home')); renderCard(); }));
  if ((store.get('roots') || []).length) loadAv();

  // ---------------------------------------------------------------- the 'helpers' sheet
  const offSheet = bindSheet(ctx, 'helpers', root, () => {
    const frame = sheetFrame(ctx, { name: 'helpers', title: 'Helpers', subtitle: 'Optional downloads that let Sift find more. Nothing else is ever downloaded.', size: 'md', className: 'helpers-sheet' });
    const ul = h('ul', { class: 'model-list' });
    const render = () => renderModelList(ctx, ul, store.get('models') || []);
    render();
    const offA = store.on('models', render);
    const offB = onStarting(render);
    const off = () => { offA(); offB(); };
    put(frame.body, ul, h('p', { class: 'muted helpers-note' }, 'Downloads are pinned to exact versions and checked against a fingerprint before use. After a download, Sift works offline.'));
    put(frame.foot, h('span'), h('div', { class: 'sheet-actions' }, h('button', { type: 'button', class: 'btn', 'data-autofocus': '', onclick: () => store.set({ sheet: null }) }, 'Done')));
    return { frame, cleanup: off };
  });

  renderCard();
  return () => { offs.forEach((f) => f()); offSheet(); clearTimeout(avTimer); card.remove(); dom.clear(root); };
}
