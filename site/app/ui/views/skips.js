// View 'skips' (docs/progress/V2-W4-SKIPS-UI.md): what Sift leaves out of a folder, and the question before a very large one.
// Owner: W4-SKIPS-UI. Three things live here:
//   - the sheet, store.set({sheet:'skips', sheetArgs:{rootId, back?}}), opened from the banner, a toast, Home, Settings and
//     Activity. While a large folder waits (Root.attention 'large_folder') it is the confirmation: its top-level folders with
//     a checkbox each. Otherwise it is the review: how much was skipped and why, Include / Skip next to each folder, the
//     projects, "Respect .gitignore", and the question when ignore files would empty much of the index ('many_ignored');
//   - the watcher: keeps store `skips` (rootId -> SkipSummary) up to date after scans, says once per folder what was skipped,
//     and opens the confirmation when a folder the user just added turns out to be large;
//   - the words about all this (questionOf, questionStateText, questionBanner, skipText) for banners, settings, activity.
import { put, bind, sheetFrame, bindSheet, fx, plural, pushToast, dropToast, errorText, quiet, runQuery, toggle } from './toasts.js';
import { projectQuery, projectsOf, kindText } from './skips/_projects.js';
import { THE_BIN } from '../words.js';
import { isWindows } from '../keys.js';

export const KEYS = [];

const ROWS_SHOWN = 200;            // of a long list; "Show all" for the rest
const COUNT_MS = 1000;             // one step of counting the files in skipped folders
const PAUSE_MS = 400;
const LOAD_DELAY_MS = 500;         // after a scan, before asking for its summary
const TELL_MIN = 100;              // fewer skipped files than this are not worth a message
const TELL_COUNT_MS = 12000;       // the message waits this long for a complete count
const LS_TOLD = 'sift.skipsTold';

/** Why something is skipped: [title, one line about it]. */
export const REASON_TEXT = Object.freeze({
  deps: ['Installed packages', 'node_modules, Pods, .m2 and the like'],
  venv: ['Python environment', 'folders made by venv, uv or conda'],
  build: ['Build output', 'made by a build tool'],
  'build-ambiguous': ['Build folder', 'named like build output, inside a code project'],
  gitignore: ['Listed in .gitignore', 'the project says these are not part of it'],
  'git-exclude': ['Listed in .git/info/exclude', 'left out of git on this computer'],
  ignorefile: ['Listed in .ignore', 'left out by an .ignore file'],
  siftignore: ['Listed in .siftignore', 'you told Sift to leave these out'],
  excluded: ['You skip this', 'chosen here or in Settings'],
  cache: ['Cache', 'can be made again at any time'],
  vcs: ['Version control data', '.git and similar'],
  get system() { return ['System folder', `${THE_BIN} and the system’s own files`]; },
  'bundle-inner': ['Inside an app or package', 'shown as one item'],
  junk: ['Leftover files', '.DS_Store, compiled Python and the like'],
});

/** The reasons as people think of them: {id, reasons, label (filter), phrase (in a sentence), hint}. */
export const GROUPS = Object.freeze([
  { id: 'packages', reasons: ['deps', 'venv'], label: 'Packages', phrase: 'installed packages', hint: 'Code other people wrote, downloaded by npm, pip and the like.' },
  { id: 'build', reasons: ['build', 'build-ambiguous'], label: 'Build folders', phrase: 'build folders', hint: 'Made by build tools from your code. Include one if it holds your own files.' },
  { id: 'git', reasons: ['gitignore', 'git-exclude'], label: 'Git-ignored', phrase: 'git-ignored files', hint: 'The projects themselves leave these out, in .gitignore.' },
  { id: 'caches', reasons: ['cache'], label: 'Caches', phrase: 'caches', hint: 'Programs make these again whenever they need them.' },
  { id: 'mine', reasons: ['excluded', 'siftignore', 'ignorefile'], label: 'Your choice', phrase: 'folders you skip', hint: 'Skipped here, in Settings, or by an ignore file for searching.' },
  { id: 'system', reasons: ['vcs', 'system', 'bundle-inner', 'junk'], label: 'System', phrase: 'system files', hint: 'Git’s own data, leftovers and files only the system uses.' },
]);
const groupOf = (reason) => GROUPS.find((g) => g.reasons.includes(reason)) || GROUPS[GROUPS.length - 1];

