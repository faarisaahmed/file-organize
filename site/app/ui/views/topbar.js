// View 'topbar': the toolbar (docs/V2-PLAN.md §3.5.3; docs/SPEC.md §3.1, §3.2, §3.10). Owner: W2-SEARCH (was P11).
// [app icon + Sift, only while the sidebar is hidden] [‹ ›] [search field: pills + input … ⌘K] [status] [⚙ | ⋯ on a phone]
// Sets store q/pills/text through the search controller. Keys: ⌘K opens the suggestion palette (views/suggest.js) in
// the field, / only focuses it, ⌘[ / ⌘] walk the search history (as the arrows and the browser's Back/Forward do).
// Esc inside the field is the input's own keydown (§3.10); while the palette is open suggest.js gets the keys first.
// Text that starts with '>' is a command for the palette, never a search.

import { savedSort } from '../../engine/contract.js';
import { controller } from './preview/_search.js';
import { SCOPES } from './preview/_query.js';
import { place, menu, filetypes, constants, act } from './preview/_common.js';
import { isMac } from '../keys.js';
import { waitingOnModel, helperWord } from '../waiting.js';
import { SAVER, THIS_COMPUTER, TOO_HOT } from '../words.js';
import { questionOf } from './skips.js';

export const KEYS = [
  { combo: 'Mod+K', scope: 'global', label: 'Focus search' },
  { combo: '/', scope: 'global', label: 'Focus search' },
  { combo: 'Mod+[', scope: 'global', label: 'Back' },
  { combo: 'Mod+]', scope: 'global', label: 'Forward' },
];

export const PLACEHOLDER = 'Search inside your files';
const PLACEHOLDER_MS = 6000;
const MARK_URL = new URL('../../icons/icon.svg', import.meta.url).href;

/**
 * Placeholders in turn: up to three searches that find something in the user's own library, else the plain one. The
 * sample library (?demo) suggests all of its example searches (engine.info.examples).
 */
export function placeholders(home, samples = null) {
  if (samples && samples.length) return samples.map((q) => `Try ${q}`);
  const list = ((home && home.examples) || []).filter((e) => e && e.query).slice(0, 3).map((e) => `Try ${e.query}`);
  return list.length ? [PLACEHOLDER, ...list] : [PLACEHOLDER];
}

const TYPE_ALTS = [
  ['Photos', 'type:photos'], ['Videos', 'type:videos'], ['Audio', 'type:audio'], ['Documents', 'type:documents'],
  ['PDFs', 'type:pdf'], ['Code', 'type:code'], ['Archives', 'type:archives'],
];
const DATE_ALTS = [['Today', 'today'], ['This week', 'this-week'], ['This month', 'this-month'], ['This year', 'this-year'], ['Last year', 'last-year']];
const SIZE_ALTS = [['Over 10 MB', 'size:>10mb'], ['Over 100 MB', 'size:>100mb'], ['Over 1 GB', 'size:>1gb'], ['Under 1 MB', 'size:<1mb']];

/** Alternatives offered by a pill's popover (§3.2): [{label, raw}]. */
export function pillAlternatives(pill) {
  if (!pill) return [];
  if (pill.key === 'type' || pill.key === 'kind') return TYPE_ALTS.map(([label, raw]) => ({ label, raw }));
  if (pill.key === 'date') return DATE_ALTS.map(([label, v]) => ({ label, raw: `date:${v}` }));
  if (pill.key === 'modified') return DATE_ALTS.map(([label, v]) => ({ label: `Modified ${label.toLowerCase()}`, raw: `modified:${v}` }));
  if (pill.key === 'size') return SIZE_ALTS.map(([label, raw]) => ({ label, raw }));
  return [];
}

