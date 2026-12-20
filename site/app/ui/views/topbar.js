// View 'topbar' (docs/SPEC.md §3.1, §3.2, §3.9 status pill, §3.10). Owner: P11.
// [◆ Sift] [search field: pills + input … ⌘K] [status pill + lock] [⚙]
// Sets store q/pills/text (through the search controller), back/forward. Keys: ⌘K and / focus the field,
// ⌘[ / ⌘] move through the in-app back stack. Esc inside the field is the input's own keydown (§3.10).

import { controller } from './preview/_search.js';
import { SCOPES } from './preview/_query.js';
import { place, filetypes, constants, act } from './preview/_common.js';
import { isMac } from '../keys.js';
import { waitingOnModel, helperWord } from '../waiting.js';

export const KEYS = [
  { combo: 'Mod+K', scope: 'global', label: 'Focus search' },
  { combo: '/', scope: 'global', label: 'Focus search' },
  { combo: 'Mod+[', scope: 'global', label: 'Back' },
  { combo: 'Mod+]', scope: 'global', label: 'Forward' },
];

export const PLACEHOLDER = 'Search inside your files — try "wifi password" or "invoice march"';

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
const HEAVY = new Set(['ocr', 'speech', 'video', 'labels']);
const PAUSE_REASONS = {
  user: 'Paused by you', lowpower: 'Paused: Low Power Mode', battery: 'Paused: battery below 20%',
  thermal: 'Paused: Mac too hot', disk: 'Paused: disk nearly full',
};

function left(st) { return st ? (st.queued || 0) + (st.running || 0) : 0; }

