// View 'helpers' (docs/V2-PLAN.md §5.2; docs/SPEC.md §3.8 Helpers card, §3.9 model states, §10.7): what Sift can download
// to find more. Owner: W3-SHEETS (was P12).
//   • the Helpers card at the top of Home (offer → progress → checking → preparing → failed/try again);
//   • the 'helpers' sheet and Settings → Helpers: one card per feature (helperCards + modelRow), with size, licence,
//     state and Download / Cancel / Remove. Models that only work together (speech + its segment finder) are one card;
//   • the one-time offers Activity shows in context (helperOffers, probeOffers);
//   • kitSheet(): sheetFrame() with the kit's icon close button, for the sheets of this package.
import { put, bind, sheetFrame, bindSheet, fx, plural, pushToast, errorText, quiet, progressBar } from './toasts.js';
import { uiPrefs, setUiPrefs } from './banners.js';
import { bundleInfo } from './welcome.js';

export const KEYS = [];

export const ACTIVE = ['downloading', 'verifying', 'preparing'];

/** sheetFrame() with an icon instead of a text glyph as its close button; focus starts on the sheet body. */
export function kitSheet(ctx, opts) {
  const frame = sheetFrame(ctx, opts);
  const x = frame.box.querySelector('.sheet-close');
  if (x && !x.querySelector('svg')) { ctx.dom.clear(x); x.append(ctx.dom.icon('x')); }
  if (!opts.keepFocus) { frame.body.tabIndex = -1; frame.body.setAttribute('data-autofocus', ''); }
  return frame;
}

/** The engine's flags now: a 'capabilities' event reaches store.info, but engine.capabilities may keep its first answer
 * (the Mac's HttpEngine does). Views that stay open while flags change read these. */
export function liveCaps({ engine, store }) {
  return { ...(engine.capabilities || {}), ...((store.get('info') || {}).capabilities || {}) };
}

// ------------------------------------------------------------------------------------------------ features
/** The features in display order: [id, icon, tint class]. */
export const FEATURES = Object.freeze([
  ['meaning', 'sparkle', 'k-doc'], ['photos', 'photo', 'k-photo'], ['speech', 'waveform', 'k-audio'],
  ['speech-multi', 'waveform', 'k-video'], ['ocr', 'text', 'k-slides'], ['other', 'download', 'k-code'],
]);
/** The feature a model serves: ModelState.feature (v2), else read from its id and label (engines before v2). */
export function featureOf(m) {
  const s = `${m.id} ${m.label || ''}`;
  if (m.feature === 'speech' && /many languages|other languages|multilingual/i.test(s)) return 'speech-multi';
  if (m.feature) return m.feature;
  if (/potion|meaning/i.test(s)) return 'meaning';
  if (/tesseract|ocr|text in/i.test(s)) return 'ocr';
  if (/clip|label|photo/i.test(s)) return 'photos';
  if (/whisper|moonshine|speech|vad/i.test(s)) return /many languages|other languages/i.test(s) ? 'speech-multi' : 'speech';
  return 'other';
}
/** Bytes a model takes (installed) or still has to fetch; 0 when unknown. */
export function modelSize(m) { return Number(m.state === 'ready' ? m.bytes : (m.downloadBytes || m.bytes)) || 0; }
/** "Download 65 MB", or just "Download" when the size is not known: never "Download 0 bytes" (V2-PLAN D1). */
export function downloadLabel(bytes, F) { return bytes > 0 ? `Download ${F.bytes(bytes)}` : 'Download'; }

/** Several models as one ModelState-like object: `ids` names them all, `id` stays the main one's. */
function joined(ms) {
  if (ms.length === 1) return { ...ms[0], ids: [ms[0].id] };
  const sum = (f) => ms.reduce((n, m) => n + (Number(f(m)) || 0), 0);
  const active = ms.find((m) => ACTIVE.includes(m.state));
  const failed = ms.find((m) => m.state === 'failed');
  const state = active ? (ms.some((m) => m.state === 'downloading') ? 'downloading' : active.state)
    : failed ? 'failed' : ms.every((m) => m.state === 'ready') ? 'ready' : 'absent';
  const known = ms.some((m) => m.state === 'downloading' && m.received != null);
  return { ...ms[0], ids: ms.map((m) => m.id), state, error: failed ? failed.error : null, bytes: sum((m) => m.bytes),
    downloadBytes: sum((m) => (m.state === 'ready' ? 0 : m.downloadBytes || (ACTIVE.includes(m.state) ? 0 : m.bytes))),
    received: state === 'downloading' ? (known ? sum((m) => (m.state === 'ready' ? m.bytes : m.received)) : null) : (failed && failed.received) || undefined };
}

