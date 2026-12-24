// View 'suggest': the search suggestion palette (docs/V2-PLAN.md §3.5.4, §4.2). Owner: W2-SEARCH.
// A panel under the search field with four sections: Filters read from the typed text, Files whose names match,
// Recent and Saved searches, and Actions (only those after '>'). Store key `palette` says whether it is open.
//
// Opens on ⌘K, a click on the field, typing, and ↓ when there is no result list to enter. Focus never leaves the
// field: this is an ARIA combobox, the rows are options reached with ↓/↑ (aria-activedescendant). Enter applies the
// active row; with no active row it searches the text (the toolbar's own Enter). A whole text that names a type of
// file exactly ("pdf") is offered as the active row, so Enter makes the pill. Esc closes the panel, the next Esc
// clears the text. Tab closes it and moves on.
//
// filterSuggestions(), matchActions() and actionList() are pure (tests/web/ui/v2-search.spec.mjs runs them in Node).

import { controller } from './preview/_search.js';
import { tokenize, quoteValue, applyScope, plainWords, isShortText, dropWords, normQuery } from './preview/_query.js';
import { titleOf, highlightTerms, act, filetypes } from './preview/_common.js';
import { iconOf, tintOf, langName } from '../kinds.js';
import { isMac } from '../keys.js';
import * as install from '../install.js';
import { shownPath } from '../words.js';
import { projectsOf } from './skips/_projects.js';

export const KEYS = [];

const FILES_MAX = 5;
const FILES_DEBOUNCE_MS = 80;
const FILTERS_MAX = 6;
const PER_KIND = 3;
const LISTED = 5;                     // recent / saved rows with an empty field
const MATCHED = 3;                    // … and those that contain the typed text

/** Type filters by the words people use for them. The first word is what the others are short for. */
const TYPES = [
  { raw: 'type:photos', label: 'Only photos', icon: 'photo', words: ['photos', 'photo', 'pictures', 'picture', 'images', 'image', 'pics', 'pic'] },
  { raw: 'type:videos', label: 'Only videos', icon: 'video', words: ['videos', 'video', 'movies', 'movie'] },
  { raw: 'type:audio', label: 'Only audio', icon: 'audio', words: ['audio', 'sounds', 'sound'] },
  { raw: 'type:documents', label: 'Only documents', icon: 'doc', words: ['documents', 'document', 'docs', 'doc'] },
  { raw: 'type:pdf', label: 'Only PDFs', icon: 'pdf', words: ['pdfs', 'pdf'] },
  { raw: 'type:spreadsheet', label: 'Only spreadsheets', icon: 'sheet', words: ['spreadsheets', 'spreadsheet', 'sheets', 'excel'] },
  { raw: 'type:presentation', label: 'Only presentations', icon: 'slides', words: ['presentations', 'presentation', 'slides', 'powerpoint', 'keynote'] },
  { raw: 'type:ebook', label: 'Only ebooks', icon: 'doc', words: ['ebooks', 'ebook'] },
  { raw: 'type:email', label: 'Only emails', icon: 'email', words: ['emails', 'email', 'mails', 'mail'] },
  { raw: 'type:code', label: 'Only code', icon: 'code', words: ['code', 'scripts', 'source code'] },
  { raw: 'type:archives', label: 'Only archives', icon: 'archive', words: ['archives', 'archive', 'zips'] },
];
/** Automatic categories and marks. */
const MARKS = [
  { raw: 'is:favorite', label: 'Starred', icon: 'star', words: ['starred', 'favorites', 'favourites', 'favorite', 'favourite'] },
  { raw: 'is:screenshot', label: 'Screenshots', icon: 'photo', words: ['screenshots', 'screenshot'] },
  { raw: 'is:screen-recording', label: 'Screen recordings', icon: 'video', words: ['screen recordings', 'screen recording'] },
  { raw: 'is:receipt', label: 'Receipts', icon: 'doc', words: ['receipts', 'receipt'] },
  { raw: 'is:scan', label: 'Scans', icon: 'pdf', words: ['scans', 'scan', 'scanned'] },
  { raw: 'is:recording', label: 'Recordings', icon: 'waveform', words: ['recordings', 'recording', 'voice memos'] },
  { raw: 'is:music', label: 'Music', icon: 'audio', words: ['music', 'songs', 'song'] },
  { raw: 'is:duplicate', label: 'Duplicates', icon: 'copy', words: ['duplicates', 'duplicate', 'copies'] },
];
const PERIODS = [['today', 'Today'], ['yesterday', 'Yesterday'], ['last-week', 'Last week'], ['last-month', 'Last month'],
  ['last-year', 'Last year'], ['this-week', 'This week'], ['this-month', 'This month'], ['this-year', 'This year']];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const LANG_ALIAS = Object.freeze({ py: 'python', js: 'javascript', ts: 'typescript', rb: 'ruby', rs: 'rust', golang: 'go', cs: 'csharp',
  'c#': 'csharp', 'c++': 'cpp', sh: 'shell', bash: 'shell', kt: 'kotlin', md: 'markdown', yml: 'yaml', objc: 'objective-c' });