/**
 * Status pill (§3.9): {text, tone:'ok'|'busy'|'warn'|'idle', title}. ≤ 28 characters.
 * `upToDateAt` = time (ms) the queue last became idle; "Up to date" shows for 10 s, then only the lock icon.
 * Work blocked on a model that is not downloaded is neither "reading" nor done: the pill says a download is needed
 * (or that the helper is being fetched, when `models` shows it downloading).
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
  const busy = STAGE_ORDER.filter((s) => left(stages[s]) > 0);
  if (busy.length) {
    const cur = queue.current && queue.current.lane && stages[queue.current.lane] && left(stages[queue.current.lane]) > 0 ? queue.current.lane : busy[0];
    const heavy = busy.filter((s) => HEAVY.has(s));
    if (engineKind === 'web' && heavy.length) {
      const etaSec = heavy.reduce((m, s) => Math.max(m, (stages[s] && stages[s].etaSec) || 0), 0);
      if (etaSec > 0) return { text: `Keep this tab open · ${fmt.eta(etaSec).replace(' ', '')}`, tone: 'busy', title: 'Work continues while the tab is hidden; closing it stops work' };
    }
    const n = left(stages[cur]);
    const word = STAGE_WORDS[cur] || 'files';
    const txt = `Reading ${word} · ${fmt.count(n)} left`;
    return { text: txt.length > 28 ? `Reading · ${fmt.count(n)} left` : txt, tone: 'busy', title: `Sift is reading ${word}` };
  }
  if (offline) return { text: `${offline} ${offline === 1 ? 'drive' : 'drives'} not connected`, tone: 'warn', title: 'Files stay searchable; previews need the drive' };
  const waiting = Object.entries(waitingOnModel(queue));
  if (waiting.length) {
    const getting = waiting.find(([, id]) => (models || []).some((m) => m && m.id === id && ['downloading', 'verifying', 'preparing'].includes(m.state)));
    if (getting) return { text: `Getting the ${helperWord(getting[0])} helper`, tone: 'busy', title: 'Downloading an optional helper; Sift reads the waiting files after that' };
    const words = [...new Set(waiting.map(([st]) => helperWord(st)))].join(' and ');
    return { text: 'Up to date · download needed', tone: 'idle', title: `Some files need the ${words} helper, a one-time download. Open Activity to get it.` };
  }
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

export function mount(ctx) {
  const { dom, keys, store, engine, fmt } = ctx;
  const { h, icon } = dom;
  const root = dom.slot('topbar');
  const ctl = controller(ctx);
  const kind = (engine.info && engine.info.engine) || 'mac';
  store.set({ sort: (store.get('settings') || {})['ui.sort'] === 'newest' ? 'newest' : 'relevance' });

  filetypes().then((ft) => { if (ft) ctl.setTypeAliases(ft.typeAliases || {}); });
  constants().then((c) => {
    if (!c) return;
    const t = c.typing || {};
    ctl.setTiming({ debounceMs: t.debounceMs ?? 120, settleMs: t.settleMs ?? 600, liveRefreshMs: t.liveRefreshMs ?? 5000,
      pageSize: (c.search && c.search.pageSize) || 50, maxRows: (c.search && c.search.maxRows) || 1000, gridShare: (c.ui && c.ui.gridShare) || 0.8 });
  });

  // ------------------------------------------------------------------ DOM
  const brand = h('button', { type: 'button', class: 'tb-brand', title: 'Home', 'aria-label': 'Sift: go to Home' },
    h('span', { class: 'tb-diamond', 'aria-hidden': 'true' }), h('span', { class: 'tb-name' }, 'Sift'));
  const pillsEl = h('span', { class: 'tb-pills', role: 'list', 'aria-label': 'Filters' });
  const input = h('input', {
    type: 'search', class: 'tb-input', id: 'search-input', placeholder: PLACEHOLDER, autocomplete: 'off', spellcheck: 'false',
    'aria-label': 'Search', 'aria-controls': 'results-list', enterkeyhint: 'search',
  });
  // the hint names the key keys.js actually binds (Mod = ⌘ on macOS, Ctrl elsewhere); no user-agent checks here (§3)
  const kbd = h('kbd', { class: 'tb-kbd', 'aria-hidden': 'true' }, isMac ? '⌘K' : 'Ctrl K');
  const field = h('div', { class: 'tb-field', role: 'search' }, icon('search', { class: 'tb-search-icon' }), pillsEl, input, kbd);
  const statusDot = h('span', { class: 'tb-dot', 'aria-hidden': 'true' });
  const statusText = h('span', { class: 'tb-status-text' });
  const status = h('button', { type: 'button', class: 'tb-status', id: 'status-pill', 'aria-label': 'Activity' }, statusDot, statusText);
  const lock = h('span', { class: 'tb-lock', role: 'img', title: kind === 'mac' ? 'On this Mac' : 'In this browser',
    'aria-label': kind === 'mac' ? 'On this Mac' : 'In this browser' }, icon('lock'));
  const gear = h('button', { type: 'button', class: 'tb-gear icon-btn', title: 'Settings', 'aria-label': 'Settings' }, icon('gear'));
  const bar = h('div', { class: 'tb' }, brand, field, h('div', { class: 'tb-right' }, status, lock, gear));
  if (root) { dom.clear(root); root.appendChild(bar); }

  // ------------------------------------------------------------------ pills
  let selectedPill = -1;
  function renderPills() {
    dom.clear(pillsEl);
    const pills = store.get('pills') || [];
    pills.forEach((p, i) => {
      const label = p.key === 'scope' ? (SCOPES[p.value] ? SCOPES[p.value].label : p.label) : (p.label || p.raw);
      const x = h('button', { type: 'button', class: 'qpill-x', tabindex: '-1', 'aria-label': `Remove ${label}` }, '×');
      const el = h('span', {
        class: ['qpill', p.natural && 'natural', p.negated && 'negated', p.key === 'scope' && 'scope', p.provisional && 'provisional', i === selectedPill && 'selected'],
        role: 'listitem', title: p.natural ? 'Sift read this as a date' : (p.raw || label), 'data-raw': p.raw || '', 'data-key': p.key || '',
      }, h('button', { type: 'button', class: 'qpill-label', tabindex: '-1', 'aria-haspopup': 'menu' }, label), x);
      el.querySelector('.qpill-label').addEventListener('click', (ev) => {
        ev.stopPropagation();
        store.set({ popover: { kind: 'pill', anchor: el.getBoundingClientRect(), args: { index: i } } });
      });
      x.addEventListener('click', (ev) => { ev.stopPropagation(); selectedPill = -1; ctl.removePill(i); input.focus(); });
      pillsEl.appendChild(el);
    });
    field.classList.toggle('has-pills', pills.length > 0);
    input.placeholder = pills.length ? '' : PLACEHOLDER;
  }

  function syncInput() {
    const t = store.get('text') || '';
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
    ctl.input(input.value);
  });
  input.addEventListener('keydown', (ev) => {
    if (ev.isComposing) return;
    if (ev.key === 'Enter') {
      ev.preventDefault();
      ctl.input(input.value);
      ctl.submit();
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
      items.push(h('button', { type: 'button', role: 'menuitemradio', 'aria-checked': String(on), class: on ? 'on' : null, onclick: () => {
        store.set({ popover: null });
        if (!on) ctl.replacePill(i, alt.raw, alt.label);
      } }, alt.label));
    }
    if (pill.key !== 'scope' && !pill.natural && pill.raw) {
      const neg = pill.raw.startsWith('-');
      items.push(h('button', { type: 'button', role: 'menuitem', onclick: () => {
        store.set({ popover: null });
        ctl.replacePill(i, neg ? pill.raw.slice(1) : '-' + pill.raw);
      } }, neg ? 'Include instead' : 'Exclude these'));
    }
    if (pill.key === 'scope') {
      for (const [k, s] of Object.entries(SCOPES)) {
        const on = k === pill.value;
        items.push(h('button', { type: 'button', role: 'menuitemradio', 'aria-checked': String(on), class: on ? 'on' : null, onclick: () => {
          store.set({ popover: null });
          if (!on) ctl.setScope(k);
        } }, s.label));
      }
    }
    items.push(h('div', { class: 'p11-menu-sep', role: 'separator' }));
    items.push(h('button', { type: 'button', role: 'menuitem', class: 'danger', onclick: () => { store.set({ popover: null }); ctl.removePill(i); input.focus(); } }, 'Remove'));
    pop = h('div', { class: 'p11-menu p11-pop', role: 'menu', 'aria-label': `Filter ${pill.label || pill.raw}` }, items);
    pop.addEventListener('keydown', (ev) => {
      const btns = [...pop.querySelectorAll('button')];
      const k = btns.indexOf(document.activeElement);
      if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
        ev.preventDefault();
        const j = ev.key === 'ArrowDown' ? (k + 1) % btns.length : (k - 1 + btns.length) % btns.length;
        btns[j].focus();
      }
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
    status.title = s.title;
    status.setAttribute('aria-label', s.text ? `Activity: ${s.text}` : 'Activity: up to date');
    status.className = `tb-status tone-${s.tone}${s.text ? '' : ' quiet'}`;
    clearTimeout(statusTimer);
    if (s.tone === 'ok') statusTimer = setTimeout(renderStatus, 10050);
  }

  // ------------------------------------------------------------------ store wiring
  const offs = [
    store.on('pills', renderPills),
    store.on('text', syncInput),
    store.on('q', () => { if (!store.get('q')) { syncInput(); renderPills(); } }),
    store.on('popover', renderPop),
    store.on('queue', renderStatus),
    store.on('roots', renderStatus),
    store.on('models', renderStatus),
  ];
  renderPills();
  syncInput();
  renderStatus();

  // ------------------------------------------------------------------ keys
  const focusField = () => { input.focus(); input.select(); return true; };
  const off = [
    keys.register('Mod+K', focusField, { scope: 'global', label: 'Focus search', owner: 'P11' }),
    keys.register('/', focusField, { scope: 'global', label: 'Focus search', owner: 'P11' }),
    keys.register('Mod+[', () => { ctl.back(); return true; }, { scope: 'global', label: 'Back', owner: 'P11' }),
    keys.register('Mod+]', () => { ctl.forward(); return true; }, { scope: 'global', label: 'Forward', owner: 'P11' }),
  ];

  // first paint: focus the field (the window opens on search)
  if (!store.get('sheet')) setTimeout(() => { if (document.activeElement === document.body) input.focus(); }, 0);

  return () => {
    off.forEach((f) => f()); offs.forEach((f) => f());
    document.removeEventListener('mousedown', onDocDown, true);
    clearTimeout(statusTimer);
    closePop();
    if (root) dom.clear(root);
  };
}
