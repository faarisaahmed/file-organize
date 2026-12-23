// View 'home' (docs/V2-PLAN.md §3.5.11; data: store `home`, `firstRun`, `queue`, kept fresh by ui/homedata.js).
// Owner: W2-FIRSTRUN (was P11). Shown when the query is empty and no result is on screen, top to bottom:
//   1 the first-run card (live counters, one bar per stage, a changing hint) that becomes "All set" with the Try
//     searching examples; later sessions show the examples alone until five searches or dismissal
//   2 story shelves of 120 × 90 cards: Recently added · Names Sift fixed · Screenshots with text · Things you said
//   3 Browse (types and languages) · Saved searches · Tags · Tidy up · Folders
// Every section keeps its element and is rebuilt only when its own data changes, so a library event never makes the
// page flicker or lose its scroll. While files are being read the shelves are stable: a shelf that is shown stays,
// a new one only appears below the ones already there, and cards keep their place (new cards join at the end).

import { applyCapabilities } from '../../engine/contract.js';
import { controller } from './preview/_search.js';
import { thumbBox, fillThumb, act, openFile, invalidateThumbnails, menu, reasonIcon } from './preview/_common.js';
import { seek } from './preview/_media.js';
import { refreshHome, homeReadAt, queueIdle, isScanning, modelsMoving, firstRunStages, firstRunCounts, examplesVisible, searchCount, EXAMPLE_SEARCHES } from '../homedata.js';
import { addSources, addedText, failedText, saidByDemo, sourcesFromInput } from './welcome.js';
import { shownPath } from '../words.js';

export const KEYS = [];

const SHELF_ICON = {
  starred: 'star', favorite: 'star', screenshots: 'photo', screenshot: 'photo', photos: 'photo', photo: 'photo',
  scans: 'pdf', scan: 'pdf', receipts: 'doc', receipt: 'doc', recordings: 'audio', recording: 'audio',
  'screen-recordings': 'video', 'screen-recording': 'video', music: 'audio', code: 'code', documents: 'doc',
  audio: 'audio', videos: 'video', video: 'video', archives: 'archive', other: 'folder',
};
const DAY = 86400;
const CARDS_MAX = 12;
const STORY_WAIT_MS = 5000;          // while files are being read, the story shelves are looked up at most this often
const HINT_MS = 6000;
const HOME_WAIT_MS = 6000;           // after the folders are listed: the longest wait for a Home read that knows all files
const PLAY_WAIT_MS = 10000;          // "Things you said": how long a card waits for the preview's player

/** Icon for a type or collection: by id, else by its query (`is:screenshot` → photo). */
export function shelfIcon(shelf) {
  const id = String(shelf.id || '').toLowerCase();
  if (SHELF_ICON[id]) return SHELF_ICON[id];
  const m = /^(?:is|type):(\S+)/.exec(shelf.query || '');
  return (m && SHELF_ICON[m[1].toLowerCase()]) || 'filter';
}

/** The v1 rule (first 7 days). Home uses homedata.examplesVisible; kept while tests/web/ui/main-units covers it. */
export function showExamples(home, settings, nowSec = Date.now() / 1000) {
  if (!home || !home.examples || !home.examples.length) return false;
  const s = settings || {};
  if (s['home.examplesDismissed']) return false;
  const first = Number(s['ui.firstRunAt']);
  if (!first) return false;
  return nowSec - first < 7 * DAY;
}

const SECRET = /pass(?:word|code|phrase)s?|\bpin\b|\biban\b|card number|\bcvv\b|\bsecrets?\b|\btoken\b/i;
/** A date or a clock time, as suggested names and titles write them ("2026-11-02", "14.03"). */
const STAMP = /(?<![\p{L}\p{N}])(?:(?:19|20)\d\d-\d\d(?:-\d\d)?|\d{1,2}[.:]\d\d)(?![\p{L}\p{N}])/gu;
/**
 * A line without the secret it carries: Home is on screen when other people look too, so its captions show only the
 * label of a password, a PIN or a card number ("WiFi Password"). A few plain words and a date before the label
 * stay; anything else in front of it could be the secret itself and goes too.
 */
export function maskSecret(text) {
  const s = String(text || '');
  const m = SECRET.exec(s);
  if (!m) return s;
  const before = s.slice(0, m.index);
  const words = before.replace(STAMP, ' ');
  if (!/\d/.test(words) && words.trim().split(/\s+/).length <= 3) return before + m[0];
  return m[0].replace(/^./, (c) => c.toUpperCase());
}
/** The same for a file name: "WiFi Password lighthouse4821.png" → "WiFi Password….png". */
export function maskName(name) {
  const s = String(name || '');
  const ext = (/\.[A-Za-z0-9]{1,8}$/.exec(s) || [''])[0];
  const stem = ext ? s.slice(0, -ext.length) : s;
  const label = maskSecret(stem);
  return label === stem ? s : `${label}…${ext}`;
}

/** The caption of a picture: its first line that reads like words, without secrets (nor a value under its label). */
export function captionLine(text) {
  const lines = String(text || '').split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean)
    .filter((l, i, all) => { const m = i ? SECRET.exec(all[i - 1]) : null; return !m || /[\p{L}\p{N}]/u.test(all[i - 1].slice(m.index + m[0].length)); });
  const letters = (l) => (l.match(/\p{L}/gu) || []).length;
  const best = lines.find((l) => letters(l) >= 6 && /\s/.test(l)) || lines.find((l) => letters(l) >= 3) || '';
  return maskSecret(best).slice(0, 120);
}

/** The first sentence of a transcript, at most ~90 characters. */
export function firstSentence(text) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  const m = /^.{12,}?[.!?](?=\s|$)/.exec(t);
  const s = m && m[0].length <= 90 ? m[0] : t;
  return s.length <= 90 ? s : `${s.slice(0, 88).replace(/\s+\S*$/, '')}…`;
}

