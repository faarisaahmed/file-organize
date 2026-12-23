// View 'chips': the left half of the filter bar (docs/V2-PLAN.md §3.5.5; docs/SPEC.md §3.3). Owner: W2-SEARCH (was P11).
//   Type ▾ · Date ▾ · Folder ▾ · Project ▾ (code folders only) · Tag ▾ · Starred · ⋯ (Size, Language, Found in)   then up to three suggestions
// Each button opens a short menu (store.popover kind 'filterbar', args.menu) with counts from facets(q), on Home from
// home(). A choice becomes a pill in the search field: pills are the only filter state, the buttons just mirror them
// ("Type: PDFs ×"). What cannot narrow the list is never offered: an option every file has, or none, a kind group and
// a category that hold the same files.
// → at the end of the search field's text accepts the first suggestion (the toolbar dispatches 'sift:accept-chip' on
// this view's slot). Tab is left to move focus (WCAG 3.2.2: leaving a field never changes the query).

import { controller } from './preview/_search.js';
import { kindWordGroup, quoteValue, composeQ, SCOPES, plainWords } from './preview/_query.js';
import { place, filetypes } from './preview/_common.js';
import { projectsOf, isProjectPill, projectMenu } from './skips/_projects.js';
import { shownPath } from '../words.js';

export const KEYS = [{ combo: 'F', scope: 'list', label: 'More filters' }];

const DEFAULT_MAX = 6;

/**
 * The chip row (§3.3), pure: [{raw, label, count, kindWord?, removeWord?}] in display order, at most `max`.
 *  1. kinds present (if more than one), count desc; 2. one date bucket that splits results usefully;
 *  3. top folder if it holds ≥ folderShare of hits; 4. top language if code is among hits; 5. top tag or category.
 * Above rankCap hits only (1). A kind word typed in the text whose group is among the kinds moves first,
 * highlighted ("Only Photos (34)").
 */
export function buildChips(facets, opts = {}) {
  if (!facets) return [];
  const max = opts.max || DEFAULT_MAX;
  const total = Number(facets.total) || 0;
  const share = opts.folderShare ?? 0.3;
  const have = new Set((opts.pills || []).map((p) => p.raw));
  const capped = (opts.rankCap && total > opts.rankCap) || opts.tier === 'recent';
  const ok = (f) => f && f.raw && !have.has(f.raw) && f.count > 0;
  const out = [];
  const kinds = [...(facets.kinds || [])].filter(ok).sort((a, b) => b.count - a.count);
  const word = kindWordGroup(opts.text || '', opts.typeAliases);
  let kindWordChip = null;
  if (word) {
    const k = kinds.find((x) => x.value === word);
    if (k) kindWordChip = { raw: k.raw, label: `Only ${k.label}`, count: k.count, kindWord: true, removeWord: word, value: k.value };
  }
  if (kindWordChip) out.push(kindWordChip);
  if (kinds.length > 1) for (const k of kinds) if (!kindWordChip || k.raw !== kindWordChip.raw) out.push({ raw: k.raw, label: k.label, count: k.count });
  if (!capped) {
    const dates = (facets.dates || []).filter((d) => ok(d) && d.count < total);
    if (dates.length) {
      const best = [...dates].sort((a, b) => Math.min(b.count, total - b.count) - Math.min(a.count, total - a.count))[0];
      out.push({ raw: best.raw, label: best.label, count: best.count });
    }
    const folder = (facets.folders || []).filter(ok).sort((a, b) => b.count - a.count)[0];
    if (folder && total && folder.count / total >= share && folder.count < total) out.push({ raw: folder.raw, label: `In ${folder.label}`, count: folder.count });
    const lang = (facets.langs || []).filter(ok).sort((a, b) => b.count - a.count)[0];
    const hasCode = (facets.kinds || []).some((k) => k.value === 'code');
    if (lang && hasCode) out.push({ raw: lang.raw, label: lang.label, count: lang.count });
    const tag = (facets.tags || []).filter(ok).sort((a, b) => b.count - a.count)[0];
    const taken = new Set((facets.kinds || []).map((k) => k.label));                    // no second "Photos" next to the type
    const cat = (facets.cats || []).filter((c) => ok(c) && !taken.has(c.label)).sort((a, b) => b.count - a.count)[0];
    if (tag && (!cat || tag.count >= cat.count)) out.push({ raw: tag.raw, label: `Tagged ${tag.label}`, count: tag.count });
    else if (cat) out.push({ raw: cat.raw, label: cat.label, count: cat.count });
  }
  const seen = new Set();
  return out.filter((c) => (seen.has(c.raw) ? false : seen.add(c.raw))).slice(0, max);
}