const STAGE_WORDS = { text: 'documents', ocr: 'photos', labels: 'photos', speech: 'recordings', video: 'videos', meta: 'files', hash: 'files' };
const STAGE_ORDER = ['text', 'ocr', 'speech', 'video', 'labels', 'meta', 'hash'];
const LAST_STAGE = 'embed';            // meaning vectors: the browser's last, light stage; everything is read by then
const HEAVY = new Set(['ocr', 'speech', 'video', 'labels']);
const PAUSE_REASONS = {
  user: 'Paused by you', get lowpower() { return `Paused: ${SAVER}`; }, battery: 'Paused: battery below 20%',
  get thermal() { return `Paused: ${TOO_HOT}`; }, disk: 'Paused: disk nearly full',
};

function left(st) { return st ? (st.queued || 0) + (st.running || 0) : 0; }

/**
 * Status pill (§3.9): {text, tone:'ok'|'busy'|'warn'|'idle', title}. ≤ 28 characters.
 * `upToDateAt` = time (ms) the queue last became idle; "Up to date" shows for 10 s, then only the lock icon.
 * Work blocked on a model is not "reading". It is mentioned only while that helper is on its way; a helper nobody
 * asked for is an offer for Home, not a status (V2-PLAN D1).
 */
export function statusPill(queue, roots, engineKind, fmt, nowMs = Date.now(), upToDateAt = 0, models = null) {
  const offline = (roots || []).filter((r) => r.state === 'offline').length;
  if (queue && queue.paused) return { text: 'Paused', tone: 'warn', title: PAUSE_REASONS[queue.pauseReason] || 'Paused' };
  const scanning = (queue && queue.scanning) || [];
  if (scanning.length) {
    const found = scanning.reduce((s, x) => s + (x.found || 0), 0);
    return { text: `Finding files… ${fmt.count(found)}`, tone: 'busy', title: 'Looking for files in your folders' };
  }
  const stages = (queue && (queue.stages || queue.lanes)) || {};
  // a stage this list does not know still counts as work, as it does for the progress line
  const order = [...STAGE_ORDER, ...Object.keys(stages).filter((s) => s !== LAST_STAGE && !STAGE_ORDER.includes(s)), LAST_STAGE];
  const busy = order.filter((s) => left(stages[s]) > 0);
  if (busy.length) {
    const cur = queue.current && queue.current.lane && stages[queue.current.lane] && left(stages[queue.current.lane]) > 0 ? queue.current.lane : busy[0];
    const heavy = busy.filter((s) => HEAVY.has(s));
    if (engineKind === 'web' && heavy.length) {
      const etaSec = heavy.reduce((m, s) => Math.max(m, (stages[s] && stages[s].etaSec) || 0), 0);
      if (etaSec > 0) return { text: `Keep this tab open · ${fmt.eta(etaSec).replace(' ', '')}`, tone: 'busy', title: 'Work continues while the tab is hidden; closing it stops work' };
    }
    const n = left(stages[cur]);
    if (cur === LAST_STAGE) return { text: `Finishing up · ${fmt.count(n)} left`, tone: 'busy', title: 'Sift is getting ready to find files by meaning too' };
    const word = STAGE_WORDS[cur] || 'files';
    const txt = `Reading ${word} · ${fmt.count(n)} left`;
    return { text: txt.length > 28 ? `Reading · ${fmt.count(n)} left` : txt, tone: 'busy', title: `Sift is reading ${word}` };
  }
  if (offline) return { text: `${offline} ${offline === 1 ? 'drive' : 'drives'} not connected`, tone: 'warn', title: 'Files stay searchable; previews need the drive' };
  const getting = Object.entries(waitingOnModel(queue, models))
    .find(([, id]) => (models || []).some((m) => m && m.id === id && ['downloading', 'verifying', 'preparing'].includes(m.state)));
  if (getting) return { text: `Getting the ${helperWord(getting[0])} helper`, tone: 'busy', title: 'Sift reads the waiting files after that' };
  if ((roots || []).some((r) => questionOf(r) === 'large_folder')) return { text: 'Waiting for your OK', tone: 'warn', title: 'Sift waits before it reads a very large folder' };
  const failed = (queue && queue.failed) || 0;
  if (failed) return { text: `Up to date · ${fmt.count(failed)} couldn't be read`, tone: 'idle', title: 'Open Activity to see why' };
  if (nowMs - upToDateAt < 10000) return { text: 'Up to date', tone: 'ok', title: 'Everything is searchable' };
  return { text: '', tone: 'idle', title: 'Up to date' };
}