/**
 * Which shelves to show. While busy: what is shown stays, and a shelf joins only when none below it is shown yet, so
 * nothing on screen ever moves; when idle: exactly the shelves that have cards.
 * @param {string[]} order @param {Set<string>} shown @param {(id:string)=>boolean} has @param {boolean} busy
 */
export function visibleShelves(order, shown, has, busy) {
  if (!busy) return new Set(order.filter(has));
  const out = new Set(order.filter((id) => shown.has(id)));
  order.forEach((id, i) => { if (!out.has(id) && has(id) && !order.slice(i + 1).some((x) => shown.has(x))) out.add(id); });
  return out;
}

/**
 * The shelves the first index will fill, decided together once every folder is listed (a shelf decided later could
 * only push the ones below it down). null = too early: text in pictures has not been queued yet.
 * @param {object} home @param {{id:string, state:string}[]} stages firstRunStages()
 */
export function comingShelves(home, stages) {
  const state = (id) => (stages.find((s) => s.id === id) || {}).state;
  const reads = (id) => ['run', 'helper', 'done'].includes(state(id));
  if (state('ocr') === 'wait') return null;
  return {
    names: Boolean(home && home.unnamed && home.unnamed.files > 0),
    shots: reads('ocr') && ((home && home.shelves) || []).some((s) => s.query === 'is:screenshot' && s.count > 0),
    said: reads('speech'),
  };
}

/** Card order of a shelf: the given order when idle; while busy the cards already there first, new ones after them. */
export function stableOrder(prev, next, busy, max = CARDS_MAX) {
  if (!busy || !prev.length) return next.slice(0, max);
  const inNext = new Set(next);
  const kept = prev.filter((id) => inNext.has(id));
  const have = new Set(kept);
  return [...kept, ...next.filter((id) => !have.has(id))].slice(0, max);
}