export function questionOf(r) {
  const why = r && r.state === 'needs_attention' && r.attention ? r.attention.reason : null;
  return why === 'large_folder' || why === 'many_ignored' ? why : null;
}

/** Root state wording while one of these questions is open, else null. */
export function questionStateText(r) {
  const q = questionOf(r);
  return q === 'large_folder' ? 'Large folder: waiting for your OK' : q ? 'Waiting for your answer' : null;
}

const and = (list) => (list.length < 2 ? list.join('') : `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`);

/** [{...group, files, folders, uncounted}] with something in it, most files first. by = SkipSummary.byReason or QueueStatus.scanning[].byReason. */
export function skipGroups(by) {
  const rows = Array.isArray(by) ? by : Object.entries(by || {}).map(([reason, n]) => ({ reason, ...n }));
  const sums = new Map();
  for (const x of rows) {
    if (!x || !(x.files || x.folders)) continue;
    const g = groupOf(x.reason);
    const s = sums.get(g.id) || { ...g, files: 0, folders: 0, uncounted: 0 };
    for (const k of ['files', 'folders', 'uncounted']) s[k] += Number(x[k]) || 0;
    sums.set(g.id, s);
  }
  return [...sums.values()].sort((a, b) => b.files - a.files || b.folders - a.folders);
}

/** "node_modules, build folders and git-ignored files": the three biggest reasons in words, or ''. */
export function whereSkipped(summary) {
  const groups = skipGroups(summary && summary.byReason);
  const top = (summary && summary.topSkipped) || [];
  const words = groups.slice(0, 3).map((g) => (g.id === 'packages' && top.some((x) => /(^|\/)node_modules$/.test(x.rel)) ? 'node_modules' : g.phrase));
  return groups.length > 3 ? `${words.join(', ')} and more` : and(words);
}

/**
 * "Skipped 81,006 files in node_modules, build folders and git-ignored files" (null: nothing was skipped). counts =
 * Root.skipped (contract SkipCounts); without a summary (or its byReason) to say what they are: "… in 412 folders".
 */
export function skipText(counts, summary = null) {
  const s = counts;
  if (!s || !(s.files || s.folders)) return null;
  const folders = plural(s.folders, 'folder');
  const where = whereSkipped(summary);
  const files = `${s.uncounted ? 'at least ' : ''}${plural(s.files, 'file')}`;
  if (!s.files) return `Skipped ${folders}${where ? `: ${where}` : ''}`;
  if (where) return `Skipped ${files} in ${where}`;
  return s.folders ? `Skipped ${files} in ${folders}` : `Skipped ${files}`;
}

/** The banner for an open question. call(method, ...args) -> function to run. */
export function questionBanner(r, { store, call }) {
  const review = () => store.set({ popover: null, sheet: 'skips', sheetArgs: { rootId: r.id } });
  const n = (r.attention && r.attention.files) || 0;
  if (questionOf(r) === 'large_folder') {
    return { id: `large:${r.id}`, level: 'info', icon: 'folder', order: 9,
      text: [{ b: r.name }, ` is a large folder: ${plural(n, 'file')} to add. Nothing in it has been read yet.`],
      actions: [{ label: 'Review', primary: true, run: review }, { label: 'Index everything', run: call('rescan', r.id, { acceptLarge: true }) }] };
  }
  return { id: `ignored:${r.id}`, level: 'info', icon: 'folder', order: 9,
    text: [`Files that .gitignore lists are now left out of search. In `, { b: r.name }, `, that is ${plural(n, 'file')} you can find today. Nothing was removed yet, and your files stay where they are.`],
    actions: [{ label: 'Leave them out', primary: true, run: call('rescan', r.id, { acceptMissing: true }) },
      { label: 'Keep them', run: call('setRootSettings', r.id, { respectGitignore: false }) }] };
}