function queueBusy(queue) {
  if (!queue) return false;
  if ((queue.scanning || []).length) return true;
  const stages = queue.stages || queue.lanes || {};
  return Object.values(stages).some((s) => left(s) > 0);
}

function queueLeft(queue) {
  const stages = (queue && (queue.stages || queue.lanes)) || {};
  return Object.values(stages).reduce((n, s) => n + left(s), 0);
}

/**
 * How far the reading is, as a value that only grows until the work is done (§3.5.3 progress line).
 * `prev` = the last state ({peak, value}) or null; returns the next one, or null when nothing is left to do.
 */
export function progressState(prev, queue) {
  if (!queueBusy(queue)) return null;
  const n = queueLeft(queue);
  const peak = Math.max(prev ? prev.peak : 0, n);
  const done = peak > 0 ? 1 - n / peak : 0;
  // finding files: the amount of work is not known yet, so the line only starts
  const value = (queue.scanning || []).length ? Math.min(done, 0.1) : done;
  return { peak, value: Math.min(0.99, Math.max(prev ? prev.value : 0.03, value)) };
}

export function mount(ctx) {
  const { dom, keys, store, engine, fmt } = ctx;
  const { h, icon } = dom;
  const root = dom.slot('topbar');
  const ctl = controller(ctx);
  const kind = (engine.info && engine.info.engine) || 'mac';
  store.set({ sort: savedSort((store.get('settings') || {})['ui.sort']) });

  filetypes().then((ft) => { if (ft) ctl.setTypeAliases(ft.typeAliases || {}); });
  constants().then((c) => {
    if (!c) return;
    const t = c.typing || {};
    ctl.setTiming({ debounceMs: t.debounceMs ?? 120, settleMs: t.settleMs ?? 600, liveRefreshMs: t.liveRefreshMs ?? 5000,
      pageSize: (c.search && c.search.pageSize) || 50, maxRows: (c.search && c.search.maxRows) || 1000, gridShare: (c.ui && c.ui.gridShare) || 0.8 });
  });

  // ------------------------------------------------------------------ DOM
  const brand = h('button', { type: 'button', class: 'tb-brand', title: 'Home', 'aria-label': 'Sift: go to Home' },
    h('img', { class: 'tb-mark app-mark cont', src: MARK_URL, alt: '', width: '20', height: '20', draggable: 'false' }), h('span', { class: 'tb-name' }, 'Sift'));
  const pillsEl = h('span', { class: 'tb-pills', role: 'list', 'aria-label': 'Filters' });
  const input = h('input', {
    type: 'search', class: 'tb-input', id: 'search-input', placeholder: PLACEHOLDER, autocomplete: 'off', spellcheck: 'false',
    'aria-label': 'Search', 'aria-controls': 'results-list', enterkeyhint: 'search',
  });
  // the hint names the key keys.js actually binds (Mod = ⌘ on macOS, Ctrl elsewhere); no user-agent checks here (§3)
  const mod = isMac ? '⌘' : 'Ctrl+';
  const kbd = h('kbd', { class: 'kbd tb-kbd', 'aria-hidden': 'true' }, isMac ? '⌘K' : 'Ctrl K');
  const field = h('div', { class: 'tb-field', role: 'search' }, icon('search', { class: 'tb-search-icon' }), pillsEl, input, kbd);
  const back = h('button', { type: 'button', class: 'icon-btn tb-back', title: `Back (${mod}[)`, 'aria-label': 'Back', disabled: true }, icon('chevron-left'));
  const fwd = h('button', { type: 'button', class: 'icon-btn tb-forward', title: `Forward (${mod}])`, 'aria-label': 'Forward', disabled: true }, icon('chevron-right'));
  const statusDot = h('span', { class: 'tb-dot', 'aria-hidden': 'true' });
  const where = kind === 'mac' ? `on ${THIS_COMPUTER}` : 'in this browser';
  const statusLock = h('span', { class: 'tb-status-lock', 'aria-hidden': 'true' }, icon('lock'));
  const statusText = h('span', { class: 'tb-status-text' });
  const status = h('button', { type: 'button', class: 'tb-status', id: 'status-pill', 'aria-label': 'Activity' }, statusDot, statusLock, statusText);
  const gear = h('button', { type: 'button', class: 'tb-gear icon-btn', title: `Settings (${mod},)`, 'aria-label': 'Settings' }, icon('gear'));
  const more = h('button', { type: 'button', class: 'tb-more icon-btn', title: 'More', 'aria-label': 'More', 'aria-haspopup': 'menu' }, icon('more'));
  // the sample library (?demo) says so, and leads to the real app; on a phone the way out is in the ⋯ menu
  const demo = Boolean(engine.info && engine.info.demo);
  const REAL_APP = './';
  const demoName = h('span', { class: 'tb-demo-name' }, 'Sample library ·');
  const demoChip = demo ? h('a', { class: 'chip tb-demo', href: REAL_APP, title: 'These are made-up files, nothing from your computer. Open Sift with your own folders.' },
    demoName, h('span', { class: 'link' }, 'Use my own files')) : null;
  const fits = demo ? [globalThis.matchMedia('(min-width: 1200px)'), globalThis.matchMedia('(min-width: 760px)')] : [];
  const fitDemo = () => { demoName.hidden = !fits[0].matches; demoChip.hidden = !fits[1].matches; };
  if (demo) { fitDemo(); fits.forEach((m) => m.addEventListener('change', fitDemo)); }
  const bar = h('div', { class: 'tb' }, h('div', { class: 'tb-left' }, brand, h('div', { class: 'tb-nav' }, back, fwd)), field,
    h('div', { class: 'tb-right' }, demoChip, status, gear, more));
  if (root) { dom.clear(root); root.appendChild(bar); }
  // reading progress along the toolbar's bottom edge
  const toolbar = root && root.closest('.app-toolbar');
  const lineFill = h('span', { class: 'tb-progress-fill' });
  const line = h('div', { class: 'tb-progress', role: 'progressbar', 'aria-label': 'Reading your files', 'aria-valuemin': '0', 'aria-valuemax': '100', hidden: true }, lineFill);
  if (toolbar) toolbar.appendChild(line);

  // ------------------------------------------------------------------ pills
  let selectedPill = -1;
  function renderPills() {
    dom.clear(pillsEl);
    const pills = store.get('pills') || [];
    pills.forEach((p, i) => {
      const label = p.key === 'scope' ? (SCOPES[p.value] ? SCOPES[p.value].label : p.label) : (p.label || p.raw);
      const x = h('button', { type: 'button', class: 'qpill-x', tabindex: '-1', 'aria-label': `Remove ${label}` }, icon('x'));
      const el = h('span', {
        class: ['qpill', p.natural && 'natural', p.negated && 'negated', p.key === 'scope' && 'scope', p.provisional && 'provisional', i === selectedPill && 'selected'],
        role: 'listitem', title: p.natural ? `Sift read “${p.raw}” as a filter. Remove it to search for the words.` : (p.raw || label), 'data-raw': p.raw || '', 'data-key': p.key || '',
      }, h('button', { type: 'button', class: 'qpill-label', tabindex: '-1', 'aria-haspopup': 'menu' }, label), x);
      el.querySelector('.qpill-label').addEventListener('click', (ev) => {
        ev.stopPropagation();
        store.set({ popover: { kind: 'pill', anchor: el.getBoundingClientRect(), args: { index: i } } });
      });
      x.addEventListener('click', (ev) => { ev.stopPropagation(); selectedPill = -1; ctl.removePill(i); input.focus(); });
      pillsEl.appendChild(el);
    });
    field.classList.toggle('has-pills', pills.length > 0);
    showPlaceholder();
  }

  // one of the user's own examples at a time; a new one only while nobody reads or types in the field
  let phAt = 0;
  function showPlaceholder() {
    const list = placeholders(store.get('home'), demo ? engine.info.examples : null);
    phAt %= list.length;
    input.placeholder = (store.get('pills') || []).length ? '' : list[phAt];
  }
  const still = globalThis.matchMedia && globalThis.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const phTimer = still ? null : setInterval(() => {
    if (document.hidden || input.value || store.get('palette') || (store.get('pills') || []).length) return;
    phAt += 1;
    showPlaceholder();
  }, PLACEHOLDER_MS);

  const isCommand = () => input.value.trimStart().startsWith('>');
  function syncInput() {
    const t = store.get('text') || '';
    if (isCommand() && store.get('palette')) return;        // a command being typed is not the search text
    if (input.value !== t) {
      const atEnd = document.activeElement === input && input.selectionStart === input.value.length;
      input.value = t;
      if (atEnd || document.activeElement === input) input.setSelectionRange(t.length, t.length);
    }
  }

  // ------------------------------------------------------------------ input behaviour (§3.2)
  input.addEventListener('input', () => {
    selectedPill = -1;
    renderPills();
    if (isCommand()) return;                                 // suggest.js lists the actions
    ctl.input(input.value);
  });
  input.addEventListener('keydown', (ev) => {
    if (ev.isComposing) return;
    if (ev.key === 'Enter') {
      ev.preventDefault();
      if (isCommand()) return;
      ctl.input(input.value);
      ctl.submit({ field: true });
      return;
    }
    if (ev.key === 'Backspace' && input.selectionStart === 0 && input.selectionEnd === 0) {
      const pills = store.get('pills') || [];
      if (!pills.length) return;
      ev.preventDefault();
      if (selectedPill === pills.length - 1) { selectedPill = -1; ctl.removePill(pills.length - 1); } else { selectedPill = pills.length - 1; renderPills(); }
      return;
    }
    if (selectedPill >= 0 && ev.key !== 'Backspace') { selectedPill = -1; renderPills(); }
    if (ev.key === 'Escape') {
      // the field's own Esc: clear text, then pills, then blur (§3.10)
      ev.preventDefault(); ev.stopPropagation();
      if (input.value) { input.value = ''; ctl.input(''); return; }
      if ((store.get('pills') || []).length) { store.set({ pills: [], q: '' }); ctl.input(''); renderPills(); return; }
      input.blur();
      return;
    }
    if (ev.key === 'ArrowDown') {
      const r = document.getElementById('view-results');
      const e = new CustomEvent('sift:enter-list', { cancelable: true });
      if (r && !r.dispatchEvent(e)) ev.preventDefault();
      else { ev.preventDefault(); store.set({ palette: true }); }           // no list to enter: the suggestions
      return;
    }
    // → with the caret at the end of the text accepts the first chip (an inline completion, shown on the chip as
    // "→"). Tab is never taken: it moves focus like everywhere else, so leaving the field never adds a filter.
    if (ev.key === 'ArrowRight' && !ev.shiftKey && !ev.altKey && !ev.metaKey && !ev.ctrlKey
      && input.selectionStart === input.value.length && input.selectionEnd === input.value.length
      && (input.value.trim() || (store.get('pills') || []).length)) {
      const c = document.getElementById('view-chips');
      const e = new CustomEvent('sift:accept-chip', { cancelable: true });
      if (c && !c.dispatchEvent(e)) ev.preventDefault();
    }
  });
  field.addEventListener('mousedown', (ev) => {
    if (ev.target === field || ev.target === pillsEl) { ev.preventDefault(); input.focus(); }
  });

  brand.addEventListener('click', () => { ctl.goHome(); input.focus(); });
  status.addEventListener('click', () => act(ctx, 'openSheet', 'activity'));
  gear.addEventListener('click', () => act(ctx, 'openSheet', 'settings'));
  back.addEventListener('click', () => ctl.back());
  fwd.addEventListener('click', () => ctl.forward());
  more.addEventListener('click', () => menu(more, [
    { label: 'Back', icon: 'chevron-left', disabled: !(store.get('back') || []).length, run: () => ctl.back() },
    { label: 'Forward', icon: 'chevron-right', disabled: !(store.get('forward') || []).length, run: () => ctl.forward() },
    'sep',
    { label: 'Activity', icon: 'clock', run: () => act(ctx, 'openSheet', 'activity') },
    { label: 'Settings', icon: 'gear', run: () => act(ctx, 'openSheet', 'settings') },
    { label: 'Shortcuts', icon: 'info', run: () => act(ctx, 'openSheet', 'shortcuts') },
    ...(demo ? ['sep', { label: 'Use my own files', icon: 'folder-plus', run: () => globalThis.location.assign(REAL_APP) }] : []),
  ], { label: 'More', alignRight: true }));
  function renderNav() {
    back.disabled = !(store.get('back') || []).length;
    fwd.disabled = !(store.get('forward') || []).length;
  }

  // ------------------------------------------------------------------ pill popover (store.popover kind 'pill')
  let pop = null;
  function closePop() { if (pop) { pop.remove(); pop = null; } }
  function renderPop() {
    closePop();
    const p = store.get('popover');
    if (!p || p.kind !== 'pill') return;
    const i = p.args && p.args.index;
    const pill = (store.get('pills') || [])[i];
    if (!pill) return;
    const items = [];
    for (const alt of pillAlternatives(pill)) {
      const on = alt.raw === pill.raw;
      items.push(h('button', { type: 'button', role: 'menuitemradio', 'aria-checked': String(on), class: ['menu-item', on && 'on'], onclick: () => {
        store.set({ popover: null });
        if (!on) ctl.replacePill(i, alt.raw, alt.label);
      } }, alt.label));
    }
    if (pill.key !== 'scope' && !pill.natural && pill.raw) {
      const neg = pill.raw.startsWith('-');
      items.push(h('button', { type: 'button', role: 'menuitem', class: 'menu-item', onclick: () => {
        store.set({ popover: null });
        ctl.replacePill(i, neg ? pill.raw.slice(1) : '-' + pill.raw);
      } }, neg ? 'Include instead' : 'Exclude these'));
    }
    if (pill.key === 'scope') {
      for (const [k, s] of Object.entries(SCOPES)) {
        const on = k === pill.value;
        items.push(h('button', { type: 'button', role: 'menuitemradio', 'aria-checked': String(on), class: ['menu-item', on && 'on'], onclick: () => {
          store.set({ popover: null });
          if (!on) ctl.setScope(k);
        } }, s.label));
      }
    }
    items.push(h('div', { class: 'menu-sep', role: 'separator' }));
    items.push(h('button', { type: 'button', role: 'menuitem', class: 'menu-item danger', onclick: () => { store.set({ popover: null }); ctl.removePill(i); input.focus(); } }, 'Remove'));
    pop = h('div', { class: 'menu p11-pop tb-pillmenu', role: 'menu', 'aria-label': `Filter ${pill.label || pill.raw}` }, items);
    pop.addEventListener('keydown', (ev) => {
      const btns = [...pop.querySelectorAll('button')];
      const k = btns.indexOf(document.activeElement);
      if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
        ev.preventDefault();
        const j = ev.key === 'ArrowDown' ? (k + 1) % btns.length : (k - 1 + btns.length) % btns.length;
        btns[j].focus();
      } else if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); store.set({ popover: null }); input.focus(); }
    });
    document.body.appendChild(pop);
    place(pop, p.anchor);
    const first = pop.querySelector('button');
    if (first) first.focus();
  }
  const onDocDown = (ev) => {
    const p = store.get('popover');
    if (p && p.kind === 'pill' && pop && !pop.contains(ev.target)) store.set({ popover: null });
  };
  document.addEventListener('mousedown', onDocDown, true);

  // ------------------------------------------------------------------ status pill
  let upToDateAt = 0;
  let wasBusy = queueBusy(store.get('queue'));
  let statusTimer = null;
  function renderStatus() {
    const queue = store.get('queue');
    const busy = queueBusy(queue);
    if (wasBusy && !busy) upToDateAt = Date.now();
    wasBusy = busy;
    const s = statusPill(queue, store.get('roots'), kind, fmt, Date.now(), upToDateAt, store.get('models'));
    statusText.textContent = s.text;
    const idle = s.tone === 'idle' || s.tone === 'ok';
    status.title = idle ? `${s.title}. Everything stays ${where}.` : s.title;
    status.setAttribute('aria-label', s.text ? `Activity: ${s.text}` : 'Activity: up to date');
    status.className = `tb-status tone-${s.tone}${s.text ? '' : ' quiet'}${idle ? ' private' : ''}`;
    clearTimeout(statusTimer);
    if (s.tone === 'ok') statusTimer = setTimeout(renderStatus, 10050);
    renderProgress(queue);
  }

  let progress = null;
  let lineTimer = null;
  function setLine(v) {
    lineFill.style.transform = `scaleX(${v.toFixed(4)})`;
    line.setAttribute('aria-valuenow', String(Math.round(v * 100)));
  }
  function renderProgress(queue) {
    const next = progressState(progress, queue);
    if (next) {
      clearTimeout(lineTimer);
      const starting = !progress;
      progress = next;
      line.hidden = false;
      line.classList.remove('done');
      if (starting) lineFill.style.transform = 'scaleX(0)';
      requestAnimationFrame(() => { if (progress) setLine(progress.value); });
      line.classList.toggle('paused', Boolean(queue.paused));
    } else if (progress) {
      progress = null;
      setLine(1);
      line.classList.add('done');                             // fills up, then fades (css)
      lineTimer = setTimeout(() => { line.hidden = true; line.classList.remove('done'); }, 900);
    }
  }

  // ------------------------------------------------------------------ store wiring
  const offs = [
    store.on('pills', renderPills),
    store.on('text', syncInput),
    store.on('q', () => { if (!store.get('q')) { syncInput(); renderPills(); } }),
    store.on('popover', renderPop),
    store.on('back', renderNav), store.on('forward', renderNav), store.on('home', showPlaceholder),
    store.on('palette', (on) => { if (!on) syncInput(); }),  // a command that was not run leaves the search as it was
    store.on('backend', (v) => { if (v === 'gone') ctl.forgetView(); }),
    store.on('queue', renderStatus),
    store.on('roots', renderStatus),
    store.on('models', renderStatus),
  ];
  renderPills();
  syncInput();
  renderStatus();

  // ------------------------------------------------------------------ keys
  const focusField = () => { input.focus(); input.select(); return true; };
  const openPalette = () => { focusField(); store.set({ palette: true }); return true; };
  const off = [
    keys.register('Mod+K', openPalette, { scope: 'global', label: 'Focus search', owner: 'P11' }),
    keys.register('/', focusField, { scope: 'global', label: 'Focus search', owner: 'P11' }),
    keys.register('Mod+[', () => { ctl.back(); return true; }, { scope: 'global', label: 'Back', owner: 'P11' }),
    keys.register('Mod+]', () => { ctl.forward(); return true; }, { scope: 'global', label: 'Forward', owner: 'P11' }),
  ];

  // the search this tab had before a reload; a library without folders starts on Welcome
  ctl.start({ restoreView: (store.get('roots') || []).length > 0 });
  renderNav();

  // first paint: focus the field (the window opens on search)
  if (!store.get('sheet')) setTimeout(() => { if (document.activeElement === document.body) input.focus(); }, 0);

  return () => {
    off.forEach((f) => f()); offs.forEach((f) => f());
    document.removeEventListener('mousedown', onDocDown, true);
    clearTimeout(statusTimer); clearTimeout(lineTimer); clearInterval(phTimer);
    line.remove();
    fits.forEach((m) => m.removeEventListener('change', fitDemo));
    closePop();
    if (root) dom.clear(root);
  };
}
