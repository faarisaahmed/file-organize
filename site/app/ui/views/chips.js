// View 'chips' (docs/SPEC.md §3.3 suggestion chip row and "More filters…", §3.2 kind words). Owner: P11.
// Built only from facets(q) (store.facets). A chip click appends its raw filter to q as a pill and re-runs.
// → at the end of the search field's text accepts the first chip (topbar dispatches 'sift:accept-chip' on this view's
// slot). Tab is left to move focus (WCAG 3.2.2: leaving a field never changes the query).

import { controller } from './preview/_search.js';
import { kindWordGroup, quoteValue, SCOPES, plainWords } from './preview/_query.js';
import { place, filetypes } from './preview/_common.js';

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
    const cat = (facets.cats || []).filter(ok).sort((a, b) => b.count - a.count)[0];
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

const TYPE_OPTS = [['Photos', 'type:photos'], ['Videos', 'type:videos'], ['Audio', 'type:audio'], ['Documents', 'type:documents'],
  ['PDFs', 'type:pdf'], ['Code', 'type:code'], ['Archives', 'type:archives']];
const DATE_OPTS = [['Today', 'date:today'], ['This week', 'date:this-week'], ['This month', 'date:this-month'],
  ['This year', 'date:this-year'], ['Last year', 'date:last-year']];