/** Text with the first occurrence of a kind word removed (when its "Only Photos" chip is taken). */
export function withoutWord(text, word) {
  const re = new RegExp(`(^|\\s)${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=\\s|$)`, 'i');
  return String(text || '').replace(re, ' ').replace(/\s+/g, ' ').trim();
}

/** The kind groups in menu order, and the kinds inside Documents people look for by name. */
const GROUPS = [['photos', 'Photos'], ['videos', 'Videos'], ['audio', 'Audio'], ['documents', 'Documents'], ['code', 'Code'], ['archives', 'Archives'], ['other', 'Other']];
const SUBKINDS = [['pdf', 'PDFs'], ['spreadsheet', 'Spreadsheets'], ['presentation', 'Presentations']];
const DATE_OPTS = [['Today', 'date:today'], ['This week', 'date:this-week'], ['This month', 'date:this-month'],
  ['This year', 'date:this-year'], ['Last year', 'date:last-year']];
const SIZE_OPTS = [['Under 1 MB', 'size:<1mb'], ['Over 10 MB', 'size:>10mb'], ['Over 100 MB', 'size:>100mb'], ['Over 1 GB', 'size:>1gb']];
/** A category and the kind group that may hold the very same files (then only the group is offered). */
const CAT_GROUP = Object.freeze({ photo: 'photos', screenshot: 'photos', recording: 'audio', music: 'audio', 'screen-recording': 'videos', scan: 'documents', receipt: 'documents' });
const SUGGEST_MAX = 3;

/** True when an option with `count` of `total` files leaves some out and some in (unknown counts: offered). */
export function narrows(count, total) {
  if (count === undefined || count === null) return true;
  return count > 0 && (!(total > 0) || count < total);
}

/**
 * Options of the Type menu: [{raw, label, count, sub?, cat?}]. src = {total, kinds?, cats?, subs?}: kinds and cats as
 * in Facets, subs = {pdf: n, …} (left out: not counted yet, all offered). Without kinds (an engine that does not count) every group is offered. An active
 * option (isActive(raw)) always stays, so it can be taken off.
 */
export function typeOptions(src = {}, isActive = () => false) {
  const total = Number(src.total) || 0;
  const by = new Map((src.kinds || []).map((k) => [k.value, k]));
  const keep = (o) => isActive(o.raw) || narrows(o.count, total);
  const out = [];
  for (const [value, label] of GROUPS) {
    const k = by.get(value);
    if (src.kinds && !k) continue;
    if (!src.kinds && value === 'other') continue;
    const g = { raw: (k && k.raw) || `type:${value}`, label: (k && k.label) || label, count: k ? k.count : undefined };
    if (keep(g)) out.push(g);
    if (value !== 'documents') continue;
    for (const [id, name] of SUBKINDS) {
      const n = src.subs ? src.subs[id] : undefined;
      if (src.subs && n === undefined) continue;
      const o = { raw: `type:${id}`, label: name, count: n, sub: true };
      if (keep(o) && !(k && n === k.count && !isActive(o.raw))) out.push(o);
    }
  }
  for (const c of src.cats || []) {
    const g = by.get(CAT_GROUP[c.value]);
    const o = { raw: c.raw || `is:${c.value}`, label: c.label, count: c.count, cat: true };
    if (!isActive(o.raw) && ((g && g.count === c.count) || out.some((x) => x.label === o.label))) continue;   // no second "Photos"
    if (keep(o)) out.push(o);
  }
  return out;
}