const fold = (s) => String(s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
/** 0 = the whole name, 1 = its start, 2 = the start of one of its words, -1 = no match. */
function matchAt(name, phrase) {
  const n = fold(name);
  if (n === phrase) return 0;
  if (n.startsWith(phrase)) return 1;
  return new RegExp(`[\\s_./-]${phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(n) ? 2 : -1;
}

/**
 * Filters the end of `text` may mean: [{raw, label, icon, group, count?, from, exact}], best first, at most 6.
 * `from` = index of the first word the filter stands for (those words leave the text when it is applied); `exact` =
 * the words name the filter completely. Longer readings win over shorter ones ("last week" over "week").
 * @param {string} text
 * @param {{pills?:object[], tags?:{name,count}[], folders?:{label,raw}[], langs?:{value,label,raw,count}[], exts?:object,
 *   now?:Date}} data `langs` = the languages the library has (undefined: unknown); `exts` = filetypes.json ext_kind
 */
export function filterSuggestions(text, data = {}) {
  const toks = tokenize(text).filter((t) => t.type !== 'space');
  const now = data.now || new Date();
  const have = new Set((data.pills || []).map((p) => p.raw));
  const out = [];
  const add = (c) => {
    if (have.has(c.raw)) return;
    have.add(c.raw);
    out.push(c);
  };
  for (let n = Math.min(3, toks.length); n >= 1; n--) {
    const from = toks.length - n;
    const part = toks.slice(from);
    if (part.some((t) => t.type !== 'word' || t.neg)) continue;
    const phrase = fold(part.map((t) => t.raw).join(' '));
    if (!phrase) continue;
    const base = { from, words: n };
    const long = phrase.length >= 2;

    for (const t of long ? TYPES : []) {
      const w = t.words.find((x) => x === phrase) || t.words.find((x) => x.startsWith(phrase));
      if (w) add({ ...base, raw: t.raw, label: t.label, icon: t.icon, group: 'type', exact: w === phrase, rank: w === phrase ? 0 : 1 });
    }
    // languages: known ones by name or short form; a one-letter language ("c", "r") only when the library has it
    const langs = data.langs || null;
    const id = LANG_ALIAS[phrase] || phrase;
    const known = (langs || []).filter((l) => l.value === id || (long && fold(l.label).startsWith(phrase)));
    for (const l of known) add({ ...base, raw: l.raw || `lang:${l.value}`, label: `${l.label} files`, icon: 'code', group: 'lang', count: l.count, exact: l.value === id, rank: l.value === id ? 1 : 3 });
    if (!langs && LANG_ALIAS[phrase]) add({ ...base, raw: `lang:${id}`, label: `${langName(id)} files`, icon: 'code', group: 'lang', exact: true, rank: 1 });

    if (/^(19|20)\d\d$/.test(phrase)) add({ ...base, raw: `date:${phrase}`, label: `From ${phrase}`, icon: 'clock', group: 'date', exact: true, rank: 1 });
    if (phrase.length >= 3) {
      for (const [v, label] of PERIODS) if (fold(label).startsWith(phrase)) add({ ...base, raw: `date:${v}`, label, icon: 'clock', group: 'date', exact: fold(label) === phrase, rank: 2 });
      const m = /^([a-z]{3,9})(?: ((?:19|20)\d\d))?$/.exec(phrase);
      const mi = m ? MONTHS.findIndex((x) => fold(x).startsWith(m[1])) : -1;
      if (mi >= 0) {
        const year = m[2] ? Number(m[2]) : now.getFullYear() - (mi > now.getMonth() ? 1 : 0);
        add({ ...base, raw: `date:${MONTHS[mi].toLowerCase()}-${year}`, label: `${MONTHS[mi]} ${year}`, icon: 'clock', group: 'date', exact: Boolean(m[2]), rank: 3 });
      }
    }
    if (!long) continue;

    for (const t of data.tags || []) {
      const at = matchAt(t.name, phrase);
      if (at >= 0) add({ ...base, raw: `tag:"${String(t.name).replace(/"/g, "")}"`, label: `Tagged ${t.name}`, icon: 'tag', group: 'tag', count: t.count, exact: at === 0, rank: at === 0 ? 1 : at === 1 ? 2 : 3 });
    }
    for (const f of data.folders || []) {
      const at = matchAt(f.label, phrase);
      if (at >= 0) add({ ...base, raw: f.raw, label: `In ${f.label}`, icon: 'folder', group: 'folder', count: f.count, exact: at === 0, rank: at === 0 ? 1 : at === 1 ? 2 : 3 });
    }
    if (phrase.length >= 3) {
      for (const t of MARKS) {
        const w = t.words.find((x) => x === phrase) || t.words.find((x) => x.startsWith(phrase));
        if (w) add({ ...base, raw: t.raw, label: t.label, icon: t.icon, group: 'mark', exact: w === phrase, rank: w === phrase ? 1 : 2 });
      }
    }
    if (n === 1 && data.exts) {
      const ext = phrase.replace(/^\./, '');
      if (/^[a-z0-9]{2,5}$/.test(ext) && data.exts['.' + ext] && !TYPES.some((t) => t.words.includes(ext)) && !LANG_ALIAS[ext]) {
        add({ ...base, raw: `ext:${ext}`, label: `Only .${ext} files`, icon: iconOf(data.exts['.' + ext]), group: 'ext', exact: true, rank: 2 });
      }
    }
  }
  const per = {};
  return out.map((c, i) => ({ c, i })).sort((a, b) => (b.c.words - a.c.words) || (a.c.rank - b.c.rank) || (a.i - b.i))
    .filter(({ c }) => (per[c.group] = (per[c.group] || 0) + 1) <= PER_KIND).slice(0, FILTERS_MAX)
    .map(({ c }) => { const r = { ...c }; delete r.rank; delete r.words; return r; });
}