const SIZE_OPTS = [['Under 1 MB', 'size:<1mb'], ['Over 10 MB', 'size:>10mb'], ['Over 100 MB', 'size:>100mb'], ['Over 1 GB', 'size:>1gb']];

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
  const ctl = controller(ctx);
  let typeAliases = null;
  const constantsMax = DEFAULT_MAX;
  filetypes().then((ft) => { typeAliases = ft ? ft.typeAliases : null; render(); });

  const row = h('div', { class: 'chips', role: 'toolbar', 'aria-label': 'Suggestions' });
  const more = h('button', { type: 'button', class: 'chip chip-more', 'aria-haspopup': 'dialog', title: 'More filters (F)' }, icon('filter'), h('span', null, 'More filters…'));
  if (root) { dom.clear(root); root.appendChild(row); }

  let current = [];

  function take(c) {
    if (c.removeWord) {
      const text = withoutWord(store.get('text'), c.removeWord);
      store.set({ text });
    }
    ctl.addFilter(c.raw, c.label.replace(/^Only /, ''));
  }

  function visible() {
    return Boolean(String(store.get('q') || '').trim() || store.get('result'));
  }

  function render() {
    dom.clear(row);
    if (!visible()) { if (root) root.hidden = true; current = []; return; }
    if (root) root.hidden = false;
    const facets = store.get('facets');
    const result = store.get('result');
    const info = engine.info || {};
    const fresh = facets && result && (facets.q === undefined || facets.q === result.q || facets.q === store.get('q'));
    current = fresh ? buildChips(facets, {
      pills: store.get('pills'), text: store.get('text'), typeAliases, max: constantsMax,
      rankCap: info.limits && info.limits.rankCap, tier: result && result.tier,
    }) : [];
    current.forEach((c, i) => {
      const b = h('button', { type: 'button', class: ['chip', c.kindWord && 'chip-kindword'], 'data-raw': c.raw,
        title: i === 0 ? `${c.raw}  (→ in the search field)` : c.raw, 'aria-label': `${c.label}, ${fmt.count(c.count)} files`,
        'aria-keyshortcuts': i === 0 ? 'ArrowRight' : null },
      h('span', { class: 'chip-label' }, c.label), h('span', { class: 'chip-count' }, c.kindWord ? `(${fmt.count(c.count)})` : fmt.count(c.count)));
      b.addEventListener('click', () => take(c));
      row.appendChild(b);
    });
    row.appendChild(more);
  }

  more.addEventListener('click', (ev) => { ev.stopPropagation(); openFilters(more); });

  if (root) root.addEventListener('sift:accept-chip', (ev) => {
    if (current.length) { ev.preventDefault(); take(current[0]); }
  });

  // ------------------------------------------------------------------ More filters… popover (§3.3)
  let pop = null;
  function openFilters(anchorEl) {
    const anchor = (anchorEl && anchorEl.isConnected ? anchorEl : more).getBoundingClientRect();
    store.set({ popover: { kind: 'filters', anchor, args: {} } });
  }
  function closePop() { if (pop) { pop.remove(); pop = null; } }

  function section(title, ...children) {
    return h('section', { class: 'mf-sec' }, h('h3', { class: 'mf-title' }, title), h('div', { class: 'mf-opts' }, children));
  }
  function opt(label, raw, extra) {
    const on = (store.get('pills') || []).some((p) => p.raw === raw);
    return h('button', { type: 'button', class: ['chip', 'mf-opt', on && 'on'], 'aria-pressed': String(on), 'data-raw': raw, onclick: () => {
      store.set({ popover: null });
      if (!on) ctl.addFilter(raw, label); else {
        const i = (store.get('pills') || []).findIndex((p) => p.raw === raw);
        if (i >= 0) ctl.removePill(i);
      }
    } }, label, extra ? h('span', { class: 'chip-count' }, extra) : null);
  }

  async function renderPop() {
    closePop();
    const p = store.get('popover');
    if (!p || p.kind !== 'filters') return;
    const facets = store.get('facets') || {};
    const roots = store.get('roots') || [];
    const scopePill = (store.get('pills') || []).find((x) => x.key === 'scope');
    const scope = scopePill ? scopePill.value : null;
    const tagsBox = h('div', { class: 'mf-opts' }, h('span', { class: 'muted' }, 'Loading tags…'));
    const from = h('input', { type: 'date', class: 'mf-date', 'aria-label': 'From date' });
    const to = h('input', { type: 'date', class: 'mf-date', 'aria-label': 'To date' });
    const applyRange = h('button', { type: 'button', class: 'mf-apply', onclick: () => {
      const raw = dateRangeRaw(from.value, to.value);
      if (!raw) return;
      store.set({ popover: null });
      ctl.addFilter(raw);
    } }, 'Apply');
    const folderOpts = [];
    for (const r of roots) {
      const path = r.path || ('/' + r.name);
      folderOpts.push(opt(r.name, `in:${quoteValue(path)}`));
    }
    for (const f of (facets.folders || [])) folderOpts.push(opt(f.label, f.raw, fmt.count(f.count)));
    const found = h('div', { class: 'mf-found', role: 'radiogroup', 'aria-label': 'Found in' },
      [[null, 'Anywhere'], ...Object.entries(SCOPES).map(([k, s]) => [k, s.found])].map(([k, label]) =>
        h('button', { type: 'button', role: 'radio', class: ['chip', 'mf-opt', scope === k && 'on'], 'aria-checked': String(scope === k), 'data-scope': k || 'anywhere',
          onclick: () => { store.set({ popover: null }); if (scope !== k) ctl.setScope(k); } }, label)));
    const hasWords = plainWords(store.get('text')).length > 0;
    pop = h('div', { class: 'p11-pop mf', role: 'dialog', 'aria-label': 'More filters' },
      section('Type', TYPE_OPTS.map(([l, r]) => opt(l, r))),
      section('Date', DATE_OPTS.map(([l, r]) => opt(l, r)), h('span', { class: 'mf-range' }, h('label', null, 'From ', from), h('label', null, 'to ', to), applyRange)),
      section('Size', SIZE_OPTS.map(([l, r]) => opt(l, r))),
      folderOpts.length ? section('Folder', folderOpts) : null,
      h('section', { class: 'mf-sec' }, h('h3', { class: 'mf-title' }, 'Tag'), tagsBox),
      (facets.langs || []).length ? section('Language', facets.langs.map((l) => opt(l.label, l.raw, fmt.count(l.count)))) : null,
      h('section', { class: 'mf-sec' }, h('h3', { class: 'mf-title' }, 'Found in'), found,
        hasWords ? null : h('p', { class: 'muted mf-note' }, 'Type a word first; this chooses where Sift looks for it.')),
      section('Starred', [opt('☆ Starred only', 'is:favorite')]));
    pop.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); store.set({ popover: null }); more.focus(); }
    });
    document.body.appendChild(pop);
    place(pop, p.anchor);
    const first = pop.querySelector('button');
    if (first) first.focus();
    try {
      const tags = await engine.listTags();
      if (!pop || !tagsBox.isConnected) return;
      dom.clear(tagsBox);
      if (!tags.length) tagsBox.appendChild(h('span', { class: 'muted' }, 'No tags yet.'));
      for (const t of tags.slice(0, 30)) tagsBox.appendChild(opt(t.name, `tag:${quoteValue(t.name)}`, fmt.count(t.count)));
      place(pop, p.anchor);
    } catch {
      dom.clear(tagsBox);
      tagsBox.appendChild(h('span', { class: 'muted' }, 'Tags are not available.'));
    }
  }
  const onDocDown = (ev) => {
    const p = store.get('popover');
    if (p && p.kind === 'filters' && pop && !pop.contains(ev.target) && !more.contains(ev.target)) store.set({ popover: null });
  };
  document.addEventListener('mousedown', onDocDown, true);

  const offs = [
    store.on('facets', render), store.on('result', render), store.on('pills', render), store.on('q', render),
    store.on('popover', renderPop),
  ];
  render();

  const off = KEYS.map((k) => keys.register(k.combo, () => { openFilters(more); return true; }, { scope: k.scope, label: k.label, owner: 'P11' }));
  return () => {
    off.forEach((f) => f()); offs.forEach((f) => f());
    document.removeEventListener('mousedown', onDocDown, true);
    closePop();
    if (root) dom.clear(root);
  };
}