/**
 * ModelState[] → one entry per card, in feature order. The primary models of one feature (and a speech segment finder,
 * whatever its role) share a card; every other model has its own. A legacy model is only listed while it is installed
 * (V2-PLAN §5.2): the engine still sends its state once when it is not. Pure.
 */
export function helperCards(models) {
  const list = (models || []).filter((m) => m && m.id && !(m.role === 'legacy' && (m.state === 'absent' || m.state === 'failed')));
  const order = FEATURES.map(([id]) => id);
  const cards = [];
  for (const m of list) {
    const feature = featureOf(m);
    const aux = /(^|-)vad\b/i.test(m.id);
    const mate = (m.role === 'primary' || aux) && cards.find((c) => c.feature === feature && c.main);
    if (mate) { if (aux) mate.ms.push(m); else if (/(^|-)vad\b/i.test(mate.ms[0].id)) mate.ms.unshift(m); else mate.ms.push(m); continue; }
    cards.push({ feature, main: m.role === 'primary' || aux, ms: [m] });
  }
  return cards.map((c, i) => ({ c, i })).sort((a, b) => (order.indexOf(a.c.feature) - order.indexOf(b.c.feature)) || a.i - b.i)
    .map(({ c }) => ({ ...joined(c.ms), feature: c.feature }));
}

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

// Download progress. The browser model manager reports `downloadBytes` as what is STILL missing (it shrinks as each
// file is cached) while `received` grows, and files already cached count as received too; so neither the current
// downloadBytes nor `bytes` is a usable denominator. The total is taken when the download starts (received 0: the
// larger of the full size and what was missing then, refreshed until bytes arrive, so a queued model drops the shared
// runtime another model fetched first), and only ever grows afterwards when received + still-missing says more.
const totals = new Map();          // model id -> total bytes of the running download
/**
 * {received, total, frac} of a model being downloaded (received ≤ total), or null when it is not downloading or no
 * byte count is known yet ("Starting download…").
 */
export function progressOf(m) {
  if (!m) return null;
  if (m.state !== 'downloading') { if (!ACTIVE.includes(m.state)) totals.delete(m.id); return null; }
  if (m.received == null) return null;
  const received = Math.max(0, Number(m.received) || 0);
  const missing = Math.max(0, Number(m.downloadBytes) || 0);
  const full = Math.max(0, Number(m.bytes) || 0);
  let total = totals.get(m.id);
  if (total == null || received === 0) total = Math.max(full, received + missing);
  else if (received > total) total = Math.max(total, received + missing);
  totals.set(m.id, total);
  const shown = Math.min(received, total);
  return { received: shown, total, frac: total > 0 ? shown / total : null };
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
  if (m.state !== 'downloading') progressOf(m);         // a finished / failed / cancelled download forgets its total
  switch (m.state) {
    case 'ready': return 'Ready';
    case 'downloading': { const p = progressOf(m); return p ? `${F.bytes(p.received)} of ${F.bytes(p.total)}` : 'Starting download…'; }
    case 'verifying': return 'Checking download…';
    case 'preparing': return `Preparing ${/speech|whisper/i.test(`${m.id} ${m.label}`) ? 'speech model' : 'helper'} (first time only, ~30 s)`;
    case 'failed': return failText(m, F);
    default: return m.auto ? 'Arrives by itself after you add a folder' : 'Not downloaded';
  }
}