/**
 * A search as people read it: 'type:pdf in:"/u/Taxes" invoice' → 'PDFs · In Taxes · invoice'. A filter without a plain name
 * here (or a query with OR, brackets or a negated filter) stays as it was typed.
 */
export function readableQuery(q) {
  const toks = tokenize(q).filter((t) => t.type !== 'space');
  if (toks.some((t) => t.type === 'op' || t.type === 'paren' || (t.neg && t.type === 'field'))) return String(q || '');
  const upper = (s) => s[0].toUpperCase() + s.slice(1);
  const bare = (s) => String(s || '').replace(/"/g, '');
  const name = (t) => {
    const v = bare(t.value);
    const low = v.toLowerCase();
    if (!v) return null;
    if (t.field === 'type' || t.field === 'kind') {
      const all = low.split(',').map((x) => TYPES.find((y) => y.words.includes(x) || y.raw === `type:${x}`));
      return all.every(Boolean) ? all.map((y) => upper(y.label.slice(5))).join(' or ') : null;
    }
    if (t.field === 'is') return (MARKS.find((m) => m.raw === `is:${low}` || m.words.includes(low)) || {}).label || null;
    if (t.field === 'date') return (PERIODS.find(([p]) => p === low) || [])[1] || (/^(19|20)\d\d$/.test(low) ? `From ${low}` : null);
    if (t.field === 'lang') return `${langName(LANG_ALIAS[low] || low)} files`;
    if (t.field === 'tag') return `Tagged ${v}`;
    if (t.field === 'in') {
      const f = /^"[^]*"$/.test(t.value) ? t.value.slice(1, -1).replace(/""/g, '"') : v;
      return `In ${f.split('/').filter(Boolean).pop() || f}`;
    }
    return null;
  };
  const parts = [];
  const words = [];
  for (const t of toks) {
    const n = t.type === 'field' ? name({ ...t, field: String(t.field).toLowerCase() }) : null;
    if (n) parts.push(n); else words.push(t.raw);
  }
  if (words.length) parts.push(words.join(' '));
  return parts.join(' · ');
}

/** Commands of the palette, in order. `cap` = the capability an action needs (hidden without it). */
export function actionList(caps = {}, { recent = 0, installable = false } = {}) {
  const mod = isMac ? '⌘' : 'Ctrl+';
  const alt = isMac ? '⌥' : 'Alt+';
  return [
    { id: 'add-folder', label: 'Add folder', icon: 'folder-plus', words: 'new choose open scan' },
    { id: 'duplicates', label: 'Find duplicates', icon: 'copy', words: 'same copies clean dedupe' },
    { id: 'names', label: 'Suggest names for unclear files', icon: 'sparkle', cap: 'renameFiles', words: 'rename readable title' },
    { id: 'auto-sort', label: 'Auto-sort files into folders', icon: 'folder', cap: 'organize', words: 'rules tidy organize clean move autosort' },
    { id: 'undo', label: 'Undo last change', icon: 'undo', cap: 'organize', key: `${mod}Z`, words: 'revert back' },
    { id: 'activity', label: 'Activity', icon: 'clock', words: 'progress status reading errors' },
    { id: 'settings', label: 'Settings', icon: 'gear', key: `${mod},`, words: 'preferences options privacy' },
    { id: 'shortcuts', label: 'Shortcuts', icon: 'info', key: '?', words: 'keyboard keys help tips' },
    { id: 'sidebar', label: 'Toggle sidebar', icon: 'sidebar', key: isMac ? `${alt}${mod}S` : `${mod}${alt}S`, words: 'hide show' },
    ...(installable ? [{ id: 'install', label: 'Install Sift as an app', icon: 'download', words: 'window desktop start menu', quiet: true }] : []),
    ...(recent ? [{ id: 'clear-recent', label: 'Clear recent searches', icon: 'x', words: 'history forget remove', quiet: true }] : []),
  ].filter((a) => !a.cap || caps[a.cap]);
}

/** Actions with a word that starts with every word of `text` (label first, then their other names). */
export function matchActions(actions, text) {
  const words = fold(text).split(/\s+/).filter(Boolean);
  if (!words.length) return actions;
  const hit = (s, w) => fold(s).split(/\s+/).some((x) => x.startsWith(w));
  return actions.filter((a) => words.every((w) => hit(a.label, w) || hit(a.words, w)))
    .sort((a, b) => Number(!words.every((w) => hit(a.label, w))) - Number(!words.every((w) => hit(b.label, w))));
}

export function mount(ctx) {
  const { dom, engine, store, fmt } = ctx;
  const { h, icon } = dom;
  const root = dom.slot('suggest');
  const input = document.getElementById('search-input');
  const field = input && input.closest('.tb-field');
  if (!root || !input || !field) return () => {};
  const ctl = controller(ctx);
  const caps = () => (store.get('info') || {}).capabilities || engine.capabilities || {};

  // ------------------------------------------------------------------ what the filters are read from
  let tags = [];
  let saved = [];
  let folders = [];
  let exts = null;
  let files = { text: '', hits: [], terms: [] };
  let filesTimer = null;
  let filesSeq = 0;
  let loadedAt = 0;

  function rootFolders() {
    return (store.get('roots') || []).map((r) => ({ label: r.name, raw: `in:${quoteValue(shownPath(r.path || '/' + r.name))}` }));
  }
  function load() {
    const home = store.get('home') || {};
    tags = tags.length ? tags : (home.tags || []);
    saved = saved.length ? saved : (home.saved || []);
    if (Date.now() - loadedAt < 3000) return;
    loadedAt = Date.now();
    const roots = (store.get('roots') || []).slice(0, 8);
    const got = (p, set) => Promise.resolve().then(p).then((v) => { if (Array.isArray(v)) { set(v); if (isOpen()) render(); } }).catch(() => {});
    got(() => engine.listTags(), (v) => { tags = v; });
    got(() => engine.listSaved(), (v) => {
      const counts = new Map((((store.get('home') || {}).saved) || []).map((s) => [s.id, s.count]));
      saved = v.map((s) => ({ ...s, count: counts.get(s.id) }));
    });
    got(() => Promise.all(roots.map((r) => Promise.resolve(engine.listFolders(r.id, '')).then((l) => (l || []).slice(0, 200)
      .map((f) => ({ label: f.name, raw: `in:${quoteValue(`${r.name}/${f.rel || f.name}`)}` }))).catch(() => []))).then((l) => l.flat()), (v) => { folders = v; });
  }
  filetypes().then((ft) => { exts = ft ? ft.ext_kind || null : null; }).catch(() => {});

  // ------------------------------------------------------------------ DOM
  const list = h('div', { class: 'sg-list', id: 'suggest-list', role: 'listbox', 'aria-label': 'Suggestions' });
  const foot = h('div', { class: 'sg-foot', 'aria-hidden': 'true' });
  const panel = h('div', { class: 'sg material', hidden: true }, list, foot);
  const live = h('div', { class: 'sr-only', 'aria-live': 'polite' });
  dom.clear(root);
  root.append(panel, live);
  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-haspopup', 'listbox');
  input.setAttribute('aria-expanded', 'false');

  let items = [];                     // [{key, el, run, auto?}] in display order
  let active = -1;
  let moved = false;                  // the user chose the row (↓ ↑ or the pointer): keep it while lists refresh

  let shown = false;                  // `palette` may be set while a sheet covers the page: then there is no panel
  const isOpen = () => shown;
  const isCommand = () => input.value.trimStart().startsWith('>');
  function close() { store.set({ palette: false }); }
  function open() { if (!isOpen() && !store.get('sheet')) store.set({ palette: true }); }

  // ------------------------------------------------------------------ rows
  function option(it) {
    const i = items.length;
    const el = h('div', { class: ['sg-row', it.quiet && 'quiet'], role: 'option', id: `sg-opt-${i}`, 'aria-selected': 'false', 'data-key': it.key, 'data-cap': it.cap || null,
      'data-raw': it.raw || null, title: it.title || null },
    icon(it.icon, { class: it.tint ? `sg-tint k-${it.tint}` : '' }), h('span', { class: 'sg-label' }, it.label),
    it.sub ? h('span', { class: 'sg-sub' }, it.sub) : null,
    it.hint ? h('span', { class: 'sg-hint' }, it.hint) : null);
    // the field keeps the focus; the row runs on click, like a menu
    el.addEventListener('mousemove', () => { if (active !== i) setActive(i, true); });
    el.addEventListener('click', () => run(items[i]));
    items.push({ ...it, el });
    return el;
  }
  function group(title, rows, extra) {
    if (!rows.length) return;
    const id = `sg-h-${list.children.length}`;
    list.appendChild(h('div', { class: 'sg-group', role: 'group', 'aria-labelledby': id, 'data-section': title.toLowerCase() },
      h('div', { class: 'sg-head', role: 'presentation' }, h('span', { class: 'menu-label', id }, title), extra || null), rows.map(option)));
  }

  function filterItems(text) {
    const home = store.get('home') || {};
    const pills = store.get('pills') || [];
    const seen = new Set();
    const all = [...rootFolders(), ...((store.get('facets') || {}).folders || []), ...folders,
      ...projectsOf(store.get('roots'), store.get('skips')).map((p) => ({ label: p.name, raw: p.raw }))].filter((f) => !seen.has(fold(f.label)) && seen.add(fold(f.label)));
    const has = home.kinds ? new Map(home.kinds.map((k) => [k.raw, k.count])) : null;
    return filterSuggestions(text, { pills, tags, folders: all.map((f) => ({ label: f.label, raw: f.raw })), langs: home.langs, exts })
      .filter((f) => !(has && f.group === 'type' && has.get(f.raw) === 0))
      .map((f) => {
        // a count is right only when nothing else narrows the list
        const n = f.from === 0 && !pills.length ? (f.count || (has && has.get(f.raw))) : 0;
        return { key: `f:${f.raw}`, raw: f.raw, label: f.label, icon: f.icon, hint: n ? fmt.count(n) : null, auto: f.exact && f.from === 0 && f.group === 'type',
          run: () => {
            store.set({ text: dropWords(input.value, f.from) });
            ctl.addFilter(f.raw, f.label.replace(/^Only (\w)/, (m, c) => c.toUpperCase()));
          } };
      });
  }
  function fileItems(text) {
    if (!files.hits.length || !plainWords(text).length) return [];
    return files.hits.map((x) => {
      const label = h('span', { class: 'sg-name' });
      label.appendChild(highlightTerms(titleOf(x), files.terms));
      return { key: `file:${x.id}`, label, icon: iconOf(x), tint: tintOf(x), sub: fmt.folderLabel ? fmt.folderLabel(x.folder || '') : '', title: x.name, run: () => openHit(x) };
    });
  }
  async function openHit(x) {
    const typed = normQuery(input.value) !== normQuery(store.get('text'));
    if (typed) ctl.input(input.value);
    await ctl.submit({ field: true });
    store.set({ previewId: x.id, selection: new Set([x.id]) });
    const l = document.getElementById('results-list');
    if (l && l.offsetParent !== null) l.focus({ preventScroll: true });
  }
  function searchItems(text) {
    const words = fold(text);
    const fits = (s) => !words || fold(s).includes(words);
    const n = words ? MATCHED : LISTED;
    const recent = ctl.recent().filter((q) => fits(q) && normQuery(q) !== normQuery(text)).slice(0, n)
      .map((q) => ({ key: `r:${q}`, label: readableQuery(q), title: q, icon: 'clock', run: () => ctl.setQuery(q) }));
    const mine = saved.filter((s) => fits(s.name) || fits(s.query)).slice(0, n)
      .map((s) => ({ key: `s:${s.id}`, label: s.name, icon: 'bookmark', hint: s.count ? fmt.count(s.count) : null, title: s.query, run: () => ctl.setQuery(s.query, { savedId: s.id }) }));
    return { recent, mine };
  }
  const RUN = {
    'add-folder': () => {
      const b = document.querySelector('#view-sidebar [data-sb="add-folder"]');
      if (b) b.click(); else act(ctx, 'openSheet', 'welcome');
    },
    duplicates: () => ctl.setQuery('is:duplicate'),
    names: async () => {
      const res = await ctl.setQuery('is:unnamed');
      const ids = ((res && res.hits) || []).map((x) => x.id);
      if (!ids.length) return;
      store.set({ selection: new Set(ids) });
      act(ctx, 'rename', ids);
    },
    'auto-sort': () => act(ctx, 'openSheet', 'rules', {}),
    undo: () => act(ctx, 'undoLast'),
    activity: () => act(ctx, 'openSheet', 'activity'),
    settings: () => act(ctx, 'openSheet', 'settings'),
    shortcuts: () => act(ctx, 'openSheet', 'shortcuts'),
    sidebar: () => { const b = document.getElementById('sidebar-toggle'); if (b) b.click(); },
    install: () => { install.install(); },
    'clear-recent': () => ctl.clearRecent(),
  };
  const actionItems = (listed) => listed.map((a) => ({ key: `a:${a.id}`, label: a.label, icon: a.icon, hint: a.key, cap: a.cap, run: RUN[a.id] }));

  // ------------------------------------------------------------------ render
  function render() {
    if (!isOpen()) return;
    const command = isCommand();
    const text = command ? input.value.trimStart().slice(1) : input.value;
    const was = active >= 0 && items[active] ? items[active].key : null;
    dom.clear(list);
    items = [];
    active = -1;
    const all = actionList(caps(), { recent: ctl.recent().length, installable: install.available() });
    if (command) group('Actions', actionItems(matchActions(all, text)));
    else {
      const words = Boolean(normQuery(text));
      if (words) {
        group('Filters', filterItems(text));
        group('Files', fileItems(text));
      }
      const { recent, mine } = searchItems(normQuery(text));
      group('Recent', recent, !words && recent.length ? clearButton() : null);
      group('Saved', mine);
      const matched = words ? (normQuery(text).length > 1 ? matchActions(all, text) : []) : all.filter((a) => !a.quiet);
      group('Actions', actionItems(matched));
    }
    const back = moved && was ? items.findIndex((x) => x.key === was) : -1;
    if (back >= 0) setActive(back, true);
    else {
      moved = false;
      const first = command ? 0 : items.findIndex((x) => x.auto);
      setActive(first < items.length ? first : -1, false);
    }
    foot.textContent = command ? (items.length ? '' : 'No action has that name')
      : !normQuery(text) ? 'Type > for actions'
        : isShortText(text) ? 'Keep typing to search inside files' : active >= 0 ? '' : 'Press Enter to search inside files';
    foot.hidden = !foot.textContent;
    list.hidden = !items.length;
    place();
  }
  function clearButton() {
    const b = h('button', { type: 'button', class: 'link sg-clear', tabindex: '-1' }, 'Clear');
    b.addEventListener('click', (ev) => { ev.stopPropagation(); ctl.clearRecent(); live.textContent = 'Recent searches cleared'; render(); });
    return b;
  }

  function setActive(i, byUser) {
    if (items[active]) { items[active].el.classList.remove('active'); items[active].el.setAttribute('aria-selected', 'false'); }
    active = i >= 0 && i < items.length ? i : -1;
    moved = Boolean(byUser) && active >= 0;
    const it = items[active];
    if (it) {
      it.el.classList.add('active');
      it.el.setAttribute('aria-selected', 'true');
      input.setAttribute('aria-activedescendant', it.el.id);
    } else input.removeAttribute('aria-activedescendant');
    if (!foot.hidden && /^Press Enter/.test(foot.textContent)) foot.classList.toggle('dim', active >= 0);
  }
  function step(d) {
    if (!items.length) return;
    // ↑ from the first row goes back to the text; ↓ from the last row starts again
    let j = active + d;
    if (j >= items.length) j = 0;
    if (active < 0 && d < 0) j = items.length - 1;
    setActive(j, true);
    if (items[active]) items[active].el.scrollIntoView({ block: 'nearest' });
    else list.scrollTop = 0;
  }
  function run(it) {
    if (!it) return;
    const command = isCommand();
    store.set({ palette: false });
    if (command) input.value = store.get('text') || '';
    else if (it.key.startsWith('a:')) ctl.input('');         // the words found the action; they are not a search
    try { Promise.resolve(it.run()).catch((e) => console.warn(e)); } catch (e) { console.warn(e); }
  }

  /** Under the field, as wide as it is; edge to edge (8 px) on a phone. */
  function place() {
    const r = field.getBoundingClientRect();
    const vw = globalThis.innerWidth || 1200; const vh = globalThis.innerHeight || 800;
    const phone = vw < 760;
    panel.style.left = `${Math.round(phone ? 8 : r.left)}px`;
    panel.style.width = `${Math.round(phone ? vw - 16 : r.width)}px`;
    panel.style.top = `${Math.round(r.bottom + 6)}px`;
    panel.style.maxHeight = `${Math.round(Math.min(vh * 0.6, vh - r.bottom - 16))}px`;
  }

  // ------------------------------------------------------------------ files: names only, on a channel of their own
  function askFiles() {
    clearTimeout(filesTimer);
    const text = input.value;
    if (isCommand() || !plainWords(text).length) { filesSeq++; files = { text: '', hits: [], terms: [] }; return; }
    if (files.text === text) return;
    const seq = ++filesSeq;
    filesTimer = setTimeout(async () => {
      const head = (store.get('pills') || []).filter((p) => p.key !== 'scope' && p.raw).map((p) => p.raw).join(' ');
      const q = `${head ? head + ' ' : ''}${applyScope(text, 'name')}`;
      try {
        const res = await engine.search(q, { mode: 'typing', sort: 'relevance', offset: 0, limit: FILES_MAX, channel: 'palette' });
        if (seq !== filesSeq) return;
        files = { text, hits: res.tier === 'closest' || res.tier === 'recent' ? [] : (res.hits || []).slice(0, FILES_MAX), terms: plainWords(text) };
      } catch { if (seq !== filesSeq) return; files = { text, hits: [], terms: [] }; }
      render();
    }, FILES_DEBOUNCE_MS);
  }

  // ------------------------------------------------------------------ open and close
  function onPalette(palette) {
    const on = Boolean(palette) && !store.get('sheet');
    shown = on;
    input.setAttribute('aria-expanded', String(on));
    input.setAttribute('aria-controls', on ? 'suggest-list' : 'results-list');
    field.classList.toggle('suggesting', on);
    panel.hidden = !on;
    if (on) {
      moved = false; active = -1;
      load();
      askFiles();
      render();
    } else {
      clearTimeout(filesTimer); filesSeq++;
      files = { text: '', hits: [], terms: [] };
      items = []; active = -1;
      dom.clear(list);
      input.removeAttribute('aria-activedescendant');
    }
  }

  input.addEventListener('input', () => {
    moved = false;
    // emptying the field shows Home; the panel stays only if it is already there
    if (!isOpen()) { if (input.value) open(); return; }
    askFiles();
    render();
  });
  input.addEventListener('click', open);
  // before the toolbar's own keydown on the same element
  const onKey = (ev) => {
    if (!isOpen() || ev.isComposing) return;
    const take = () => { ev.preventDefault(); ev.stopImmediatePropagation(); };
    if (ev.key === 'ArrowDown') { take(); step(1); } else if (ev.key === 'ArrowUp') { take(); step(-1); } else if (ev.key === 'Enter') {
      if (active >= 0) { take(); run(items[active]); } else if (isCommand()) take(); else close();
    } else if (ev.key === 'Escape') { take(); close(); } else if (ev.key === 'Tab') close();
  };
  input.addEventListener('keydown', onKey, true);
  // the focus went somewhere else in the page (a window that merely lost the focus keeps the panel)
  input.addEventListener('blur', () => setTimeout(() => {
    if (isOpen() && document.hasFocus() && document.activeElement !== input) close();
  }, 0));
  panel.addEventListener('mousedown', (ev) => ev.preventDefault());
  const onDocDown = (ev) => { if (isOpen() && !panel.contains(ev.target) && !field.contains(ev.target)) close(); };
  document.addEventListener('mousedown', onDocDown, true);
  const onResize = () => { if (isOpen()) place(); };
  globalThis.addEventListener('resize', onResize);
  const ro = globalThis.ResizeObserver ? new ResizeObserver(onResize) : null;
  if (ro) { ro.observe(field); if (field.closest('.app-toolbar')) ro.observe(field.closest('.app-toolbar')); }

  const offs = [
    store.on('palette', onPalette),
    store.on('sheet', (v) => { if (v && isOpen()) close(); }),
    store.on('pills', () => { if (isOpen()) { files.text = ''; askFiles(); render(); } }),
    store.on('home', () => { loadedAt = 0; if (isOpen()) render(); }),
    store.on('info', () => { if (isOpen()) render(); }),
  ];
  return () => {
    offs.forEach((f) => f());
    document.removeEventListener('mousedown', onDocDown, true);
    globalThis.removeEventListener('resize', onResize);
    input.removeEventListener('keydown', onKey, true);
    if (ro) ro.disconnect();
    clearTimeout(filesTimer);
    dom.clear(root);
  };
}