/** The words of the switch, the same in Settings. */
export const GIT_SWITCH = Object.freeze({ label: 'Respect .gitignore', hint: 'What a code project leaves out of git stays out of search. A .siftignore file always counts.' });

// ------------------------------------------------------------------------------------------------ the watcher
const lsGet = () => { try { return JSON.parse(localStorage.getItem(LS_TOLD) || '[]') || []; } catch { return []; } };
const lsAdd = (key) => { try { localStorage.setItem(LS_TOLD, JSON.stringify([...lsGet().filter((x) => x !== key), key].slice(-200))); } catch { /* blocked */ } };
const pause = (ms) => new Promise((res) => { setTimeout(res, ms); });

function watch(ctx) {
  const { store, engine } = ctx;
  if (typeof engine.rootSkipSummary !== 'function') return () => {};
  let alive = true;
  const states = new Map((store.get('roots') || []).map((r) => [r.id, r.state]));     // as last seen
  const have = new Map();                       // rootId -> the scan its summary is of
  const timers = new Map();
  const fresh = new Set();                      // scanned while this page was open: what was skipped may be said
  const root = (id) => (store.get('roots') || []).find((r) => r.id === id) || null;
  /** Run fn once no sheet is open. */
  const waiting = new Set();
  let told = null;                              // the message on screen: the review takes its place
  const whenClear = (fn) => { if (store.get('sheet')) waiting.add(fn); else fn(); };
  const keep = (id, s) => store.set({ skips: { ...store.get('skips'), [id]: s } });

  async function load(id) {
    try {
      let s = await engine.rootSkipSummary(id);
      if (!alive || !root(id)) return;
      keep(id, s);
      if (!fresh.delete(id)) return;
      const key = `${id}:${root(id).name}`;
      if (lsGet().includes(key)) return;
      const useful = () => skipGroups(s.byReason).filter((g) => !['mine', 'system'].includes(g.id)).reduce((n, g) => n + g.files + g.uncounted * TELL_MIN, 0) >= TELL_MIN;
      if (!useful()) return;
      const t0 = Date.now();
      while (s.skipped.uncounted && s.canCount !== false && Date.now() - t0 < TELL_COUNT_MS) {
        await pause(PAUSE_MS);
        if (!alive || !root(id)) return;
        s = await engine.rootSkipSummary(id, { countMs: COUNT_MS });
      }
      if (!alive || !root(id)) return;
      keep(id, s);
      if (!useful() || !s.skipped.files) return;
      const seen = store.get('sheet') === 'skips' && Number((store.get('sheetArgs') || {}).rootId) === id;
      lsAdd(key);
      if (!seen) whenClear(() => { told = pushToast(store, `${skipText(s.skipped, s)}.`, { label: 'Review', run: () => store.set({ popover: null, sheet: 'skips', sheetArgs: { rootId: id } }) }, 15000); });
    } catch (e) { if (!quiet(e)) console.warn('skips', e); }
  }
  /** Open the confirmation by itself only for a folder that was just added, and never on top of something else. */
  function ask(id) {
    if (store.get('sheet') && store.get('sheet') !== 'welcome') return;
    whenClear(() => {
      if (!alive || questionOf(root(id)) !== 'large_folder' || store.get('sheet') || store.get('popover') || store.get('quicklook') != null) return;
      if (String(store.get('q') || '').trim() || String(store.get('text') || '').trim()) return;
      store.set({ sheet: 'skips', sheetArgs: { rootId: id } });
    });
  }
  const onRoots = () => {
    const list = store.get('roots') || [];
    for (const r of list) {
      const was = states.get(r.id);
      states.set(r.id, r.state);
      if (r.state === 'scanning' || r.state === 'needs_permission' || r.state === 'removed') continue;
      if (was === undefined || was === 'scanning') {
        if (questionOf(r) === 'large_folder') ask(r.id); else fresh.add(r.id);
      }
      if (questionOf(r) === 'large_folder' || r.lastScanAt == null || have.get(r.id) === r.lastScanAt) continue;
      have.set(r.id, r.lastScanAt);
      clearTimeout(timers.get(r.id));
      timers.set(r.id, setTimeout(() => load(r.id), LOAD_DELAY_MS));
    }
    const gone = [...states.keys()].filter((id) => !list.some((r) => r.id === id));
    for (const id of gone) { states.delete(id); have.delete(id); fresh.delete(id); clearTimeout(timers.get(id)); timers.delete(id); }
    const skips = store.get('skips');
    if (gone.some((id) => skips[id])) store.set({ skips: Object.fromEntries(Object.entries(skips).filter(([id]) => !gone.includes(Number(id)))) });
  };
  const offs = [store.on('roots', onRoots), store.on('sheet', (v) => {
    if (v === 'skips' && told) { dropToast(store, told); told = null; }
    if (v || !waiting.size) return;
    // after everything else that reacts to the sheet closing; a sheet that opens in its place keeps the wait
    setTimeout(() => {
      if (!alive || store.get('sheet')) return;
      for (const fn of [...waiting]) { if (store.get('sheet')) break; waiting.delete(fn); fn(); }
    }, 0);
  })];
  onRoots();
  return () => { alive = false; offs.forEach((f) => f()); timers.forEach((t) => clearTimeout(t)); };
}