/** One helper card: name, what it unlocks, size · host · licence, state + progress, Download / Cancel / Remove. */
export function modelRow(ctx, m, { compact = false } = {}) {
  const { dom, engine, store } = ctx;
  const h = dom.h;
  const F = fx(ctx.fmt);
  const ids = m.ids || [m.id];
  const bytes = modelSize(m);
  const [, icon, tint] = FEATURES.find(([id]) => id === (m.feature || featureOf(m))) || FEATURES[FEATURES.length - 1];
  const now = (id) => withStarting(store.get('models')).find((x) => x && x.id === id);
  const each = async (want, fn) => { for (const id of ids) { const x = now(id); if (ids.length === 1 || (x && want(x))) await fn(id); } };
  const status = h('p', { class: ['model-state', `is-${m.state}`], role: 'status' }, m.state === 'ready' ? dom.icon('check') : null, stateText(m, F));
  const act = (label, kind, fn, cls) => h('button', { type: 'button', class: ['btn', cls], 'data-act': kind, 'data-model': m.id, 'aria-label': kind === 'remove' || kind === 'cancel' ? `${label} ${m.label}` : null, onclick: async (ev) => {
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
  if (m.state === 'ready') {
    buttons = act('Remove', 'remove', async () => {
      await each((x) => x.state === 'ready', (id) => engine.removeModel(id));
      pushToast(store, m.auto ? `Removed ${m.label}. Sift fetches it again when it is needed.` : `Removed ${m.label}. You can download it again any time.`);
    }, 'ghost');
  } else if (ACTIVE.includes(m.state)) buttons = act('Cancel', 'cancel', () => each((x) => ACTIVE.includes(x.state), (id) => cancelModel(engine, id)), '');
  else buttons = act(m.state === 'failed' ? 'Try again' : downloadLabel(bytes, F), 'download', () => startDownload(engine, store, ids.length === 1 ? ids : ids.filter((id) => (now(id) || {}).state !== 'ready')), m.auto ? '' : 'primary');
  let bar = null;
  if (ACTIVE.includes(m.state)) {
    bar = progressBar(h, `${m.label} download`);
    const p = progressOf(m);
    bar.set(p ? p.frac : null);
  }
  const tag = m.auto ? h('span', { class: 'badge' }, 'Built in') : m.role === 'legacy' ? h('span', { class: 'badge' }, 'Older version') : null;
  return h('li', { class: ['model-row', compact && 'is-compact', `is-${m.state}`], 'data-model': m.id, 'data-feature': m.feature || featureOf(m) },
    h('span', { class: ['model-icon', 'kind-tile', 's32', tint], 'aria-hidden': 'true' }, dom.icon(icon)),
    h('div', { class: 'model-main' },
      h('p', { class: 'model-label' }, m.label, tag),
      h('p', { class: 'model-purpose' }, m.purpose),
      h('p', { class: 'model-facts' }, [bytes ? F.bytes(bytes) : null, m.host ? (m.host === 'this site' ? 'from this site' : `from ${m.host}`) : null, m.licence ? `${m.licence} licence` : null].filter(Boolean).join(' · ')),
      bar, status),
    h('div', { class: 'model-actions' }, buttons));
}

/** Re-render the helper cards in place, keeping keyboard focus on the same button when possible. */
export function renderModelList(ctx, ul, models, opts) {
  const a = document.activeElement;
  const keep = a && ul.contains(a) && a.dataset ? { model: a.dataset.model } : null;
  ctx.dom.clear(ul);
  for (const m of helperCards(withStarting(models))) put(ul, modelRow(ctx, m, opts));
  if (keep && keep.model) {
    const b = ul.querySelector(`button[data-model="${CSS.escape(keep.model)}"]`);
    if (b) b.focus({ preventScroll: true });
  }
}

const isSpeech = (m) => /^speech/.test(featureOf(m));
const isLabels = (m) => featureOf(m) === 'photos';

// ------------------------------------------------------------------------------------------------ offers in context
/** Photos and screenshots with text from which "Better text in photos" is worth offering (V2-PLAN §5.2). */
export const OFFER_TEXT_PHOTOS = 20;
const ENGLISH = new Set(('the a an and or but of to in on at for with from by is are was were be been it its this that these those i you he she we they '
  + 'my your his her our their me him us them not no yes so if then there here what when who how do does did have has had will would can could just '
  + 'about up out all one like know think').split(' '));

/**
 * Does the transcript of a recording read as if the English speech model did not understand it? True for almost no words
 * in a recording of 20 s or more, a "foreign language" note, the same few words over and over, or hardly any English
 * function words. Pure.
 */
export function looksForeign(text, seconds = 0) {
  const t = String(text || '');
  if (/foreign language|speaking in \w+/i.test(t) && t.length < 400) return true;
  const words = (t.toLowerCase().match(/[\p{L}']+/gu) || []);
  const sec = Number(seconds) || 0;
  if (words.length < 3 || (sec >= 60 && words.length / (sec / 60) < 6)) return sec >= 20;
  if (words.length < 12) return false;
  if (words.length >= 40 && new Set(words).size / words.length < 0.15) return true;
  return words.filter((w) => ENGLISH.has(w)).length / words.length < 0.14;
}

/**
 * The offers to show now. `probe` = {textPhotos, foreign, heard} from probeOffers, `dismissed` = offer ids the user
 * closed. A helper that is not listed by this engine, or is installed, is never offered. A download in progress keeps
 * its card. Pure.
 */
export function helperOffers(models, probe, dismissed = []) {
  const cards = helperCards(models);
  const p = probe || {};
  const find = (feature) => cards.find((m) => m.feature === feature && !m.auto && m.role !== 'legacy' && m.state !== 'ready' && modelSize(m) > 0);
  const out = [];
  const ocr = find('ocr');
  if (ocr && !dismissed.includes('ocr') && (p.textPhotos || 0) >= OFFER_TEXT_PHOTOS) {
    out.push({ id: 'ocr', icon: 'text', tint: 'k-slides', model: ocr, title: 'Better text in photos',
      text: `You have ${local(p.textPhotos)} screenshots and photos with text. This helper also reads small, turned and faint text.` });
  }
  const multi = find('speech-multi');
  // where it is the engine's main speech helper (the Mac), it is no extra to offer
  if (multi && multi.role !== 'primary' && !dismissed.includes('speech-multi') && (p.foreign || 0) > 0 && p.foreign * 2 >= (p.heard || 0)) {
    out.push({ id: 'speech-multi', icon: 'waveform', tint: 'k-video', model: multi, title: 'Speech in other languages',
      text: `${plural(p.foreign, 'recording')} may not be in English. This helper understands many languages.` });
  }
  return out;
}
const local = (n) => Math.round(Number(n) || 0).toLocaleString('en-US');

/** What helperOffers needs to know about the library; asks only for features whose helper could still be offered. */
export async function probeOffers(engine, models, home, dismissed = []) {
  const all = helperOffers(models, { textPhotos: Infinity, foreign: 1, heard: 1 }, dismissed).map((o) => o.id);
  const out = { textPhotos: 0, foreign: 0, heard: 0 };
  if (all.includes('ocr')) {
    const shelf = ((home && home.shelves) || []).find((s) => s && s.query === 'is:screenshot');
    out.textPhotos = (shelf && shelf.count) || 0;
    if (out.textPhotos < OFFER_TEXT_PHOTOS) {
      try {
        const f = await engine.facets('type:photos has:ocr', { channel: 'offers' });
        out.textPhotos = Math.max(out.textPhotos, Number(f && f.total) || 0);
      } catch (e) { if (!quiet(e)) console.warn('offers', e); }
    }
  }
  if (all.includes('speech-multi')) {
    try {
      // the category leaves music out: a song without words is not a language Sift missed
      const r = await engine.search('is:recording', { limit: 8, sort: 'newest', channel: 'offers' });
      for (const x of (r && r.hits) || []) {
        if (x.pendingDeep || x.error || x.status === 'missing') continue;
        const t = await engine.getText(x.id, { col: 'transcript', limit: 4000 });
        out.heard += 1;
        if (looksForeign(t && t.text, x.duration)) out.foreign += 1;
      }
    } catch (e) { if (!quiet(e)) console.warn('offers', e); }
  }
  return out;
}

/** Offers the user closed (kept in this browser, like the export reminder's snooze). */
export function dismissedOffers() { const v = uiPrefs().offersDismissed; return Array.isArray(v) ? v : []; }
export function dismissOffer(id) { setUiPrefs({ offersDismissed: [...new Set([...dismissedOffers(), id])] }); }

/** One offer card (Activity). `onDismiss()` runs after "Not now"; `onError(text)` gets a refused download. */
export function offerCard(ctx, o, { onDismiss, onError } = {}) {
  const { dom, engine, store } = ctx;
  const h = dom.h;
  const F = fx(ctx.fmt);
  const m = o.model;
  const say = (e) => { if (!quiet(e)) (onError || ((t) => pushToast(store, t)))(errorText(e)); };
  const busy = ACTIVE.includes(m.state);
  let bar = null;
  if (busy) { bar = progressBar(h, `${o.title} download`); const p = progressOf(m); bar.set(p ? p.frac : null); }
  return h('section', { class: 'offer-card', 'data-offer': o.id, 'aria-label': o.title },
    h('span', { class: ['kind-tile', 's32', o.tint], 'aria-hidden': 'true' }, dom.icon(o.icon)),
    h('div', { class: 'card-main' }, h('p', { class: 'card-title' }, o.title),
      h('p', { class: ['card-text', m.state === 'failed' && 'is-error'], role: 'status' }, busy || m.state === 'failed' ? stateText(m, F) : o.text), bar),
    h('div', { class: 'card-actions' }, busy
      ? h('button', { type: 'button', class: 'btn', 'data-act': 'cancel', onclick: async () => { try { for (const id of m.ids) await cancelModel(engine, id); } catch (e) { say(e); } } }, 'Cancel')
      : [h('button', { type: 'button', class: 'btn ghost', 'data-act': 'dismiss', onclick: () => { dismissOffer(o.id); if (onDismiss) onDismiss(); } }, 'Not now'),
        h('button', { type: 'button', class: 'btn primary', 'data-act': 'download', onclick: async () => { try { await startDownload(engine, store, m.ids); } catch (e) { say(e); } } },
          m.state === 'failed' ? 'Try again' : downloadLabel(modelSize(m), F))]));
}

/**
 * The Helpers card rule (§3.8). av = {audio, video, photos}. The card is about the bundle models that are not ready
 * AND have files waiting for them: speech when there are recordings or videos, photo labels when there are photos.
 * Returns {mode, model, bundle, speech, labels, ids, bytes} — `speech`/`labels`: which part the text names, `ids`:
 * what Download fetches (['bundle'] when that is every missing bundle model), `bytes`: its size.
 */
export function cardState({ roots, models, settings, av, q }) {
  const b = bundleInfo(models);
  const bundle = (models || []).filter((m) => m && m.bundle);
  if (!bundle.length || q) return null;
  if (settings && settings['helpers.cardDismissed']) return null;
  const first = (roots || [])[0];
  if (!first || first.lastScanAt == null || first.state === 'scanning') return null;
  if (!av) return null;
  if (bundle.every((m) => m.state === 'ready')) return null;
  const media = (av.audio || 0) + (av.video || 0);
  const photos = av.photos || 0;
  const wanted = (m) => m.state !== 'ready' && ((isSpeech(m) && media > 0) || (isLabels(m) && photos > 0));
  const useful = b.want.filter(wanted);
  if (!useful.length) return null;
  const speech = useful.some(isSpeech);
  const labels = useful.some(isLabels);
  const ids = useful.length === b.want.length ? ['bundle'] : useful.map((m) => m.id);
  const bytes = useful.reduce((n, m) => n + (Number(m.downloadBytes) || Number(m.bytes) || 0), 0);
  const active = useful.find((m) => ACTIVE.includes(m.state)) || bundle.find((m) => ACTIVE.includes(m.state));
  const failed = useful.find((m) => m.state === 'failed');
  return { mode: active ? active.state : failed ? 'failed' : 'offer', model: active || failed || null, bundle: b, speech, labels, ids, bytes };
}

/** The card's sentence: speech for recordings/videos, photo labels for photos — only the parts that are missing. */
export function cardText(st, av) {
  const parts = [];
  if (av.audio) parts.push(plural(av.audio, 'recording'));
  if (av.video) parts.push(plural(av.video, 'video'));
  const photos = plural(av.photos || 0, 'photo');
  if (st.speech && st.labels) return `${parts.join(' and ')} could be searched by what's said, and ${photos} by what's in them.`;
  if (st.speech) return `${parts.join(' and ')} could be searched by what's said.`;
  return `${photos} could be searched by what's in them.`;
}

function avFromHome(home) {
  const shelves = (home && home.shelves) || [];
  const sum = (ids) => shelves.filter((s) => ids.includes(s.id)).reduce((n, s) => n + (s.count || 0), 0);
  return { audio: sum(['recordings', 'music', 'audio']), video: sum(['screen-recordings', 'videos', 'video']), photos: sum(['photos', 'screenshots', 'images']) };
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
      av = { audio: n(['audio', 'recordings']), video: n(['videos', 'video']), photos: n(['photos', 'image', 'images']) };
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
    const host = b.host === 'this site' ? 'this site' : `${b.host} (fixed, verified versions)`;
    const speech = st.model ? isSpeech(st.model) : st.speech;       // a download in progress or stopped shows its own icon
    const icon = h('span', { class: ['card-icon', 'kind-tile', speech ? 'k-audio' : 'k-photo'], 'aria-hidden': 'true' }, dom.icon(speech ? 'waveform' : 'photo'));
    if (st.mode === 'offer') {
      put(card, icon, h('div', { class: 'card-main' },
        h('p', { class: 'card-title' }, cardText(st, av)),
        h('p', { class: 'card-text' }, `One-time download${st.bytes ? `: ${F.bytes(st.bytes)}` : ''} from ${host}. After that, everything stays offline.`)),
      h('div', { class: 'card-actions' },
        h('button', { type: 'button', class: 'btn ghost', onclick: async () => {
          try { await engine.setSettings({ 'helpers.cardDismissed': true }); } catch (e) { if (!quiet(e)) pushToast(store, errorText(e)); }
          card.hidden = true;
          pushToast(store, 'You can download it later in Settings → Helpers.');
        } }, 'Not now'),
        h('button', { type: 'button', class: 'btn primary', 'data-act': 'download', onclick: async (ev) => {
          ev.currentTarget.disabled = true;
          const b = ev.currentTarget;
          try { await startDownload(engine, store, st.ids); } catch (e) { if (!quiet(e)) pushToast(store, errorText(e)); b.disabled = false; }
        } }, downloadLabel(st.bytes, F))));
      return;
    }
    const m = st.model;
    const text = stateText(m, F);
    const bar = progressBar(h, `${m.label} download`);
    const p = progressOf(m);
    bar.set(p ? p.frac : null);
    put(card, icon, h('div', { class: 'card-main' },
      h('p', { class: 'card-title' }, st.mode === 'failed' ? `${m.label}: download stopped` : `Getting ${m.label.toLowerCase()}`),
      st.mode === 'failed' ? null : bar,
      h('p', { class: ['card-text', st.mode === 'failed' && 'is-error'], role: 'status' }, text)),
    h('div', { class: 'card-actions' }, st.mode === 'failed'
      ? h('button', { type: 'button', class: 'btn primary', onclick: async () => { try { await startDownload(engine, store, st.ids); } catch (e) { if (!quiet(e)) pushToast(store, errorText(e)); } } }, 'Try again')
      : h('button', { type: 'button', class: 'btn', onclick: async () => { try { for (const x of withStarting(store.get('models')).filter((y) => y && y.bundle && ACTIVE.includes(y.state))) await cancelModel(engine, x.id); } catch (e) { if (!quiet(e)) pushToast(store, errorText(e)); } } }, 'Cancel')));
  };
  const offs = ['roots', 'models', 'settings', 'q'].map((k) => store.on(k, renderCard));
  offs.push(onStarting(renderCard), store.on('libraryTick', refreshAv), store.on('roots', refreshAv), store.on('home', () => { if (!av) av = avFromHome(store.get('home')); renderCard(); }));
  if ((store.get('roots') || []).length) loadAv();

  // ---------------------------------------------------------------- the 'helpers' sheet
  const offSheet = bindSheet(ctx, 'helpers', root, () => {
    const frame = kitSheet(ctx, { name: 'helpers', title: 'Helpers', subtitle: 'They let Sift find more. Everything runs on this device.', size: 'md', className: 'helpers-sheet' });
    const ul = h('ul', { class: 'model-list' });
    const render = () => renderModelList(ctx, ul, store.get('models') || []);
    render();
    const offA = store.on('models', render);
    const offB = onStarting(render);
    const off = () => { offA(); offB(); };
    put(frame.body, ul, h('p', { class: 'muted helpers-note' }, dom.icon('lock'), 'Each download is a fixed version, checked before use. After that, Sift works offline.'));
    put(frame.foot, h('span'), h('div', { class: 'sheet-actions' }, h('button', { type: 'button', class: 'btn primary', onclick: () => store.set({ sheet: null }) }, 'Done')));
    return { frame, cleanup: off };
  });

  renderCard();
  return () => { offs.forEach((f) => f()); offSheet(); clearTimeout(avTimer); card.remove(); dom.clear(root); };
}