/** One spelling per filter: 'type:Photo' and 'type:photos', 'tag:"tax"' and 'tag:tax' are the same. */
export function canonRaw(raw, typeAliases = null) {
  const m = /^(-?)([a-z]+):(.*)$/is.exec(String(raw || ''));
  if (!m) return String(raw || '').toLowerCase();
  const key = m[2].toLowerCase() === 'kind' ? 'type' : m[2].toLowerCase();
  let v = m[3].replace(/"/g, '').toLowerCase();
  if (key === 'type') v = ((typeAliases && typeAliases[v]) || v).replace(/^kind:/, '');
  return `${m[1]}${key}:${v}`;
}

/** The filter family of a pill: 'type' | 'date' | 'folder' | 'tag' | 'starred' | 'size' | 'lang' | 'scope' | null. */
export function familyOf(pill) {
  if (!pill) return null;
  const m = /^-?([a-z]+):(.*)$/i.exec(pill.raw || '');
  const key = String(pill.key || (m && m[1]) || '').toLowerCase();
  if (key === 'scope') return 'scope';
  if (key === 'type' || key === 'kind' || key === 'ext') return 'type';
  if (key === 'date' || key === 'before' || key === 'after' || key === 'modified') return 'date';
  if (key === 'in') return 'folder';
  if (key === 'tag') return 'tag';
  if (key === 'size' || key === 'larger' || key === 'smaller') return 'size';
  if (key === 'lang' || key === 'language') return 'lang';
  if (key === 'is') {
    const v = String(pill.value || (m && m[2]) || '').toLowerCase();
    return ['favorite', 'starred', 'fav'].includes(v) ? 'starred' : CAT_GROUP[v] ? 'type' : null;
  }
  return null;
}

/**
 * Facets that agree with the list on screen. Files found only by meaning, and closest matches, are not in facets(q)
 * (words only): then the total is the list's, and without any word match the counts come from the hits themselves.
 */
export function shownFacets(facets, result) {
  if (!facets || !result || !(result.total > (facets.total || 0))) return facets;
  if (facets.total > 0 && result.tier !== 'closest') return { ...facets, total: result.total };
  const hits = result.hits || [];
  if (hits.length < result.total) return facets;
  const by = (of) => {
    const m = new Map();
    for (const x of hits) for (const v of [].concat(of(x) || [])) m.set(v, (m.get(v) || 0) + 1);
    return [...m].sort((a, b) => b[1] - a[1]);
  };
  const label = new Map(GROUPS);
  return { ...facets, total: result.total, kinds: by((x) => x.group).map(([v, n]) => ({ value: v, label: label.get(v) || v, count: n, raw: `type:${v}` })),
    tags: by((x) => x.tags).map(([v, n]) => ({ value: v, label: v, count: n, raw: `tag:"${v}"` })), langs: [], cats: [], folders: [], dates: null };
}

/** Suggestions worth showing: chips that narrow, without a category that equals its kind group. */
export function usefulChips(chips, facets) {
  const total = Number(facets && facets.total) || 0;
  const kinds = new Map(((facets && facets.kinds) || []).map((k) => [k.value, k.count]));
  return chips.filter((c) => {
    if (!narrows(c.count, total)) return false;
    const m = /^is:(.+)$/.exec(c.raw);
    return !(m && kinds.get(CAT_GROUP[m[1]]) === c.count);
  });
}

/** Query syntax for a From/To date range (§8.1 date ranges with `..`, before:/after:). */
export function dateRangeRaw(from, to) {
  const f = /^\d{4}-\d{2}-\d{2}$/.test(from || '') ? from : '';
  const t = /^\d{4}-\d{2}-\d{2}$/.test(to || '') ? to : '';
  if (f && t) return `date:${f}..${t}`;
  if (f) return `after:${f}`;
  if (t) return `before:${t}`;
  return '';
}

export function mount(ctx) {
  const { dom, keys, store, engine, fmt } = ctx;
  const { h, icon } = dom;
  const root = dom.slot('chips');
  if (!root) return () => {};
  const ctl = controller(ctx);
  let typeAliases = null;
  filetypes().then((ft) => { typeAliases = ft ? ft.typeAliases : null; render(); });

  const row = h('div', { class: 'chips' });
  dom.clear(root);
  root.appendChild(row);

  let current = [];                   // suggestions on screen
  let facets = null;                  // the last facets that arrived (kept while newer ones are on their way)
  let drawn = '';                     // what the row shows, so typing does not rebuild it (and drop the focus) for nothing
  const names = new Map([...GROUPS, ...SUBKINDS].map(([v, l]) => [`type:${v}`, l]).concat([...DATE_OPTS, ...SIZE_OPTS].map(([l, r]) => [r, l])));   // raw → label of every option seen, for the active buttons

  const pills = () => store.get('pills') || [];
  /** Index of the pill that says the same as `raw`, or -1. */
  const pillOf = (raw) => { const c = canonRaw(raw, typeAliases); return pills().findIndex((p) => canonRaw(p.raw, typeAliases) === c); };
  const isOn = (raw) => pillOf(raw) >= 0;
  const projects = () => projectsOf(store.get('roots'), store.get('skips'));
  /** A project is searched by its folder (in:…): its pill belongs to "Project", every other in: to "Folder". */
  const pillIndex = (family, list = projects()) => pills().findIndex((p) => !p.negated && (familyOf(p) === 'folder' && isProjectPill(p, list) ? 'project' : familyOf(p)) === family);
  const homeMode = () => !String(store.get('q') || '').trim() && !store.get('result');

  /** The whole library, from home(). */
  function librarySource() {
    const home = store.get('home') || {};
    const kinds = home.kinds && home.kinds.length ? home.kinds : null;
    const shelves = (home.shelves || []).filter((x) => /^is:/.test(x.query || '') && x.query !== 'is:favorite');
    return { total: kinds ? kinds.reduce((n, k) => n + k.count, 0) : 0, kinds, cats: shelves.map((x) => ({ value: x.query.slice(3), label: x.label, count: x.count, raw: x.query })),
      dates: null, folders: null, tags: (home.tags || []).map((t) => ({ value: t.name, label: t.name, count: t.count, raw: tagRaw(t.name) })), langs: home.langs || [] };
  }
  /** What the buttons and menus count from: facets of the query, or the whole library on Home. */
  function source() {
    const f = facets;
    if (homeMode() || !f) return librarySource();
    return { total: f.total, kinds: f.kinds || [], cats: f.cats || [], dates: f.dates === null ? null : f.dates || [], folders: f.folders || [], tags: f.tags || [], langs: f.langs || [] };
  }
  const tagRaw = (name) => `tag:"${String(name).replace(/"/g, '')}"`;
  const starredInLibrary = () => {
    const home = store.get('home') || {};
    const s = (home.shelves || []).find((x) => x.query === 'is:favorite');
    return Boolean(s && s.count > 0);
  };

  function activeLabel(pill) {
    const known = names.get(canonRaw(pill.raw, typeAliases));
    return known || String(pill.label || pill.raw).replace(/^(Type|Tag|Tagged|Folder|In|Kind|Lang|Language|Size|Date)(:| )\s*/i, '');
  }

  // ------------------------------------------------------------------ the row
  /** {buttons:[{id, label, active?, value?, i?}], chips} for what is on screen now, or null for no bar. */
  function model() {
    if (homeMode() && !(store.get('roots') || []).length) return null;
    const src = source();
    const has = (list) => (list || []).some((o) => narrows(o.count, src.total));
    const buttons = [];
    const add = (id, label, family, useful) => {
      const i = pillIndex(family);
      if (i < 0 && !useful) return;
      buttons.push({ id, label, i, active: i >= 0, value: i >= 0 ? activeLabel(pills()[i]) : '' });
    };
    const opts = typeOptions({ ...src, subs: {} });
    add('type', 'Type', 'type', opts.length > 0 || (src.kinds || []).some((k) => k.value === 'documents'));
    add('date', 'Date', 'date', src.dates ? has(src.dates) : true);
    add('folder', 'Folder', 'folder', src.folders ? has(src.folders) : true);
    const code = (src.kinds || []).find((k) => k.value === 'code');
    add('project', 'Project', 'project', projects().length > 0 && Boolean(code && code.count) && (homeMode() || src.total > 1));
    add('tag', 'Tag', 'tag', has(src.tags));
    const star = pillIndex('starred');
    if (star >= 0 || (starredInLibrary() && (homeMode() || src.total > 1))) buttons.push({ id: 'starred', label: 'Starred', i: star, active: star >= 0, toggle: true });
    return { buttons, more: true, moreOn: ['size', 'lang', 'scope'].some((f) => pillIndex(f) >= 0) };
  }

  function visible() { return Boolean(!homeMode() || (store.get('home') && (store.get('roots') || []).length)); }

  function suggestions() {
    if (homeMode()) return [];
    const result = store.get('result');
    const f = store.get('facets') && facets;
    const fresh = f && result && (f.q === undefined || f.q === result.q || f.q === store.get('q'));
    if (!fresh) return result && !f ? [] : current.filter((c) => !isOn(c.raw));
    const info = engine.info || {};
    return usefulChips(buildChips(f, { pills: pills(), text: store.get('text'), typeAliases, rankCap: info.limits && info.limits.rankCap, tier: result.tier }), f).slice(0, SUGGEST_MAX);
  }

  function render() {
    const got = store.get('facets');
    const shown = store.get('result');
    if (got) facets = shown && (got.q === undefined || got.q === shown.q || got.q === store.get('q')) ? shownFacets(got, shown) : got;
    if (homeMode()) facets = null;
    const m = visible() ? model() : null;
    current = m ? suggestions() : [];
    const sig = JSON.stringify([m, current]);
    if (sig === drawn) return;
    drawn = sig;
    const focused = row.contains(document.activeElement) ? document.activeElement.dataset.fb : null;
    dom.clear(row);
    root.hidden = !m;
    if (!m) return;
    for (const b of m.buttons) row.appendChild(button(b));
    const alone = !m.buttons.length;                 // a single file: "Filters" in words, not three dots on their own
    const more = h('button', { type: 'button', class: ['chip', 'chip-more', alone && 'fb-btn', m.moreOn && 'on'], 'data-fb': 'more', 'aria-haspopup': 'dialog', 'aria-expanded': 'false',
      'aria-label': 'More filters', title: 'More filters (F)' }, alone ? [icon('sliders'), h('span', null, 'Filters')] : icon('more'));
    more.addEventListener('click', (ev) => { ev.stopPropagation(); toggle('more', more); });
    row.appendChild(more);
    if (current.length) {
      const box = h('div', { class: 'fb-sugg', role: 'group', 'aria-label': 'Suggested filters' });
      current.forEach((c, i) => box.appendChild(chip(c, i)));
      row.appendChild(box);
    }
    if (focused) { const el = row.querySelector(`[data-fb="${focused}"]`); if (el) el.focus({ preventScroll: true }); }
    markOpen();
  }

  function button(b) {
    if (b.toggle) {
      const el = h('button', { type: 'button', class: ['chip', 'fb-btn', b.active && 'on'], 'data-fb': b.id, 'aria-pressed': String(b.active) }, icon(b.active ? 'star-fill' : 'star'), h('span', null, b.label));
      el.addEventListener('click', () => { if (b.active) ctl.removePill(b.i); else ctl.addFilter('is:favorite', 'Starred'); });
      return el;
    }
    const open = h('button', { type: 'button', class: b.active ? 'fb-open' : ['chip', 'fb-btn'], 'data-fb': b.id, 'aria-haspopup': 'menu', 'aria-expanded': 'false' },
      h('span', { class: 'fb-label' }, b.active ? `${b.label}: ${b.value}` : b.label), b.active ? null : icon('chevron-down', { class: 'fb-chev' }));
    open.addEventListener('click', (ev) => { ev.stopPropagation(); toggle(b.id, open); });
    if (!b.active) return open;
    const x = h('button', { type: 'button', class: 'fb-x', 'aria-label': `Remove ${b.label}: ${b.value}`, title: 'Remove' }, icon('x'));
    x.addEventListener('click', () => { focusAfter = b.id; ctl.removePill(pillIndex(FAMILY[b.id])); });
    return h('span', { class: 'chip on fb-btn fb-on', 'data-fb-active': b.id }, open, x);
  }
  const FAMILY = { type: 'type', date: 'date', folder: 'folder', project: 'project', tag: 'tag' };
  let focusAfter = null;

  function chip(c, i) {
    names.set(canonRaw(c.raw, typeAliases), c.label.replace(/^(Only|Tagged|In) /, ''));
    const b = h('button', { type: 'button', class: ['chip', 'fb-chip', c.kindWord && 'chip-kindword'], 'data-raw': c.raw,
      title: i === 0 ? `${c.raw}  (→ in the search field)` : c.raw, 'aria-label': `${c.label}, ${fmt.plural(c.count, 'file')}`,
      'aria-keyshortcuts': i === 0 ? 'ArrowRight' : null },
    h('span', { class: 'chip-label' }, c.label), h('span', { class: 'chip-count' }, fmt.count(c.count)));
    b.addEventListener('click', () => take(c));
    return b;
  }
  function take(c) {
    if (c.removeWord) store.set({ text: withoutWord(store.get('text'), c.removeWord) });
    ctl.addFilter(c.raw, c.label.replace(/^Only /, ''));
  }
  root.addEventListener('sift:accept-chip', (ev) => {
    if (current.length) { ev.preventDefault(); take(current[0]); }
  });

  // ------------------------------------------------------------------ menus
  let pop = null;
  let openId = null;
  let seq = 0;
  function markOpen() { for (const b of row.querySelectorAll('[aria-expanded]')) b.setAttribute('aria-expanded', String(b.dataset.fb === openId)); }
  function toggle(id, el) {
    if (openId === id) { store.set({ popover: null }); return; }
    const r = el.getBoundingClientRect();
    store.set({ popover: { kind: 'filterbar', anchor: { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }, args: { menu: id } } });
  }
  function closePop() { seq++; openId = null; if (pop) { pop.remove(); pop = null; } markOpen(); }
  function dismiss(refocus = true) {
    const id = openId;
    store.set({ popover: null });
    const el = refocus && id && row.querySelector(`[data-fb="${id}"]`);
    if (el) el.focus({ preventScroll: true });
  }

  /** Choose an option: replaces the filter of its family (a tag is added to the others), or removes it when active. */
  function choose(id, o, on) {
    names.set(canonRaw(o.raw, typeAliases), o.label);
    dismiss();
    const at = pillOf(o.raw);
    if (on && at >= 0) { ctl.removePill(at); return; }
    // one place at a time: a project replaces the folder filter and the other way round
    const i = id === 'tag' ? -1 : [id, { folder: 'project', project: 'folder' }[id]].map((f) => (f ? pillIndex(f) : -1)).find((k) => k >= 0) ?? -1;
    if (i >= 0) ctl.replacePill(i, o.raw, o.label); else ctl.addFilter(o.raw, o.label);
  }

  function item(id, o) {
    names.set(canonRaw(o.raw, typeAliases), o.label);
    const on = isOn(o.raw);
    const b = h('button', { type: 'button', role: id === 'tag' ? 'menuitemcheckbox' : 'menuitemradio', 'aria-checked': String(on), tabindex: '-1',
      class: ['menu-item', 'fb-item', o.sub && 'fb-sub', on && 'on'], 'data-raw': o.raw },
    h('span', { class: 'fb-check', 'aria-hidden': 'true' }, on ? icon('check') : null), h('span', { class: 'fb-name' }, o.label),
    o.count !== undefined && o.count !== null ? h('span', { class: 'menu-key' }, fmt.count(o.count)) : null);
    b.addEventListener('click', () => choose(id, o, on));
    return b;
  }

  /** The counts for a menu: without its own active filter, else "Type: PDFs" would only ever offer PDFs. */
  async function sourceFor(family) {
    const i = pillIndex(family);
    const q = composeQ(pills().filter((p, k) => k !== i), store.get('text'));
    const f = store.get('facets');
    if (!q.trim() && (store.get('home') || {}).kinds) return { src: librarySource(), q };
    if (i < 0 && (homeMode() || (f && f.q === q))) return { src: source(), q };
    try { return { src: await engine.facets(q, { channel: 'filterbar' }), q }; } catch { return { src: source(), q }; }
  }
  async function subCounts(q) {
    const subs = {};
    await Promise.all(SUBKINDS.map(async ([id]) => {
      try {
        const r = await engine.search(`type:${id}${q.trim() ? ' ' + q : ''}`, { mode: 'submit', sort: 'newest', offset: 0, limit: 1, noCorrect: true, channel: `filterbar-${id}` });
        subs[id] = r.tier === 'closest' ? 0 : r.total;
      } catch { /* not offered */ }
    }));
    return subs;
  }

  function fill(id, src) {
    const useful = (l) => (l || []).filter((o) => isOn(o.raw) || narrows(o.count, src.total));
    if (id === 'type') {
      const list = typeOptions(src, isOn);
      const cats = list.filter((o) => o.cat);
      return [...list.filter((o) => !o.cat).map((o) => item(id, o)), cats.length ? h('div', { class: 'menu-sep', role: 'separator' }) : null, ...cats.map((o) => item(id, o))];
    }
    if (id === 'date') {
      const list = src.dates ? useful(src.dates) : DATE_OPTS.map(([label, r]) => ({ label, raw: r }));
      return [...list.map((o) => item(id, o)), list.length ? h('div', { class: 'menu-sep', role: 'separator' }) : null, dateRange()];
    }
    if (id === 'folder') return folderList(src).map((o) => item(id, o));
    if (id === 'tag') return useful(src.tags).slice(0, 40).map((o) => item(id, { ...o, raw: o.raw || tagRaw(o.label) }));
    return [];
  }
  let libFolders = [];
  function folderList(src) {
    const act = pills()[pillIndex('folder')];
    const list = src.folders ? src.folders.filter((f) => narrows(f.count, src.total) || isOn(f.raw)) : libFolders;
    if (act && !list.some((f) => isOn(f.raw))) return [{ raw: act.raw, label: activeLabel(act) }, ...list];
    return list;
  }
  /** On Home: the folders in Sift (when there are several) and what is directly inside them. */
  async function loadFolders() {
    const roots = (store.get('roots') || []).slice(0, 8);
    const out = roots.length > 1 ? roots.map((r) => ({ label: r.name, raw: `in:${quoteValue(shownPath(r.path || '/' + r.name))}` })) : [];
    const subs = await Promise.all(roots.slice(0, 4).map((r) => Promise.resolve().then(() => engine.listFolders(r.id, '')).then((l) => (l || []).slice(0, 20)
      .map((f) => ({ label: f.name, raw: `in:${quoteValue(`${r.name}/${f.rel || f.name}`)}` }))).catch(() => [])));
    libFolders = [...out, ...subs.flat()].slice(0, 30);
  }

  function dateRange() {
    const from = h('input', { type: 'date', class: 'field mf-date', 'aria-label': 'From date' });
    const to = h('input', { type: 'date', class: 'field mf-date', 'aria-label': 'To date' });
    const apply = () => {
      const raw = dateRangeRaw(from.value, to.value);
      if (!raw) { from.focus(); return; }
      const i = pillIndex('date');
      dismiss();
      if (i >= 0) ctl.replacePill(i, raw); else ctl.addFilter(raw);
    };
    const box = h('div', { class: 'mf-range' }, h('label', null, 'From', from), h('label', null, 'To', to), h('button', { type: 'button', class: 'btn sm mf-apply', onclick: apply }, 'Apply'));
    box.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' && ev.target.matches('input')) { ev.preventDefault(); apply(); } });
    return box;
  }

  // ⋯: Size, Language, Found in
  function section(title, ...children) {
    return h('section', { class: 'mf-sec' }, h('h3', { class: 'menu-label mf-title' }, title), h('div', { class: 'mf-opts' }, children));
  }
  function opt(family, label, raw, extra) {
    names.set(canonRaw(raw, typeAliases), label);
    const on = isOn(raw);
    return h('button', { type: 'button', class: ['chip', 'mf-opt', on && 'on'], 'aria-pressed': String(on), 'data-raw': raw, onclick: () => choose(family, { raw, label }, on) },
      label, extra ? h('span', { class: 'chip-count' }, extra) : null);
  }
  function morePanel() {
    const src = source();
    const sp = pills().find((x) => familyOf(x) === 'scope');
    const scope = sp ? sp.value : null;
    const found = h('div', { class: 'mf-found', role: 'radiogroup', 'aria-label': 'Found in' },
      [[null, 'Anywhere'], ...Object.entries(SCOPES).map(([k, s]) => [k, s.found])].map(([k, label]) =>
        h('button', { type: 'button', role: 'radio', class: ['chip', 'mf-opt', scope === k && 'on'], 'aria-checked': String(scope === k), 'data-scope': k || 'anywhere',
          onclick: () => { dismiss(); if (scope !== k) ctl.setScope(k); } }, label)));
    const hasWords = plainWords(store.get('text')).length > 0;
    const langs = (src.langs || []).filter((l) => narrows(l.count, src.total) || isOn(l.raw)).slice(0, 12);
    return h('div', { class: 'popover p11-pop mf', role: 'dialog', 'aria-label': 'More filters' },
      section('Size', SIZE_OPTS.map(([l, r]) => opt('size', l, r))),
      langs.length ? section('Language', langs.map((l) => opt('lang', l.label, l.raw, fmt.count(l.count)))) : null,
      h('section', { class: 'mf-sec' }, h('h3', { class: 'menu-label mf-title' }, 'Found in'), found,
        hasWords ? null : h('p', { class: 'muted mf-note' }, 'Type a word first. This chooses where Sift looks for it.')));
  }

  function projectList(moved) {
    const at = [pillIndex('project'), pillIndex('folder')];
    return projectMenu(ctx, { projects: projects(), pills: pills().filter((p, k) => !at.includes(k)), text: store.get('text'), isOn, choose: (o, on) => choose('project', o, on), moved });
  }

  async function renderPop() {
    const p = store.get('popover');
    closePop();
    if (!p || p.kind !== 'filterbar') return;
    const id = (p.args && p.args.menu) || 'more';
    const my = ++seq;
    openId = id;
    const own = id === 'more' || id === 'project';                                 // these fill themselves
    const el = id === 'more' ? morePanel() : id === 'project' ? projectList(() => place(el, p.anchor)) : h('div', { class: 'menu p11-pop fb-menu', role: 'menu', 'aria-label': id[0].toUpperCase() + id.slice(1) });
    if (!own) fillMenu(el, id, source());
    pop = el;
    el.addEventListener('keydown', onMenuKey);
    document.body.appendChild(el);
    place(el, p.anchor);
    markOpen();
    focusFirst(el);
    if (own) return;
    const { src, q } = await sourceFor(id);
    if (my !== seq || pop !== el) return;
    const refresh = (x) => { fillMenu(el, id, x); place(el, p.anchor); };
    refresh(src);
    if (id === 'type') {
      const subs = await subCounts(q);
      if (my === seq && pop === el) refresh({ ...src, subs });
    } else if (id === 'folder' && !src.folders) {
      await loadFolders();
      if (my === seq && pop === el) refresh(src);
    }
  }
  function fillMenu(el, id, src) {
    const at = el.contains(document.activeElement) ? document.activeElement.dataset.raw : undefined;
    if (at === undefined && el.contains(document.activeElement)) return;             // a date is being typed
    const kids = fill(id, src).filter(Boolean);
    dom.clear(el);
    el.append(...(kids.length ? kids : [h('p', { class: 'muted fb-none' }, id === 'folder' ? 'Looking for folders…' : 'Nothing to narrow by.')]));
    if (at !== undefined) (([...el.querySelectorAll('.fb-item')].find((b) => b.dataset.raw === at)) || el.querySelector('.fb-item') || el).focus();
    else if (pop === el) focusFirst(el);
  }
  function focusFirst(el) {
    const b = el.querySelector('.fb-item[aria-checked="true"], .mf-opt.on') || el.querySelector('.fb-item, .mf-opt, input');
    if (b) b.focus({ preventScroll: true });
  }
  function onMenuKey(ev) {
    if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); dismiss(); return; }
    if (!pop || pop.classList.contains('mf')) return;
    if (ev.key === 'Tab') {
      // only the date range has more than the option list to tab through
      if (!pop.querySelector('.mf-range')) { ev.preventDefault(); dismiss(); }
      return;
    }
    if (ev.target.matches('input')) return;
    const btns = [...pop.querySelectorAll('.fb-item')];
    const k = btns.indexOf(document.activeElement);
    const j = ev.key === 'ArrowDown' ? (k + 1) % btns.length : ev.key === 'ArrowUp' ? (k - 1 + btns.length) % btns.length
      : ev.key === 'Home' ? 0 : ev.key === 'End' ? btns.length - 1 : -1;
    if (j >= 0 && btns[j]) { ev.preventDefault(); ev.stopPropagation(); btns[j].focus(); }
  }
  const onDocDown = (ev) => {
    const btn = ev.target.closest && ev.target.closest('.view-chips [aria-expanded]');
    if (pop && !pop.contains(ev.target) && !btn) store.set({ popover: null });
  };
  document.addEventListener('mousedown', onDocDown, true);

  const offs = [
    ...['facets', 'result', 'pills', 'q', 'home', 'roots', 'skips'].map((k) => store.on(k, () => {
      render();
      if (focusAfter) { const el = row.querySelector(`[data-fb="${focusAfter}"]`); focusAfter = null; if (el) el.focus({ preventScroll: true }); }
    })),
    store.on('popover', renderPop),
  ];
  render();

  const off = KEYS.map((k) => keys.register(k.combo, () => {
    const b = row.querySelector('.chip-more');
    if (!b) return false;
    if (openId !== 'more') toggle('more', b);
    return true;
  }, { scope: k.scope, label: k.label, owner: 'P11' }));
  return () => {
    off.forEach((f) => f()); offs.forEach((f) => f());
    document.removeEventListener('mousedown', onDocDown, true);
    closePop();
    dom.clear(root);
  };
}