export function mount(ctx) {
  const { dom, store, engine, fmt } = ctx;
  const { h, icon } = dom;
  const root = dom.slot('home');
  const ctl = controller(ctx);
  const caps = () => engine.capabilities || {};
  const reduced = () => Boolean(globalThis.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches);
  const wrap = h('div', { class: 'home' });
  if (root) { dom.clear(root); root.appendChild(wrap); }

  let wasVisible = false;
  let showTimer = null;
  let editing = null;                 // an inline rename is open in this section: do not rebuild it

  const visible = () => !String(store.get('q') || '').trim() && !store.get('result');
  const settings = () => store.get('settings') || {};
  const busy = () => !queueIdle(store.get('queue'), store.get('roots'), store.get('models'));
  const run = (query) => ctl.setQuery(query);
  const preview = (id) => store.set({ previewId: id, selection: new Set([id]) });

  // ------------------------------------------------------------------------------------------ section plumbing
  /** A section whose element stays; set(sig, build) rebuilds its body only when sig changed (null build = hidden). */
  function section(name, title, cls) {
    const actions = h('div', { class: 'home-actions' });
    const body = h('div', { class: 'home-body' });
    const el = h('section', { class: ['home-sec', cls], 'data-section': name, 'aria-label': title, hidden: true },
      h('div', { class: 'home-head' }, h('h2', { class: 'home-title' }, title), actions), body);
    let last = null;
    return {
      el, body, actions,
      set(sig, build) {
        if (editing === name) return;
        const s = build ? JSON.stringify(sig) : null;
        if (s === last) return;
        last = s;
        dom.clear(body); dom.clear(actions);
        el.hidden = !build;
        if (build) { build(body, actions); applyCapabilities(el, caps()); }
      },
      forget() { last = undefined; },
    };
  }

  // ------------------------------------------------------------------------------------------ 1 first run
  const first = (() => {
    const heading = h('h2', { class: 'hf-title', 'aria-live': 'polite' });
    const lede = h('p', { class: 'hf-lede' });
    const close = h('button', { type: 'button', class: 'icon-btn home-x', 'aria-label': 'Hide these examples', title: 'Hide' }, icon('x'));
    const check = h('span', { class: 'hf-check', 'aria-hidden': 'true' }, drawnCheck());
    const mark = h('span', { class: 'hf-pulse', 'aria-hidden': 'true' }, icon('sparkle'));
    const stats = h('dl', { class: 'hf-stats' });
    const bars = h('ul', { class: 'hf-bars' });
    const hint = h('p', { class: 'hf-hint' });
    const tries = h('div', { class: 'home-try-list' });
    const lower = h('div', { class: 'hf-lower' }, bars, hint, tries);
    const el = h('section', { class: 'home-first card cont', hidden: true },
      h('header', { class: 'hf-head' }, check, mark, h('div', { class: 'hf-heads' }, heading, lede), close), stats, lower);
    const counters = new Map([['files', 'file'], ['photos', 'photo with text'], ['audio', 'audio file'], ['languages', 'language']].map(([id, one]) => {
      const n = h('dd', { class: 'hf-n tabular' }, '0');
      const label = h('dt', null, '');
      stats.appendChild(h('div', { class: 'hf-stat', 'data-stat': id }, label, n));
      return [id, { n, label, one, value: 0, raf: 0 }];
    }));
    const rows = new Map(firstRunStages(null, [], []).map((s) => {
      const fill = h('span');
      const bar = h('div', { class: 'progress', 'aria-hidden': 'true' }, fill);
      const text = h('span', { class: 'hf-bar-state' });
      const li = h('li', { 'data-stage': s.id }, h('span', { class: 'hf-bar-label' }, s.label), text, bar);
      bars.appendChild(li);
      return [s.id, { li, fill, text }];
    }));
    let mode = null;                    // 'indexing' | 'done' | 'try'
    let hintAt = 0;
    let hintKey = '';
    let hintTimer = null;
    let triesSig = null;

    function countTo(c, to) {
      c.label.textContent = plainPlural(to, c.one);
      if (to === c.value) return;
      const from = c.value;
      c.value = to;
      cancelAnimationFrame(c.raf);
      if (reduced() || document.hidden) { c.n.textContent = fmt.count(to); return; }
      const t0 = performance.now();
      const tick = (t) => {
        const k = Math.min(1, Math.max(0, (t - t0) / 600));
        c.n.textContent = fmt.count(Math.round(from + (to - from) * (1 - (1 - k) ** 3)));
        if (k < 1) c.raf = requestAnimationFrame(tick);
      };
      c.raf = requestAnimationFrame(tick);
    }

    /** What can be tried right now: [{text, query?}], rotated every few seconds. */
    function hints(home, stages) {
      const st = new Map(stages.map((s) => [s.id, s]));
      const out = [];
      const say = { photo_text: ['ocr', 'Text in photos is searchable now.'], screenshot_text: ['ocr', 'Text in screenshots is searchable now.'],
        speech: ['speech', 'Recordings are searchable by what was said.'], video_text: ['video', 'Videos are searchable by what was on screen.'],
        code: ['text', 'Code is searchable by function name.'], label: [null, 'Photos are searchable by what they show.'] };
      for (const ex of (home && home.examples) || []) {
        const [stage, text] = say[ex.kind] || [null, 'This is searchable now.'];
        if (!stage || (st.get(stage) && st.get(stage).done > 0)) out.push({ text, query: ex.query });
      }
      if (!out.length) {
        out.push({ text: isScanning(store.get('queue'), store.get('roots')) ? 'Looking through your folders…' : 'File names are searchable already. The text inside follows as Sift reads it.' });
        if ((st.get('text') || {}).done > 0) out.push({ text: 'Try a word you remember from a document.' });
      }
      return out;
    }
    function drawHint() {
      const list = hints(store.get('home'), firstRunStages(store.get('queue'), store.get('roots'), store.get('models'), store.get('home')));
      const it = list[hintAt % list.length];
      const key = it.text + (it.query || '');
      if (key === hintKey) return;
      hintKey = key;
      dom.clear(hint);
      const line = h('span', { class: 'fade-in' }, it.text);
      if (it.query) line.append(' Try ', h('button', { type: 'button', class: 'link', 'data-query': it.query, onclick: () => run(it.query) }, it.query.replace(/^(\w+:)?"(.*)"$/, '$2')));
      hint.appendChild(line);
    }

    function dismiss() {
      if (store.get('firstRun')) store.set({ firstRun: null });
      Promise.resolve().then(() => engine.setSettings({ 'home.examplesDismissed': true })).catch(() => {});
      hiddenHere = true;
      render();
    }
    let hiddenHere = false;             // dismissed in this session (the settings echo may be late)
    close.addEventListener('click', dismiss);

    function render() {
      const fr = store.get('firstRun');
      const home = store.get('home');
      const used = searchCount(settings());
      const examples = !hiddenHere && examplesVisible(home, settings(), used);
      let m = null;
      if (fr && fr.phase === 'indexing') m = 'indexing';
      else if (fr && fr.phase === 'done' && !hiddenHere && used < EXAMPLE_SEARCHES) m = 'done';
      else if (examples) m = 'try';
      el.hidden = !m;
      if (m !== mode) {
        mode = m;
        el.dataset.phase = m || '';
        clearInterval(hintTimer);
        hintTimer = m === 'indexing' ? setInterval(() => { hintAt += 1; if (visible()) drawHint(); }, HINT_MS) : null;
      }
      if (!m) return;
      const roots = store.get('roots') || [];
      const name = roots.length === 1 ? roots[0].name : fmt.plural(roots.length, 'folder');
      el.setAttribute('aria-label', m === 'indexing' ? 'First look at your files' : 'Try searching');
      const paused = m === 'indexing' && (store.get('queue') || {}).paused;
      setText(heading, m === 'indexing' ? (paused ? 'Paused' : `Sift is reading ${name}`) : m === 'done' ? 'All set' : 'Try searching');
      setText(lede, m === 'indexing' ? (modelsMoving(store.get('models')) ? 'You can search already. Helpers are downloading in the background.' : 'You can search already. More turns up as it reads.')
        : m === 'done' ? (examples ? 'Everything here is searchable. Try one of these, from your own files.' : 'Everything here is searchable. Type a word you remember from a file.')
          : 'Examples from your own files');
      stats.hidden = m === 'try';
      bars.hidden = hint.hidden = m !== 'indexing';
      close.hidden = m === 'indexing';
      tries.hidden = !(m !== 'indexing' && examples);
      lower.hidden = bars.hidden && tries.hidden;
      if (m !== 'try') {
        const c = firstRunCounts(store.get('queue'), home);
        for (const [id, x] of counters) countTo(x, c[id]);
      }
      if (m === 'indexing') {
        for (const s of firstRunStages(store.get('queue'), store.get('roots'), store.get('models'), store.get('home'))) {
          const r = rows.get(s.id);
          r.li.className = `is-${s.state}`;
          r.fill.style.transform = `scaleX(${s.frac.toFixed(3)})`;
          setText(r.text, { wait: 'Waiting', none: 'None', off: 'Needs a helper', helper: 'Getting ready', done: fmt.count(s.done) }[s.state] || `${fmt.count(s.done)} of ${fmt.count(s.total)}`);
        }
        drawHint();
      }
      const sig = examples ? JSON.stringify(home.examples) : null;
      if (sig !== triesSig) {
        triesSig = sig;
        dom.clear(tries);
        if (examples) for (const ex of home.examples) {
          tries.appendChild(h('button', { type: 'button', class: 'home-try-item', 'data-query': ex.query, onclick: () => run(ex.query) },
            h('span', { class: 'home-try-icon', 'aria-hidden': 'true' }, reasonIcon(ex.kind)),
            h('span', { class: 'home-try-main' }, h('span', { class: 'home-try-q' }, ex.query.replace(/^(\w+:)?"(.*)"$/, '$2').replace(/^said:/, '')),
              h('span', { class: 'home-try-label' }, ex.label))));
        }
      }
    }
    return { el, render, stop() { clearInterval(hintTimer); for (const c of counters.values()) cancelAnimationFrame(c.raf); } };
  })();

  function setText(el, t) { if (el.textContent !== t) el.textContent = t; }
  function plainPlural(n, one) {
    if (one === 'photo with text') return n === 1 ? one : 'photos with text';
    return fmt.plural(n, one).replace(/^\S+\s/, '');
  }

  // ------------------------------------------------------------------------------------------ 2 story shelves
  const ORDER = ['added', 'names', 'shots', 'said'];
  const TITLES = { added: 'Recently added', names: 'Names Sift fixed', shots: 'Screenshots with text', said: 'Things you said' };
  const shelves = new Map(ORDER.map((id) => [id, makeShelf(id, TITLES[id])]));
  let shownShelves = new Set();
  let story = { names: [], shots: [], said: [] };      // [{id, hit, …}] from the last look-up
  let storyLoaded = false;
  let storySig = null;
  let storyAt = 0;
  let storyTimer = null;
  let storyBusy = false;
  let settledAt = 0;                                    // first index: when every folder was listed (0 = not yet)
  let undecided = false;                                // first index: which shelves will come is not known yet
  let stopPlay = null;                                  // a card waits for the preview's player
  const captions = new Map();                           // 'col:id:mtime' → Promise<{text, t}>

  function makeShelf(id, title) {
    const actions = h('div', { class: 'home-actions' });
    const row = h('div', { class: ['shelf-row', id === 'added' && 'home-recent'], role: 'list', 'aria-label': title });
    const el = h('section', { class: 'home-sec home-shelf', 'data-shelf': id, 'aria-label': title, hidden: true },
      h('div', { class: 'home-head' }, h('h2', { class: 'home-title' }, title), actions), row);
    return { id, el, row, actions, cards: new Map(), order: [], actionSig: null, skeleton: false };
  }

  function drawShelf(s, items, isBusy) {
    const byId = new Map(items.map((it) => [it.id, it]));
    const order = stableOrder(s.order, items.map((it) => it.id), isBusy);
    if (s.skeleton && order.length) { dom.clear(s.row); s.skeleton = false; }
    for (const [id, c] of [...s.cards]) if (!order.includes(id)) { c.el.remove(); s.cards.delete(id); }
    let before = s.row.firstChild;
    for (const id of order) {
      const it = byId.get(id);
      const sig = JSON.stringify([it.title, it.sub, it.old, it.t, it.hit.hasThumb, it.hit.status, it.hit.duration, it.hit.mtime]);
      let c = s.cards.get(id);
      if (!c || c.sig !== sig) {
        const el = makeCard(s.id, it);
        if (c) { if (before === c.el) before = el; c.el.replaceWith(el); } else s.row.insertBefore(el, before);
        c = { el, sig };
        s.cards.set(id, c);
        fillThumb(engine, el.querySelector('.thumb'));
      }
      if (before === c.el) before = c.el.nextSibling;
      else s.row.insertBefore(c.el, before);
    }
    s.order = order;
    if (!order.length && !s.skeleton) {
      s.skeleton = true;
      for (let i = 0; i < 6; i++) s.row.appendChild(h('div', { class: 'hcard is-skeleton', 'aria-hidden': 'true' }, h('span', { class: 'skeleton hc-media' }), h('span', { class: 'skeleton hc-line' })));
    }
  }

  function makeCard(shelf, it) {
    const hit = it.hit;
    const kids = [];
    if (shelf === 'said') {
      kids.push(h('span', { class: 'hc-media hc-voice', 'aria-hidden': 'true' }, waveBars(hit.id),
        h('span', { class: 'hc-play' }, icon('play')), hit.duration ? h('span', { class: 'hc-dur' }, fmt.duration(hit.duration)) : null));
      kids.push(h('span', { class: 'hc-title is-quote' }, it.title), h('span', { class: 'hc-sub' }, it.sub));
    } else {
      const box = thumbBox(engine, hit, 256, 'thumb hc-thumb');
      kids.push(h('span', { class: 'hc-media' }, box, hit.kind === 'video' ? h('span', { class: 'hc-play', 'aria-hidden': 'true' }, icon('play')) : null,
        hit.kind === 'video' && hit.duration ? h('span', { class: 'hc-dur', 'aria-hidden': 'true' }, fmt.duration(hit.duration)) : null));
      if (it.old) kids.push(h('s', { class: 'hc-old' }, it.old));
      kids.push(h('span', { class: 'hc-title' }, it.title), it.sub ? h('span', { class: 'hc-sub' }, it.sub) : null);
    }
    const el = h('button', { type: 'button', class: 'hcard', 'data-id': String(hit.id), title: hit.name,
      'aria-label': it.old ? `${it.old}, suggested name ${it.title}` : (shelf === 'said' ? `Play from ${fmt.duration(it.t || 0)}: ` : '') + [it.title, it.sub].filter(Boolean).join(', ') }, kids);
    el.addEventListener('click', () => (shelf === 'said' ? playFrom(hit.id, it.t || 0) : preview(hit.id)));
    el.addEventListener('dblclick', () => {
      if (shelf === 'said') pausePreview();                       // it opens in its own app: not twice
      openFile(ctx, hit.id, hit).catch(() => {});
    });
    return h('div', { role: 'listitem', class: 'hc-item' }, el);
  }

  const previewMedia = () => { const pane = dom.slot('preview'); return pane ? [...pane.querySelectorAll('audio, video')] : []; };
  /** Show the preview and start it at `t`, where the quoted sentence is said, as soon as its player is there. */
  function playFrom(id, t) {
    if (stopPlay) stopPlay();
    const old = store.get('previewId') === id ? [] : previewMedia();        // the player of the file shown before
    preview(id);
    const pane = dom.slot('preview');
    if (!pane) return;
    const attempt = () => {
      const m = store.get('previewId') === id ? previewMedia().find((x) => !old.includes(x)) : null;
      if (m || store.get('previewId') !== id) stopPlay();
      if (m) seek(m, t, true);
    };
    const seen = new MutationObserver(attempt);
    const timer = setTimeout(() => stopPlay && stopPlay(), PLAY_WAIT_MS);
    stopPlay = () => { seen.disconnect(); clearTimeout(timer); stopPlay = null; };
    seen.observe(pane, { childList: true, subtree: true });
    attempt();
  }
  function pausePreview() {
    if (stopPlay) stopPlay();
    for (const m of previewMedia()) m.pause();
  }

  /** A little deterministic waveform for recordings (they have no picture). */
  function waveBars(id) {
    const g = h('span', { class: 'hc-wave' });
    let x = (Number(id) * 2654435761) >>> 0;
    for (let i = 0; i < 17; i++) {
      x = (Math.imul(x ^ (x >>> 15), 2246822519) + 1013904223) >>> 0;
      const b = h('i');
      b.style.height = `${Math.round(18 + (x % 100) * 0.62 * Math.sin(((i + 1) / 18) * Math.PI) + 8)}%`;
      g.appendChild(b);
    }
    return g;
  }

  const addedItems = (home) => ((home && home.added && home.added.length ? home.added : (home && home.recent) || [])).slice(0, CARDS_MAX)
    .map((hit) => ({ id: hit.id, hit, title: hit.junkName && hit.smartTitle ? maskSecret(hit.smartTitle) : hit.name, sub: fmt.relDate(hit.date) }));

  function renderShelves() {
    const home = store.get('home');
    if (!home) return;
    const isBusy = busy();
    const firstIndex = (store.get('firstRun') || {}).phase === 'indexing';
    const items = { added: addedItems(home), ...story };
    // during the first index the shelves that will have something are shown together, with placeholder cards
    if (!firstIndex || isScanning(store.get('queue'), store.get('roots'))) settledAt = 0;
    else if (!settledAt) settledAt = Date.now();
    const knowsAll = settledAt && (homeReadAt() >= settledAt || Date.now() - settledAt > HOME_WAIT_MS);
    const coming = knowsAll ? comingShelves(home, firstRunStages(store.get('queue'), store.get('roots'), store.get('models'), home)) : null;
    undecided = firstIndex && isBusy && !coming;
    const has = (id) => {
      if (id === 'added') return items.added.length > 0 || firstIndex;
      return storyLoaded && !undecided && (items[id].length > 0 || Boolean(coming && coming[id]));
    };
    shownShelves = visibleShelves(ORDER, shownShelves, has, isBusy);
    for (const id of ORDER) {
      const s = shelves.get(id);
      const on = shownShelves.has(id);
      s.el.hidden = !on;
      if (!on) continue;
      drawShelf(s, items[id], isBusy);
      const ids = id === 'names' ? s.order : [];
      const can = Boolean(caps().renameFiles);
      const sig = JSON.stringify([id, ids, can]);
      if (sig === s.actionSig) continue;
      s.actionSig = sig;
      dom.clear(s.actions);
      if (id === 'added') s.actions.appendChild(link('Show all', () => ctl.setQuery('', { showAll: true, sort: 'newest' }), 'home-all'));
      if (id === 'shots') s.actions.appendChild(link('Show all', () => run('is:screenshot has:ocr')));
      if (id === 'said') s.actions.appendChild(link('Show all', () => run('has:speech')));
      if (id === 'names') {
        s.actions.appendChild(link('Show all', () => run('is:unnamed')));
        if (can && ids.length) {
          s.actions.appendChild(h('button', { type: 'button', class: 'btn sm home-rename-these', 'data-cap': 'renameFiles', onclick: () => act(ctx, 'rename', ids) },
            ids.length === 1 ? 'Rename this one' : `Rename these ${fmt.count(ids.length)}`));
        }
      }
    }
  }

  function link(label, fn, cls) { return h('button', { type: 'button', class: ['link', cls], onclick: fn }, label); }

  function caption(hit, col) {
    const key = `${col}:${hit.id}:${hit.mtime}`;
    let p = captions.get(key);
    if (!p) {
      p = Promise.resolve().then(() => engine.getText(hit.id, { col, limit: 400 }))
        .then((r) => ({ text: (r && r.text) || '', t: r && r.segments && r.segments[0] ? r.segments[0].t : null }), () => { captions.delete(key); return { text: '', t: null }; });
      captions.set(key, p);
      while (captions.size > 80) captions.delete(captions.keys().next().value);
    }
    return p;
  }
  const find = (q, channel) => Promise.resolve().then(() => engine.search(q, { mode: 'submit', sort: 'newest', offset: 0, limit: CARDS_MAX, channel }))
    .then((r) => (r && r.hits) || []);

  /** Look the three story shelves up again (only when Home's counts changed, and not too often while busy). */
  async function loadStories(force = false) {
    const home = store.get('home');
    if (!home || !visible()) return;
    const cov = (store.get('queue') || {}).coverage || {};
    const sig = JSON.stringify([(store.get('libraryTick') || {}).n, home.unnamed && home.unnamed.files, cov.files, cov.ocr, cov.speech, (home.recent || []).map((x) => [x.id, x.mtime])]);
    if (!force && sig === storySig) return;
    if (storyBusy || storyTimer) return;
    const wait = storyLoaded && busy() ? storyAt + STORY_WAIT_MS - Date.now() : 0;
    if (wait > 0) { storyTimer = setTimeout(() => { storyTimer = null; loadStories(); }, wait); return; }
    storyBusy = true;
    storySig = sig;
    storyAt = Date.now();
    try {
      const [unnamed, shots, said] = await Promise.all([
        home.unnamed && home.unnamed.files > 0 ? find('is:unnamed', 'home-names') : [],
        find('is:screenshot has:ocr', 'home-shots'), find('has:speech', 'home-said').then((l) => l.filter((x) => x.kind === 'audio' || x.kind === 'video')),
      ]);
      const titled = unnamed.filter((x) => x.smartTitle && x.status === 'ok');
      let names = [];
      if (titled.length) {
        const sugg = await engine.suggestNames(titled.map((x) => x.id)).catch(() => []);
        const to = new Map((sugg || []).filter((s) => s && s.suggested && s.suggested !== s.current).map((s) => [s.id, s.suggested]));
        names = titled.filter((x) => to.has(x.id)).map((hit) => ({ id: hit.id, hit, old: hit.name, title: maskName(to.get(hit.id)) }));
      }
      const withText = async (list, col, make) => (await Promise.all(list.filter((x) => x.status === 'ok').map(async (hit) => make(hit, await caption(hit, col))))).filter(Boolean);
      const [a, b] = await Promise.all([
        withText(shots, 'ocr', (hit, c) => { const line = captionLine(c.text); return line ? { id: hit.id, hit, title: line, sub: fmt.relDate(hit.date) } : null; }),
        withText(said, 'transcript', (hit, c) => { const line = firstSentence(c.text); return /\S\s+\S/.test(line) ? { id: hit.id, hit, title: maskSecret(line), sub: hit.junkName && hit.smartTitle ? fmt.relDate(hit.date) : hit.name, t: c.t } : null; }),
      ]);
      story = { names, shots: a, said: b };
      storyLoaded = true;
    } catch (e) {
      if (!(e && ['E_SUPERSEDED', 'E_CANCELLED', 'E_NOT_IMPLEMENTED'].includes(e.code))) console.warn('home shelves', e);
    } finally { storyBusy = false; }
    if (visible()) renderShelves();
    loadStories();                     // something changed meanwhile
  }

  // ------------------------------------------------------------------------------------------ 3 the rest
  const browse = section('browse', 'Browse');
  const saved = section('saved', 'Saved searches', 'home-line');
  const tags = section('tags', 'Tags');
  const tidy = section('cleanup', 'Tidy up');
  const folders = section('folders', 'Folders');

  function renderBrowse(home) {
    let kinds = (home.kinds || []).filter((k) => k && k.raw && k.count > 0);
    if (!Array.isArray(home.kinds)) kinds = (home.shelves || []).filter((s) => /^type:/.test(s.query) && s.count > 0).map((s) => ({ value: s.id, label: s.label, count: s.count, raw: s.query }));
    const langs = (home.langs || []).filter((l) => l && l.raw && l.count > 0).slice(0, 5);
    browse.set([kinds, langs], kinds.length ? (body) => {
      const chip = (x, ic) => h('button', { type: 'button', class: 'chip', 'data-query': x.raw, onclick: () => run(x.raw) }, ic ? icon(ic) : null, x.label, h('span', { class: 'chip-count' }, fmt.count(x.count)));
      body.appendChild(h('div', { class: 'home-chips' }, kinds.map((k) => chip(k, shelfIcon({ id: k.value, query: k.raw }))),
        langs.length ? h('span', { class: 'home-chip-gap', 'aria-hidden': 'true' }) : null, langs.map((l) => chip(l))));
    } : null);
  }

  function itemMenu(anchor, label, rename, del) {
    menu(anchor, [{ label: 'Rename…', icon: 'text', run: rename }, 'sep', { label: 'Delete…', icon: 'trash', danger: true, run: del }], { label, alignRight: true });
  }
  /** The sidebar owns the delete confirmation for tags and saved searches (views/sidebar.js, popover 'sidebar'). */
  function confirmDelete(anchor, args) {
    const r = anchor.getBoundingClientRect();
    store.set({ popover: { kind: 'sidebar', anchor: { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }, args: { ...args, step: 'confirm' } } });
  }
  /** Replace `host`'s content by a name field. Enter saves, Esc and leaving the field cancel. */
  function inlineRename(name, sec, host, { value, label, max, save }) {
    editing = name;
    const input = h('input', { type: 'text', class: 'field home-rename-field', 'aria-label': label, maxlength: String(max), spellcheck: 'false', autocomplete: 'off' });
    input.value = value;
    const err = h('span', { class: 'home-rename-error', role: 'status' });
    dom.clear(host);
    host.classList.add('is-editing');
    host.append(input, err);
    let done = false;
    const end = () => {
      if (done) return;
      done = true;
      editing = null;
      sec.forget();
      render();
    };
    input.addEventListener('keydown', async (ev) => {
      if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); end(); return; }
      if (ev.key !== 'Enter') return;
      ev.preventDefault();
      const next = input.value.trim();
      if (!next || next === value) { end(); return; }
      input.readOnly = true;
      try {
        await save(next);
        await refreshHome({ now: true });
        end();
      } catch (e) {
        input.readOnly = false;
        err.textContent = e && e.code === 'E_CONFLICT' ? 'That name is taken.' : e && e.code === 'E_BAD_REQUEST' && e.message ? e.message : `Couldn't rename: ${fmt.errorLabel(e && e.code)}.`;
      }
    });
    input.addEventListener('blur', () => { if (!input.readOnly) end(); });
    input.focus();
    input.select();
  }

  function openSaved(s) {
    const seen = { ...(settings()['saved.seenAt'] || {}), [String(s.id)]: Math.floor(Date.now() / 1000) };
    Promise.resolve().then(() => engine.setSettings({ 'saved.seenAt': seen })).catch(() => {});
    run(s.query);
  }
  function renderSaved(home) {
    const list = (home.saved || []).filter((s) => s && s.query != null);
    saved.set(list, list.length ? (body) => {
      body.appendChild(h('div', { class: 'saved-cards', role: 'list' }, list.map((s) => {
        const more = h('button', { type: 'button', class: 'icon-btn sm home-more', 'aria-label': `More for ${s.name}`, title: 'Rename or delete', 'aria-haspopup': 'menu' }, icon('more'));
        const main = h('button', { type: 'button', class: 'saved-main', 'data-query': s.query, title: s.query, onclick: () => openSaved(s) },
          h('span', { class: 'saved-icon', 'aria-hidden': 'true' }, icon('bookmark')),
          h('span', { class: 'saved-text' }, h('span', { class: 'saved-name' }, s.name),
            h('span', { class: 'saved-sub' }, s.count != null ? fmt.plural(s.count, 'file') : s.query)),
          s.newCount > 0 ? h('span', { class: 'badge accent' }, `${fmt.count(s.newCount)} new`) : null);
        const card = h('div', { class: 'saved-card card cont', role: 'listitem', 'data-id': String(s.id) }, main, more);
        more.addEventListener('click', () => itemMenu(more, `Saved search ${s.name}`,
          () => inlineRename('saved', saved, card, { value: s.name, label: 'Saved search name', max: 80, save: (n) => engine.renameSaved(s.id, n) }),
          () => confirmDelete(more, { type: 'saved', key: normQ(s.query), uid: `saved:${s.id}`, name: s.name, id: s.id, count: s.count })));
        return card;
      })));
    } : null);
  }

  const normQ = (q) => String(q || '').trim().replace(/\s+/g, ' ').toLowerCase();
  function renderTags(home) {
    const list = (home.tags || []).filter((t) => t && t.name);
    tags.set(list, list.length ? (body) => {
      body.appendChild(h('div', { class: 'home-chips', role: 'list' }, list.map((t) => {
        const more = h('button', { type: 'button', class: 'tag-more', 'aria-label': `More for ${t.name}`, title: 'Rename or delete', 'aria-haspopup': 'menu' }, icon('more'));
        const el = h('span', { class: 'chip tag-chip', role: 'listitem', 'data-tag': t.name },
          h('button', { type: 'button', class: 'tag-main', 'data-query': t.query, onclick: () => run(t.query) }, icon('tag'), t.name, h('span', { class: 'chip-count' }, fmt.count(t.count))), more);
        more.addEventListener('click', () => itemMenu(more, `Tag ${t.name}`,
          () => inlineRename('tags', tags, el, { value: t.name, label: 'Tag name', max: 40, save: (n) => engine.renameTag(t.name, n) }),
          () => confirmDelete(more, { type: 'tag', key: normQ(t.query), uid: `tag:${t.name.toLowerCase()}`, name: t.name, id: null, count: t.count })));
        return el;
      })));
    } : null);
  }

  function renderTidy(home) {
    const d = home.duplicates || {};
    const u = home.unnamed || {};
    const can = Boolean(caps().renameFiles);
    tidy.set([d, u, can], d.files > 0 || u.files > 0 ? (body) => {
      const card = (ic, title, text, button) => h('div', { class: 'tidy-card card cont' }, h('span', { class: 'tidy-icon', 'aria-hidden': 'true' }, icon(ic)),
        h('div', { class: 'tidy-text' }, h('p', { class: 'tidy-title' }, title), h('p', { class: 'tidy-sub' }, text)), button);
      body.appendChild(h('div', { class: 'tidy-cards' },
        d.files > 0 ? card('copy', `${fmt.plural(d.files, 'duplicate')} · ${fmt.bytes(d.bytes)}`, d.files === 1 ? 'A second copy of a file you have' : 'Second copies of files you have',
          h('button', { type: 'button', class: 'btn', 'data-query': d.query || 'is:duplicate', onclick: () => run(d.query || 'is:duplicate') }, 'Review')) : null,
        u.files > 0 ? card('sparkle', u.files === 1 ? '1 file has an unclear name' : `${fmt.count(u.files)} files have unclear names`, 'Sift can name them after what is inside',
          can ? h('button', { type: 'button', class: 'btn home-rename', 'data-cap': 'renameFiles', onclick: () => giveReadableNames(u.query || 'is:unnamed') }, u.files === 1 ? 'Name it for me' : 'Name them for me')
            : h('button', { type: 'button', class: 'btn', 'data-query': u.query || 'is:unnamed', onclick: () => run(u.query || 'is:unnamed') }, 'Show')) : null));
    } : null);
  }

  async function giveReadableNames(query) {
    // §3.4: run is:unnamed, select all loaded rows and call actions.rename(ids)
    const res = await ctl.setQuery(query);
    const r = res || store.get('result');
    const ids = r ? r.hits.map((x) => x.id) : [];
    if (!ids.length) return;
    store.set({ selection: new Set(ids) });
    act(ctx, 'rename', ids);
  }

  const dirInput = h('input', { type: 'file', class: 'sr-only', webkitdirectory: '', multiple: '', tabindex: '-1', 'aria-hidden': 'true' });
  async function addFrom(p) {
    try {
      const sources = await p;
      if (!sources || !sources.length) return;
      const r = await addSources(engine, sources);
      for (const text of [failedText(r.failed), addedText(r)]) if (text) act(ctx, 'toast', text);
    } catch (e) {
      if (saidByDemo(engine, e) || (e && (e.code === 'E_CANCELLED' || e.name === 'AbortError'))) return;
      act(ctx, 'toast', `Couldn't add the folder: ${fmt.errorLabel(e && e.code)}.`);
    }
  }
  dirInput.addEventListener('change', () => { const src = sourcesFromInput(dirInput.files); dirInput.value = ''; addFrom(Promise.resolve(src)); });
  function addFolder() {
    const c = caps();
    if (c.nativeFolderDialog || c.directoryPicker) addFrom(engine.pickFolders());      // inside the click (user activation)
    else dirInput.click();
  }
  function renderFolders() {
    const roots = (store.get('roots') || []).filter((r) => r && r.state !== 'removed');
    const c = caps();
    const canAdd = Boolean(c.nativeFolderDialog || c.directoryPicker || c.fileInput);
    folders.set([roots.map((r) => [r.id, r.name, r.state, r.fileCount, r.path]), canAdd], roots.length ? (body) => {
      const state = { scanning: 'Finding files…', needs_permission: 'Needs permission', needs_attention: 'Needs a look', offline: 'Not connected' };
      body.appendChild(h('div', { class: 'folder-cards', role: 'list' }, roots.map((r) => {
        const trouble = r.state === 'needs_permission' || r.state === 'needs_attention';
        const q = `in:"${shownPath(r.path || r.name).replace(/"/g, '')}"`;
        return h('div', { role: 'listitem' }, h('button', { type: 'button', class: ['hfolder', `is-${r.state}`], 'data-root': String(r.id), title: shownPath(r.path || r.name),
          onclick: () => (trouble ? act(ctx, 'openSheet', 'settings', { section: 'sources' }) : run(q)) },
        icon('folder'), h('span', { class: 'hfolder-text' }, h('span', { class: 'hfolder-name' }, r.name), h('span', { class: 'hfolder-sub' }, state[r.state] || fmt.plural(r.fileCount || 0, 'file')))));
      }), canAdd ? h('div', { role: 'listitem' }, h('button', { type: 'button', class: 'hfolder is-add', onclick: addFolder }, icon('folder-plus'),
        h('span', { class: 'hfolder-text' }, h('span', { class: 'hfolder-name' }, 'Add folder'), h('span', { class: 'hfolder-sub' }, 'or drop one anywhere')))) : null));
    } : null);
  }

  // ------------------------------------------------------------------------------------------ empty library
  const empty = h('section', { class: 'home-empty empty', hidden: true },
    h('img', { class: 'home-empty-mark app-mark', src: new URL('../../icons/icon.svg', import.meta.url).href, alt: '', width: '64', height: '64', draggable: 'false' }),
    h('h2', { class: 'home-empty-title' }, 'Nothing to search yet'),
    h('p', { class: 'empty-text' }, 'Add a folder and Sift reads what is inside your files, right here on this device.'),
    h('div', { class: 'empty-actions' }, h('button', { type: 'button', class: 'btn primary lg', onclick: () => act(ctx, 'openSheet', 'welcome') }, 'Get started')));

  wrap.append(empty, first.el, ...ORDER.map((id) => shelves.get(id).el), browse.el, saved.el, tags.el, tidy.el, folders.el, dirInput);

  function render() {
    if (root) root.hidden = !visible();
    if (!visible()) return;
    const home = store.get('home');
    const roots = store.get('roots') || [];
    const isEmpty = Boolean(home) && !roots.length && !(home.recent || []).length;
    empty.hidden = !isEmpty;
    wrap.classList.toggle('is-empty', isEmpty);
    first.render();
    if (!home) return;
    renderShelves();
    renderBrowse(home); renderSaved(home); renderTags(home); renderTidy(home); renderFolders();
  }

  // Every time Home becomes visible again (◆ Sift, Esc, back, a cleared field) or a sheet closes over it, re-read
  // engine.home() (debounced): saved searches, tags and Recent may have changed without a library event (§3.4).
  const SHOW_DEBOUNCE_MS = 80;
  function refreshSoon() {
    clearTimeout(showTimer);
    showTimer = setTimeout(() => { showTimer = null; if (visible()) refreshHome({ now: true }); }, SHOW_DEBOUNCE_MS);
  }
  function onView() {
    const now = visible();
    if (now && !wasVisible) {
      for (const s of shelves.values()) s.order = [];            // a fresh look: newest first again
      render();
      refreshSoon();
      loadStories();
    } else if (now !== wasVisible) render();
    wasVisible = now;
  }

  const offs = [
    store.on('q', onView),
    store.on('result', onView),
    store.on('home', () => { render(); loadStories(); }),
    store.on('firstRun', () => { render(); }),
    store.on('queue', () => { if (visible()) { first.render(); if (!busy()) { renderShelves(); loadStories(); } else if (undecided) renderShelves(); } }),
    store.on('models', () => { if (visible()) first.render(); }),
    store.on('libraryTick', (t) => {
      if (!t || !t.ids) return;
      invalidateThumbnails(t.ids);
      for (const s of shelves.values()) for (const id of t.ids) {
        const c = s.cards.get(id);
        if (c) c.sig = null;                                      // its picture may be new: rebuilt on the next refresh
        for (const col of ['ocr', 'transcript']) for (const k of captions.keys()) if (k.startsWith(`${col}:${id}:`)) captions.delete(k);
      }
    }),
    store.on('roots', () => { if (visible()) render(); }),
    store.on('settings', () => { if (visible()) first.render(); }),
    store.on('sheet', (v, old) => { if (!v && old && visible()) refreshSoon(); }),
    store.on('popover', (v, old) => { if (!v && old && old.kind === 'save' && visible()) refreshSoon(); }),
  ];
  wasVisible = visible();
  render();

  /** The check of "All set", drawn once (stroke-dashoffset, css/home.css). */
  function drawnCheck() {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 32 32'); svg.setAttribute('width', '32'); svg.setAttribute('height', '32');
    const c = document.createElementNS(NS, 'circle');
    c.setAttribute('cx', '16'); c.setAttribute('cy', '16'); c.setAttribute('r', '16'); c.setAttribute('class', 'hf-check-disc');
    const p = document.createElementNS(NS, 'path');
    p.setAttribute('d', 'm9.5 16.8 4.4 4.4 8.8-9.4'); p.setAttribute('class', 'hf-check-tick'); p.setAttribute('pathLength', '1');
    svg.append(c, p);
    return svg;
  }

  return () => { offs.forEach((f) => f()); clearTimeout(showTimer); clearTimeout(storyTimer); if (stopPlay) stopPlay(); first.stop(); if (root) dom.clear(root); };
}