// ------------------------------------------------------------------------------------------------ the sheet
export function mount(ctx) {
  bind(ctx);
  const { dom, store, engine } = ctx;
  const h = dom.h;
  const root = dom.slot('skips');
  if (!root) return () => {};
  dom.clear(root);
  const F = fx(ctx.fmt);
  const offWatch = watch(ctx);

  const tile = (icon, tint = 'k-doc') => h('span', { class: `kind-tile s28 ${tint}`, 'aria-hidden': 'true' }, dom.icon(icon));
  /** A folder inside the root: the folders above it are quiet, its own name is not. */
  const pathName = (rel) => {
    const i = rel.lastIndexOf('/');
    return h('bdi', { class: 'skips-path' }, i > 0 ? h('span', { class: 'skips-parent' }, rel.slice(0, i + 1)) : null, rel.slice(i + 1));
  };
  const badge = (text) => h('span', { class: 'skips-kind' }, text);

  const offSheet = bindSheet(ctx, 'skips', root, (args) => {
    const id = Number(args.rootId);
    const now = () => (store.get('roots') || []).find((r) => r.id === id) || null;
    const first = now();
    if (!first) { setTimeout(() => store.set({ sheet: null }), 0); return null; }
    let alive = true;
    const leave = () => { if (args.back) store.set({ sheet: args.back.sheet, sheetArgs: args.back.args || {} }); else store.set({ sheet: null }); };
    const frame = sheetFrame(ctx, { name: 'skips', title: first.name, size: 'lg', className: 'skips-sheet', onDismiss: leave });
    const box = h('div', { class: 'skips-body' });
    const status = h('p', { class: 'sheet-status', role: 'status' });
    put(frame.body, box, status);
    const say = (t, kind) => { status.textContent = t || ''; status.className = 'sheet-status' + (kind ? ` is-${kind}` : ''); };
    /** Run an engine call; -> true when it worked. */
    const act = async (method, ...a) => {
      try { await engine[method](...a); if (alive) say(''); return true; } catch (e) { if (alive && !quiet(e)) say(errorText(e), 'error'); return false; }
    };
    /** Draw again without losing the place: scroll position and focus stay. */
    const redraw = (fn) => {
      const top = frame.body.scrollTop;
      const f = document.activeElement;
      const key = f && box.contains(f) ? f.dataset.focusKey : null;
      dom.clear(box);
      fn();
      frame.body.scrollTop = top;
      if (key) { const el = [...box.querySelectorAll('[data-focus-key]')].find((x) => x.dataset.focusKey === key && !x.disabled); (el || frame.box).focus({ preventScroll: true }); }
    };
    const more = (list, all, row, showAll) => [list.map(row),
      all > list.length ? h('li', { class: 'skips-more' }, h('button', { type: 'button', class: 'link-btn', 'data-focus-key': 'more', onclick: showAll }, `Show all ${F.count(all)}`)) : null];

    // ----------------------------------------------------------- the question before a large folder is indexed
    const off = new Set();                       // unticked top-level folders
    const drawLarge = (p) => {
      frame.setTitle(`${first.name} is a large folder`);
      let all = false;
      const total = () => p.files - p.folders.reduce((n, f) => n + (off.has(f.rel) ? f.files : 0), 0);
      const sum = h('p', { class: 'skips-total', role: 'status' });
      const go = h('button', { type: 'button', class: 'btn primary', 'data-autofocus': '' });
      const room = h('p', { class: 'skips-note is-warn' });
      const update = () => {
        const n = total();
        go.textContent = off.size ? `Index ${plural(n, 'file')}` : 'Index everything';
        go.disabled = n === 0;
        dom.clear(sum);
        put(sum, h('strong', null, F.count(n)), off.size ? ` of ${plural(p.files, 'file')}` : ` ${n === 1 ? 'file' : 'files'}`);
        room.hidden = !(p.maxFiles != null && n > p.maxFiles);
        dom.clear(room);
        if (!room.hidden) put(room, dom.icon('info'), h('span', null, `Sift in this browser has room for ${plural(p.maxFiles, 'more file')}. Untick some folders${isWindows ? '' : ', or use the Mac app'}: what does not fit is left out.`));
      };
      go.addEventListener('click', async () => {
        go.disabled = true;
        const r = now();
        const old = (r && r.settings && r.settings.exclude) || [];
        const add = p.folders.filter((f) => off.has(f.rel)).map((f) => f.exclude);
        const ok = add.length ? await act('setRootSettings', id, { exclude: [...new Set([...old, ...add])], acceptLarge: true }) : await act('rescan', id, { acceptLarge: true });
        if (!ok) { update(); return; }
        pushToast(store, `Sift is adding ${first.name}. You can search while it reads.`);
        if (alive) leave();
      });
      const draw = () => {
        const list = all ? p.folders : p.folders.slice(0, ROWS_SHOWN);
        const row = (f) => {
          const c = h('input', { type: 'checkbox', class: 'check', 'data-focus-key': `t:${f.rel}`, onchange: () => { if (c.checked) off.delete(f.rel); else off.add(f.rel); li.classList.toggle('is-off', !c.checked); update(); } });
          c.checked = !off.has(f.rel);
          const li = h('li', { class: off.has(f.rel) ? 'is-off' : null }, h('label', { class: 'skips-row is-check' }, c, tile(f.kind ? 'code' : 'folder', f.kind ? 'k-video' : 'k-doc'),
            h('span', { class: 'skips-name' }, h('bdi', { class: 'skips-path' }, f.name), f.kind ? badge(kindText(f.kind)) : null,
              f.skippedFolders ? h('span', { class: 'skips-why' }, `${plural(f.skippedFolders, 'folder')} inside already skipped`) : null),
            h('span', { class: 'skips-count' }, plural(f.files, 'file'))));
          return li;
        };
        const every = (on) => { off.clear(); if (!on) for (const f of p.folders) off.add(f.rel); redraw(draw); };
        const skipped = skipText(p.skipped);
        put(box, h('p', { class: 'sheet-lede' }, 'Nothing in it has been read yet. Untick what you never search for; you can change this later in Settings.'),
          h('div', { class: 'skips-head' }, sum, h('button', { type: 'button', class: 'link-btn', 'data-focus-key': 'all', onclick: () => every(true) }, 'Tick all'),
            h('button', { type: 'button', class: 'link-btn', 'data-focus-key': 'none', onclick: () => every(false) }, 'Untick all')),
          room,
          h('ul', { class: 'skips-list', 'aria-label': `Folders in ${first.name}` }, more(list, p.folders.length, row, () => { all = true; redraw(draw); }),
            p.looseFiles ? h('li', { class: 'skips-row is-loose' }, h('span'), tile('doc', 'k-code'), h('span', { class: 'skips-name muted' }, 'Files directly in this folder'), h('span', { class: 'skips-count' }, plural(p.looseFiles, 'file'))) : null),
          skipped ? h('p', { class: 'skips-note' }, dom.icon('check'), h('span', null, `${skipped} already: packages, build output and what .gitignore lists. `, h('button', { type: 'button', class: 'link-btn', 'data-focus-key': 'skipped', onclick: () => turn('review') }, 'See what is skipped'))) : null);
        update();
      };
      redraw(draw);
      dom.clear(frame.foot);
      put(frame.foot, h('p', { class: 'sheet-footnote' }, 'Reading happens in the background, a few files at a time.'),
        h('div', { class: 'sheet-actions' }, h('button', { type: 'button', class: 'btn', onclick: leave }, 'Not now'), go));
      if (!box.contains(document.activeElement)) go.focus({ preventScroll: true });
    };

    // ----------------------------------------------------------- what is skipped and why
    const done = new Map();                      // row key -> {word, undo} for what the user just did (until the next scan ends)
    const openLists = new Set();
    let tab = 'skipped';
    let only = null;                             // group id the skipped list is narrowed to
    let shown = null;                            // the summary on screen
    const drawReview = (s) => {
      shown = s;
      const r = now() || first;
      const cfg = r.settings || {};
      frame.setTitle(`What Sift skips in ${r.name}`);
      const again = () => redraw(() => drawReview(shown));
      const counting = s.skipped.uncounted > 0 && s.canCount !== false;
      const settings = () => (now() || r).settings || {};
      const apply = async (key, word, patch, undo) => {
        if (!(await act('setRootSettings', id, patch()))) return;
        if (word) done.set(key, { word, undo }); else done.delete(key);
        if (alive) again();
      };
      const add = (k, gs) => () => ({ [k]: [...new Set([...(settings()[k] || []), ...gs])] });
      const drop = (k, gs) => () => ({ [k]: (settings()[k] || []).filter((g) => !gs.includes(g)) });
      /** The button of a row, or what it did with Undo. */
      const button = (key, label, name, patch, undo) => {
        const d = done.get(key);
        if (!d) return h('button', { type: 'button', class: 'btn btn-sm', 'data-focus-key': key, 'aria-label': `${label} ${name}`, onclick: () => apply(key, label === 'Skip' ? 'Skipped' : 'Included', patch, undo) }, label);
        return h('span', { class: 'skips-done' }, h('span', { class: 'skips-done-word' }, dom.icon('check'), d.word),
          h('button', { type: 'button', class: 'link-btn', 'data-focus-key': key, 'aria-label': `Undo: ${name}`, onclick: () => apply(key, null, d.undo) }, 'Undo'));
      };
      const lists = (key, all, row) => {
        const list = openLists.has(key) ? all : all.slice(0, 12);
        return h('ul', { class: 'skips-list' }, more(list, all.length, row, () => { openLists.add(key); again(); }));
      };

      const line = skipText(s.skipped, s);
      put(box, h('div', { class: 'skips-lede' }, h('p', { class: 'skips-headline' }, line ? `${line}.` : 'Nothing is skipped here.'),
        h('p', { class: 'skips-sub' }, `${plural(s.included.files, 'file')} can be found.`,
          r.state === 'scanning' ? ' Looking through the folder again…' : counting ? ' Counting the rest…' : null)));
      if (questionOf(r) === 'many_ignored') {
        const b = questionBanner(r, { store, call: (...a) => () => act(...a) });
        put(box, h('div', { class: 'skips-ask', role: 'group' }, h('p', null, b.text.map((t) => (typeof t === 'string' ? t : h('strong', null, t.b)))),
          h('div', { class: 'sheet-actions' }, b.actions.map((a) => h('button', { type: 'button', class: ['btn', a.primary && 'primary'], 'data-focus-key': a.label, onclick: a.run }, a.label)))));
      }
      put(box, h('div', { class: 'skips-git' }, toggle(h, { id: `skips-git-${id}`, ...GIT_SWITCH, checked: cfg.respectGitignore !== false, onchange: (on) => act('setRootSettings', id, { respectGitignore: on }) })));

      // ------------------------------ one list at a time
      const tabs = [s.topSkipped.length ? ['skipped', 'Skipped'] : null, s.topIncluded.length ? ['kept', 'Searchable'] : null, s.projects.length ? ['projects', 'Projects'] : null].filter(Boolean);
      if (!tabs.some(([k]) => k === tab)) tab = tabs.length ? tabs[0][0] : null;
      const pick = (k) => { tab = k; again(); };
      if (tabs.length > 1) {
        put(box, h('div', { class: 'seg skips-tabs', role: 'tablist', 'aria-label': 'Folders', onkeydown: (ev) => {
          const i = tabs.findIndex(([k]) => k === tab), d = ev.key === 'ArrowRight' ? 1 : ev.key === 'ArrowLeft' ? -1 : 0;
          if (!d) return;
          ev.preventDefault();
          pick(tabs[(i + d + tabs.length) % tabs.length][0]);
          const el = box.querySelector(`[data-focus-key="tab:${tab}"]`);
          if (el) el.focus({ preventScroll: true });
        } }, tabs.map(([k, label]) => h('button', { type: 'button', role: 'tab', class: 'seg-btn', id: `skips-tab-${k}`, 'aria-controls': 'skips-panel', 'aria-selected': String(k === tab), tabindex: k === tab ? '0' : '-1', 'data-focus-key': `tab:${k}`, onclick: () => pick(k) }, label))));
      }
      const panel = h('section', { class: 'skips-panel', id: 'skips-panel', role: tabs.length > 1 ? 'tabpanel' : null, 'aria-labelledby': tabs.length > 1 ? `skips-tab-${tab}` : null });
      put(box, panel);
      const hint = (t) => h('p', { class: 'skips-hint' }, t);

      if (tab === 'skipped') {
        const groups = skipGroups(s.byReason);
        if (only && !groups.some((g) => g.id === only)) only = null;
        const count = (g) => (g.files || !g.folders ? `${F.count(g.files)}${g.uncounted ? '+' : ''}` : plural(g.folders, 'folder'));
        const chip = (gid, label, n) => h('button', { type: 'button', class: ['chip', 'skips-reason', only === gid && 'on'], 'aria-pressed': String(only === gid), 'data-focus-key': `g:${gid}`, onclick: () => { only = gid; again(); } },
          label, n ? h('span', { class: 'chip-count' }, n) : null);
        if (groups.length > 1) put(panel, h('div', { class: 'skips-reasons', role: 'group', 'aria-label': 'Why it is skipped' }, chip(null, 'Everything', null), groups.map((g) => chip(g.id, g.label, count(g)))));
        put(panel, hint(only ? GROUPS.find((g) => g.id === only).hint : 'Something you do search for? Include it.'));
        const rows = s.topSkipped.filter((x) => !only || groupOf(x.reason).id === only);
        const skippedRow = (x) => {
          const key = `s:${x.rel}:${x.direct ? 1 : 0}:${x.reason}`;
          const name = x.rel || r.name;
          const mine = x.reason === 'excluded' && !x.direct ? (cfg.exclude || []).filter((g) => g === x.rel || g === `${x.rel}/**`) : [];
          const why = x.pattern ? `“${x.pattern}” in ${x.source}` : (REASON_TEXT[x.reason] || [x.reason])[0];
          return h('li', { class: 'skips-row', 'data-rel': x.rel }, tile(x.direct ? 'doc' : 'folder', 'k-code'),
            h('span', { class: 'skips-name' }, pathName(name), x.direct ? badge('single files') : null, h('span', { class: 'skips-why' }, why)),
            h('span', { class: 'skips-count' }, x.files == null ? '' : plural(x.files, 'file')),
            x.include ? button(key, 'Include', name, add('include', [x.include]), drop('include', [x.include]))
              : mine.length || done.has(key) ? button(key, 'Include', name, drop('exclude', mine), add('exclude', mine)) : h('span'));
        };
        put(panel, rows.length ? lists(`skipped:${only}`, rows, skippedRow) : h('p', { class: 'skips-none' }, 'Many small ones, none big enough to list.'));
      }
      if (tab === 'kept') {
        put(panel, hint('The biggest folders Sift reads. Never search in one? Skip it.'), lists('kept', s.topIncluded, (x) => h('li', { class: 'skips-row', 'data-rel': x.rel },
          tile('folder'), h('span', { class: 'skips-name' }, pathName(x.rel)), h('span', { class: 'skips-count' }, plural(x.files, 'file')),
          button(`k:${x.rel}`, 'Skip', x.rel, add('exclude', [x.exclude]), drop('exclude', [x.exclude])))));
      }
      if (tab === 'projects') {
        put(panel, hint('Open one to search only in it. The Project filter next to the search does the same.'), lists('projects', s.projects, (p) => h('li', null, h('button', { type: 'button', class: 'skips-row skips-project', 'data-focus-key': `p:${p.root}`,
          onclick: () => runQuery(store, `${(projectsOf([r], { [r.id]: { projects: [p] } })[0] || { raw: projectQuery(r.name, p.root) }).raw} `) },
        tile('code', 'k-video'), h('span', { class: 'skips-name' }, h('bdi', { class: 'skips-path' }, p.name), p.branch ? badge(p.branch) : null,
          h('span', { class: 'skips-why' }, kindText(p.kind), p.root && p.root !== p.name ? [' · ', h('bdi', null, p.root)] : null)),
        h('span', { class: 'skips-count' }, plural(p.files, 'file')), dom.icon('chevron-right', { class: 'skips-go' })))));
      }
      if (!frame.foot.firstChild || frame.foot.dataset.mode !== 'review') {
        dom.clear(frame.foot);
        frame.foot.dataset.mode = 'review';
        put(frame.foot, h('p', { class: 'sheet-footnote' }, 'Skipping only leaves files out of search. Your files are never touched.'),
          h('div', { class: 'sheet-actions' }, h('button', { type: 'button', class: 'btn primary', onclick: () => { if (questionOf(now()) === 'large_folder') turn(null); else leave(); } }, questionOf(r) === 'large_folder' ? 'Back' : 'Done')));
      }
    };

    // ----------------------------------------------------------- loading
    let mode = null;                             // 'review' = asked for while the large-folder question is open
    let run = 0;
    /** From the question to the review and back: another page, so it starts at its top. */
    const turn = (to) => { mode = to; frame.body.scrollTop = 0; load(); };
    const signature = (r) => (r ? `${questionOf(r)}|${r.state === 'scanning' ? 'scanning' : r.lastScanAt}` : '');
    let seen = signature(first);
    const load = async () => {
      const mine = ++run;
      const live = () => alive && mine === run;
      try {
        if (questionOf(now()) === 'large_folder' && mode !== 'review') {
          const p = await engine.scanPreview(id);
          if (live()) { shown = null; delete frame.foot.dataset.mode; drawLarge(p); }
          return;
        }
        for (let ms = 0; ; ms = COUNT_MS) {
          const s = await engine.rootSkipSummary(id, { countMs: ms });
          if (!live()) return;
          redraw(() => drawReview(s));
          if (!s.skipped.uncounted || s.canCount === false) return;
          await pause(PAUSE_MS);
          if (!live()) return;
        }
      } catch (e) { if (live() && !quiet(e)) say(errorText(e), 'error'); }
    };
    put(box, h('p', { class: 'muted' }, 'Looking…'));
    queueMicrotask(() => { if (alive) load(); });   // opening sets sheet and sheetArgs: the sheet is built twice, asked once
    const offRoots = store.on('roots', () => {
      const r = now();
      if (!r) { leave(); return; }
      const sig = signature(r);
      if (sig === seen) return;
      seen = sig;
      if (r.state === 'scanning') { if (shown) redraw(() => drawReview(shown)); return; }        // what the scan finds is shown when it ends
      done.clear();
      load();
    });
    return { frame, cleanup: () => { alive = false; run += 1; offRoots(); } };
  });
  return () => { offWatch(); offSheet(); };
}
