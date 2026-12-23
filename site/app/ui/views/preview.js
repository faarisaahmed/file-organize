// View 'preview': the inspector (docs/V2-PLAN.md §3.5.8; docs/SPEC.md §3.7 duplicates, §3.9 file states, §3.10 keys).
// Owner: W2-PREVIEW. One column on the pane itself, no cards inside cards:
//   kind tile · title · [Open] [star] [more]
//   filename · size · folder path (each segment filters with in:)
//   Why it matched   up to 3 of engine.matches(id, q), "+N more"; [ and ] step; click = jump
//   media            kind-specific, preview/<kind>.js
//   rename suggestion · facts · tags · duplicates · all text
// Two or more selected files show their summary instead (preview/_multi.js). While Quick Look (store `quicklook`) is
// open the pane pauses and catches up when it closes. All media URLs come from the async URL methods and are
// released when the preview changes or unmounts.

import { controller } from './preview/_search.js';
import { kindIcon, titleOf, menu, copyText, toast, act, openFile, isNarrow, constants } from './preview/_common.js';
import { moduleFor, loadModule, wordRanges, hasAnyText, openLabel, queryOf, whyMatches, whyItem, factPairs } from './preview/_inspector.js';
import { kindTile } from '../kinds.js';
import { applyCapabilities } from '../../engine/contract.js';
import { hitNeeds } from '../waiting.js';
import { quickLookName } from '../keys.js';
import { BIN, FILE_MANAGER, shownPath } from '../words.js';

export { moduleFor };

export const KEYS = [
  { combo: 'Space', scope: 'list', label: 'Quick Look' },
  { combo: 'ArrowRight', scope: 'list', label: 'Open preview' },
  { combo: 'ArrowLeft', scope: 'list', label: 'Close preview' },
  { combo: '[', scope: 'list', label: 'Previous match' },
  { combo: ']', scope: 'list', label: 'Next match' },
  { combo: 'K', scope: 'list', label: 'Play / pause' },
  { combo: 'Alt+Space', scope: 'list', label: 'Play / pause' },
  { combo: 'J', scope: 'list', label: 'Back 5 s' },
  { combo: 'L', scope: 'list', label: 'Forward 5 s' },
];

const WHY_SHOWN = 3;

function isActivatable(t) {
  return Boolean(t && t.closest && t.closest('button, a, input, select, textarea, summary, audio, video, [role="slider"], [contenteditable="true"]'));
}

/** Fields of a file shown by the preview's header, meta line and facts (a rename or move changes them). */
const CHROME_FIELDS = ['name', 'relPath', 'rootId', 'path', 'size', 'mtime', 'takenAt', 'smartTitle', 'junkName', 'kind', 'available', 'unavailableReason', 'pendingDeep', 'error'];
/** 'text' (re-render everything), 'chrome' (header, meta, notes, facts) or null (tags and star only). */
export function previewChange(before, after) {
  if (!before || !after) return 'text';
  if (JSON.stringify(after.textStats) !== JSON.stringify(before.textStats) || after.status !== before.status) return 'text';
  if (CHROME_FIELDS.some((k) => JSON.stringify(after[k]) !== JSON.stringify(before[k]))) return 'chrome';
  if (JSON.stringify(after.duplicates || []) !== JSON.stringify(before.duplicates || [])) return 'chrome';
  return null;
}

export function mount(ctx) {
  const { dom, keys, store, engine, fmt } = ctx;
  const { h, icon } = dom;
  const root = dom.slot('preview');
  const ctl = controller(ctx);
  const caps = engine.capabilities || {};
  const info = engine.info || {};
  const isMac = info.engine === 'mac';
  let minShow = 0.6;
  constants().then((c) => { if (c && c.labels) minShow = c.labels.minShowConfidence ?? 0.6; });

  const pane = h('div', { class: 'pv', 'aria-live': 'off' });
  if (root) {
    dom.clear(root);
    root.appendChild(pane);
    root.setAttribute('aria-label', 'Preview');
    root.setAttribute('role', 'region');
  }

  let token = 0;
  let urls = new Set();
  let view = null;
  let file = null;
  let matches = [];
  let matchIdx = -1;
  let matchEls = [];
  let shown = null;                    // what the pane shows: 'id' or 'ids:…' or null
  let builtFor = { id: null, q: null };
  const noRename = new Set();          // rename suggestions dismissed in this session

  function cleanup() {
    if (view && view.destroy) { try { view.destroy(); } catch { /* ignore */ } }
    view = null;
    for (const m of pane.querySelectorAll('audio, video')) { try { m.pause(); } catch { /* ignore */ } }
    for (const u of urls) Promise.resolve(engine.releaseUrl(u)).catch(() => {});
    urls = new Set();
  }

  function setBodyState() {
    const id = store.get('previewId');
    const resultsMode = Boolean(String(store.get('q') || '').trim() || store.get('result'));
    document.body.classList.toggle('has-preview', resultsMode || id != null);
    document.body.classList.toggle('preview-open', id != null);
    // opened outside results (a Home Recent row): the pane is not docked to a list, so it shows its × at any width
    document.body.classList.toggle('preview-home', id != null && !resultsMode);
  }

  /** Fade the new content in (.4 → 1, 120 ms) when another file is shown. */
  function crossfade() {
    pane.classList.remove('pv-swap');
    void pane.offsetWidth;
    pane.classList.add('pv-swap');
    if (root) root.scrollTop = 0;
  }

  function emptyState() {
    dom.clear(pane);
    const res = store.get('result');
    pane.appendChild(h('div', { class: 'empty pv-empty' },
      h('span', { class: 'empty-icon', 'aria-hidden': 'true' }, icon('eye')),
      h('p', { class: 'empty-text' }, res && res.total ? 'Select a file to see why it matched.' : 'Select a file to preview it.')));
  }

  function message(text) {
    dom.clear(pane);
    pane.appendChild(h('div', { class: 'empty pv-empty' }, h('p', { class: 'empty-text' }, text)));
  }

  // ------------------------------------------------------------------ parts
  function folderSegments(f) {
    const roots = store.get('roots') || [];
    const r = roots.find((x) => x.id === f.rootId);
    const segs = String(f.relPath || '').split('/').slice(0, -1);
    // the added folder itself is worth naming only when there are several (or the file sits right in it)
    const all = [r && (roots.length > 1 || !segs.length) ? r.name : null, ...segs].filter(Boolean);
    const out = [];
    all.forEach((s, i) => {
      if (i) out.push(h('span', { class: 'pv-crumb-sep', 'aria-hidden': 'true' }, '›'));
      out.push(h('button', { type: 'button', class: 'link pv-crumb', title: `Show everything in ${s}`, onclick: () => ctl.addFilter(`in:"${s.replace(/"/g, '')}"`, `In ${s}`) }, s));
    });
    return out;
  }

  function metaLine(f) {
    const parts = [];
    if (f.junkName && f.smartTitle) parts.push(h('span', { class: 'pv-fname' }, f.name));
    parts.push(h('span', null, fmt.bytes(f.size)));
    const crumbs = folderSegments(f);
    if (crumbs.length) parts.push(h('span', { class: 'pv-crumbs' }, crumbs));
    const out = [];
    parts.forEach((p, i) => { if (i) out.push(h('span', { class: 'sep', 'aria-hidden': 'true' }, '·')); out.push(p); });
    return h('div', { class: 'pv-meta' }, out);
  }

  function header(f) {
    const o = openLabel(f, caps);
    const open = h('button', { type: 'button', class: 'btn sm primary pv-open', title: o.title, onclick: () => doOpen() }, o.label);
    const star = h('button', { type: 'button', class: 'icon-btn pv-star', title: 'Star (S)' }, icon('star'));
    star.addEventListener('click', () => mutate(() => engine.setFavorite([f.id], !file.favorite)));
    const more = h('button', { type: 'button', class: 'icon-btn pv-more', 'aria-label': 'More actions', title: 'More actions', 'aria-haspopup': 'menu' }, icon('more'));
    more.addEventListener('click', () => menu(more, menuItems(more), { label: 'More actions', alignRight: true }));
    const close = h('button', { type: 'button', class: 'icon-btn pv-close', 'aria-label': 'Close preview', title: 'Close (←)' }, icon('x'));
    close.addEventListener('click', () => store.set({ previewId: null }));
    return h('div', { class: 'pv-head' },
      h('span', { class: 'pv-kicon', 'aria-hidden': 'true' }, kindTile(f, 28)),
      h('h2', { class: 'pv-title', id: 'pv-title', title: f.name }, titleOf(f)),
      h('div', { class: 'pv-headtools' }, open,
        h('button', { type: 'button', class: 'icon-btn pv-reveal', 'data-cap': 'revealInFileManager', hidden: !caps.revealInFileManager, 'aria-label': `Reveal in ${FILE_MANAGER}`, title: `Reveal in ${FILE_MANAGER}`,
          onclick: () => Promise.resolve(engine.reveal(f.id)).catch((e) => toast(ctx, `Couldn't show it: ${fmt.errorLabel(e.code)}`)) }, icon('reveal')),
        star, more, close));
  }

  function menuItems(anchor) {
    const f = file;
    const hasQ = Boolean(String(store.get('q') || '').trim());
    return [
      { label: quickLookName(caps), icon: 'eye', key: 'Space', run: () => quickLook(f.id) },
      { label: 'Rename…', run: () => act(ctx, 'rename', [f.id], anchor), hidden: !caps.renameFiles },
      { label: 'Move…', icon: 'folder', run: () => act(ctx, 'move', [f.id]), hidden: !caps.moveFiles },
      { label: 'Show all text', icon: 'text', run: () => showAllText(), hidden: !hasAnyText(f) },
      { label: 'Copy path', icon: 'copy', run: async () => { if (await copyText(shownPath(f.path))) toast(ctx, 'Path copied'); }, hidden: !isMac },
      hasQ ? 'sep' : null,
      { label: 'Save search', icon: 'bookmark', run: () => act(ctx, 'saveSearch'), hidden: !hasQ },
      { label: 'Copy query', icon: 'copy', run: async () => { if (await copyText(store.get('q'))) toast(ctx, 'Query copied'); }, hidden: !hasQ },
      caps.organize ? 'sep' : null,
      { label: caps.systemTrash ? `Move to ${BIN}` : 'Move to Sift Trash folder', icon: 'trash', danger: true, run: () => act(ctx, 'trash', [f.id], anchor), hidden: !caps.organize },
    ].filter(Boolean);
  }

  function statusNote(f) {
    const r = (store.get('roots') || []).find((x) => x.id === f.rootId);
    const note = (cls, ic, ...text) => h('div', { class: ['pv-status', cls], role: 'note' }, ic ? icon(ic) : null, h('span', null, text));
    if (f.status === 'missing') return note('warn', 'warning', 'This file was moved or deleted.');
    if (f.status === 'offline') return note('', 'offline', 'Connect ', h('em', null, (r && (r.volumeName || r.name)) || 'the drive'), ' to open this file.');
    if (r && r.kind === 'snapshot' && f.available === false) return note('', 'folder', 'Drop the folder again to play or open the original.');
    if (f.available === false && f.unavailableReason) return note('', 'info', f.unavailableReason);
    return null;
  }

  function whyCard() {
    matchEls = [];
    if (!matches.length) return null;
    const list = h('ol', { class: 'pv-why', 'aria-label': 'Why it matched' });
    const ui = { h, dom, fmt };
    matches.forEach((m, i) => {
      const b = whyItem(ui, m, () => jumpTo(i));
      matchEls.push(b);
      list.appendChild(h('li', { hidden: i >= WHY_SHOWN }, b));
    });
    // keyboard hint for stepping through the matches (hidden from screen readers: the Shortcuts sheet lists the keys)
    const hint = matches.length > 1
      ? h('span', { class: 'pv-keys', title: 'Press [ or ] to step through the matches', 'aria-hidden': 'true' }, h('kbd', { class: 'kbd' }, '['), h('kbd', { class: 'kbd' }, ']'))
      : null;
    const more = matches.length > WHY_SHOWN
      ? h('button', { type: 'button', class: 'pv-why-more', onclick: () => { const next = matchEls[WHY_SHOWN]; expandWhy(); if (next) next.focus(); } }, `+${fmt.count(matches.length - WHY_SHOWN)} more`)
      : null;
    return h('section', { class: 'card pv-whycard' }, h('h3', { class: 'pv-h' }, 'Why it matched', hint), list, more);
  }
  function expandWhy() {
    for (const li of pane.querySelectorAll('.pv-why > li[hidden]')) li.hidden = false;
    const more = pane.querySelector('.pv-why-more');
    if (more) more.remove();
  }

  /** Code matches show their source line, once the code is loaded. */
  function sourceLines() {
    if (!view || !view.lineText) return;
    matches.forEach((m, i) => {
      if (m.line == null || (m.kind !== 'code' && m.col !== 'symbols')) return;
      const line = view.lineText(m.line).trim();
      const snip = matchEls[i] && matchEls[i].querySelector('.pv-why-snip');
      if (!line || !snip) return;
      const words = [...new Set([...snip.querySelectorAll('mark')].map((x) => x.textContent.toLowerCase()).filter(Boolean))];
      dom.clear(snip);
      snip.classList.add('mono');
      snip.appendChild(dom.markedNodes(line, wordRanges(line, words)));
      matchEls[i].classList.remove('bare');
    });
  }

  function facts(f, langName) {
    const pairs = factPairs(f, { fmt, minShow, langName });
    const el = h('div', { class: 'pv-factsbox' });
    if (f.error) el.appendChild(h('div', { class: 'pv-err' }, icon('warning'), `Couldn't read inside: ${fmt.errorLabel(f.error)}`));
    else if (f.pendingDeep) {
      const need = hitNeeds(f, store.get('queue'));
      el.appendChild(need
        ? h('div', { class: 'pv-pending' }, icon('download'), h('span', null, `Needs the ${need} helper, a one-time download. `,
          h('button', { type: 'button', class: 'link', onclick: () => act(ctx, 'openSheet', 'activity') }, 'Get it')))
        : h('div', { class: 'pv-pending' }, h('span', { class: 'glyph glyph-pending', 'aria-hidden': 'true' }), h('span', null, 'Still reading this file. More will be searchable soon.')));
    }
    if (pairs.length) el.appendChild(h('dl', { class: 'pv-facts' }, pairs.map(([k, v]) => h('div', { class: 'pv-fact' }, h('dt', null, k), h('dd', null, v)))));
    return el;
  }

  function tagsRow(f) {
    const tags = f.tags || [];
    const sugg = (f.suggestedTags || []).filter((t) => !tags.includes(t));
    const row = h('div', { class: 'pv-tags', role: 'group', 'aria-label': 'Tags' });
    for (const t of tags) {
      row.appendChild(h('span', { class: 'chip tag' }, t,
        h('button', { type: 'button', class: 'chip-x', 'aria-label': `Remove tag ${t}`, title: 'Remove', onclick: () => mutate(() => engine.untagFiles([f.id], [t])) }, icon('x'))));
    }
    const add = h('button', { type: 'button', class: 'chip chip-add', title: 'Add a tag (T)', onclick: () => act(ctx, 'tag', [f.id], add) }, icon('plus'), 'Add tag');
    row.appendChild(add);
    for (const t of sugg) {
      row.appendChild(h('span', { class: 'chip sugg' },
        h('button', { type: 'button', class: 'chip-take', 'aria-label': `Add suggested tag ${t}`, title: 'Suggested: click to add', onclick: () => mutate(() => engine.tagFiles([f.id], [t])) }, icon('plus'), t),
        h('button', { type: 'button', class: 'chip-x', 'aria-label': `Dismiss suggestion ${t}`, title: 'Dismiss', onclick: () => mutate(() => engine.dismissLabel(f.id, t)) }, icon('x'))));
    }
    return row;
  }

  function dupBlock(f) {
    const d = f.duplicates || [];
    if (!d.length) return null;
    const links = d.map((x, i) => [i ? ', ' : '', h('button', { type: 'button', class: 'link', onclick: () => store.set({ previewId: x.id, selection: new Set([x.id]) }) },
      fmt.folderLabel(x.path, 2))]);
    return h('div', { class: 'pv-dups' }, h('span', null, 'Also at ', links),
      h('button', { type: 'button', class: 'link danger', 'data-cap': 'organize', hidden: !caps.organize, onclick: () => act(ctx, 'dedupe', { keepId: f.id }) }, 'Keep this one, trash the others'));
  }

  /** "Rename to X?" for camera and scanner names, asked for once the pane is up. */
  async function suggestRename(f, slot, my) {
    if (!f.junkName || !caps.renameFiles || noRename.has(f.id) || f.available === false) return;
    let s = null;
    try { s = ((await engine.suggestNames([f.id])) || [])[0]; } catch { s = null; }
    if (my !== token || !slot.isConnected || !s || !s.suggested || s.suggested === f.name) return;
    dom.clear(slot);
    const go = h('button', { type: 'button', class: 'pv-rename-go', onclick: () => act(ctx, 'rename', [f.id], go) }, icon('sparkle'),
      h('span', null, 'Rename to ', h('em', null, s.suggested), '?'));
    slot.append(go, h('button', { type: 'button', class: 'icon-btn sm pv-rename-x', 'aria-label': 'Dismiss the suggested name', title: 'Dismiss', onclick: () => { noRename.add(f.id); dom.clear(slot); } }, icon('x')));
  }

  async function langNameOf(f) {
    if (!f.lang) return null;
    try { const { languages } = await import('./preview/code.js'); const l = (await languages()).get(f.lang); return l ? l.name : null; } catch { return null; }
  }

  /** Everything below the media that a rename, a move or a tag can change. */
  function about(f, langName) {
    return h('div', { class: 'pv-about' }, h('div', { class: 'pv-rename' }), facts(f, langName), tagsRow(f), dupBlock(f));
  }

  /** The index has text for a picture, a scan or a page: offered collapsed, read when opened. */
  function allText(f) {
    const cols = [['content', 'Document text'], ['ocr', 'Text in the picture'], ['transcript', 'What was said']].filter(([c]) => (f.textStats || {})[c] > 0);
    if (f.kind === 'video') for (const c of cols) if (c[0] === 'ocr') c[1] = 'Text on screen';
    if (!cols.length) return null;
    const body = h('div', { class: 'pv-alltext-body' });
    const el = h('details', { class: 'pv-alltext' }, h('summary', null, icon('chevron-right'), 'All text'), body);
    const my = token;
    let loaded = false;
    el.addEventListener('toggle', async () => {
      if (!el.open || loaded) return;
      loaded = true;
      try {
        const { readingView } = await import('./preview/doc.js');
        for (const [col, label] of cols) {
          const v = await readingView(api(my), col, { compact: true, label });
          if (my !== token) return;
          const copy = h('button', { type: 'button', class: 'icon-btn sm', 'aria-label': `Copy: ${label}`, title: 'Copy' }, icon('copy'));
          copy.addEventListener('click', async () => { if (await copyText(v.el.querySelector('.pv-read-text')?.textContent || '')) toast(ctx, 'Text copied'); });
          body.append(h('div', { class: 'pv-alltext-head' }, h('h4', { class: 'pv-h' }, label), copy), v.el);
        }
      } catch (e) { loaded = false; body.replaceChildren(h('p', { class: 'muted' }, `The text couldn't be read: ${fmt.errorLabel(e && e.code)}.`)); }
    });
    return el;
  }
  function showAllText() {
    let el = pane.querySelector('.pv-alltext');
    if (!el && file) { el = allText(file); if (el) pane.appendChild(el); }
    if (!el) return;
    el.open = true;
    el.querySelector('summary').scrollIntoView({ block: 'nearest' });
  }

  // ------------------------------------------------------------------ actions
  async function doOpen() {
    if (!file) return;
    try { await openFile(ctx, file.id, file); } catch (e) { toast(ctx, `Couldn't open ${file.name}: ${fmt.errorLabel(e && e.code)}`); }
  }

  /** Native Quick Look on the Mac, the in-app viewer (views/quicklook.js) elsewhere. */
  function quickLook(id) {
    if (id == null) return false;
    if (caps.quickLook) { Promise.resolve(engine.quickLook(id)).catch(() => {}); return true; }
    store.set({ quicklook: id });
    return true;
  }

  async function mutate(fn) {
    const id = file && file.id;
    try { await fn(); } catch (e) { toast(ctx, `That didn't work: ${fmt.errorLabel(e && e.code)}`); return; }
    if (id == null || id !== store.get('previewId')) return;
    try {
      const f = await engine.getFile(id);
      if (!file || file.id !== id) return;
      file = f;
      refreshTags(f);
      syncStar();
    } catch { /* keep what is shown */ }
  }

  function refreshTags(f) {
    const old = pane.querySelector('.pv-tags');
    if (!old) return;
    const had = old.contains(document.activeElement);
    const row = tagsRow(f);
    old.replaceWith(row);
    if (had) row.querySelector('.chip-add').focus();
  }

  /**
   * The file changed on disk or in the index (rename, move, size) but its text did not: rebuild the header, the note
   * and the details in place. The media area keeps playing.
   */
  async function refreshChrome(f) {
    const my = token;
    file = f;
    pane.querySelector('.pv-head')?.replaceWith(header(f));
    pane.querySelector('.pv-meta')?.replaceWith(metaLine(f));
    pane.querySelector('.pv-status')?.remove();
    const st = statusNote(f);
    if (st) pane.querySelector('.pv-meta')?.after(st);
    applyCapabilities(pane, caps);
    syncStar();
    const langName = await langNameOf(f);
    if (my !== token || !file || file.id !== f.id) return;
    const el = about(f, langName);
    pane.querySelector('.pv-about')?.replaceWith(el);
    applyCapabilities(el, caps);
    suggestRename(f, el.querySelector('.pv-rename'), my);
  }

  function syncStar() {
    const star = pane.querySelector('.pv-star');
    if (!star || !file) return;
    const on = Boolean(file.favorite);
    if (star.classList.contains('on') !== on) star.replaceChildren(icon(on ? 'star-fill' : 'star'));
    star.classList.toggle('on', on);
    star.setAttribute('aria-pressed', String(on));
    star.setAttribute('aria-label', on ? 'Remove star' : 'Star');
  }

  function api(myToken) {
    return {
      ctx, engine, dom, h, icon, fmt, caps, info, file, matches, q: builtFor.q || '', kindIcon: (k) => kindIcon(k), kindTile,
      quickLook: () => quickLook(file && file.id),
      track: (u) => { if (u) urls.add(u); return u; },
      release: (u) => { if (u && urls.delete(u)) Promise.resolve(engine.releaseUrl(u)).catch(() => {}); },
      dead: () => myToken !== token,
    };
  }

  // ------------------------------------------------------------------ show
  async function showMulti(ids) {
    const my = ++token;
    cleanup();
    file = null; matches = []; matchEls = []; matchIdx = -1;
    shown = `ids:${ids.join(',')}`;
    builtFor = { id: null, q: null };
    const { renderMulti } = await import('./preview/_multi.js');
    if (my !== token) return;
    const el = await renderMulti(ctx, ids, { onTags: () => { if (my === token) showMulti(ids); } });
    if (my !== token) return;
    const same = Boolean(pane.querySelector('.pv-multi'));
    dom.clear(pane);
    pane.setAttribute('aria-labelledby', 'pv-multi-title');
    pane.appendChild(el);
    applyCapabilities(pane, caps);
    if (!same) crossfade();
  }

  async function show(id, opts = {}) {
    const my = ++token;
    const before = shown;
    cleanup();
    shown = id == null ? null : String(id);
    if (id == null) { file = null; matches = []; matchEls = []; builtFor = { id: null, q: null }; emptyState(); return; }
    if (!opts.quiet) Promise.resolve().then(() => engine.prioritize([id])).catch(() => {});
    const q = queryOf(store);
    builtFor = { id, q };
    let f;
    let found;
    try {
      [f, found] = await Promise.all([engine.getFile(id), whyMatches(engine, store, id, q)]);
    } catch (e) {
      if (my !== token) return;
      file = null;
      message(e && e.code === 'E_NOT_FOUND' ? 'This file is no longer in the index.' : `Couldn't load this file: ${fmt.errorLabel(e && e.code)}.`);
      return;
    }
    if (my !== token) return;
    file = f;
    matches = found;
    matchIdx = -1;
    const modName = moduleFor(f);
    const media = h('div', { class: 'pv-mediaslot', 'data-kind': modName }, h('div', { class: `pv-loading skeleton for-${modName}`, 'aria-hidden': 'true' }));
    dom.clear(pane);
    pane.setAttribute('aria-labelledby', 'pv-title');
    const st = statusNote(f);
    const why = whyCard();
    pane.append(...[header(f), metaLine(f), st, why, media].filter(Boolean));
    if (['image', 'pdf'].includes(modName)) { const t = allText(f); if (t) pane.appendChild(t); }
    syncStar();
    applyCapabilities(pane, caps);
    if (before !== shown) crossfade();

    langNameOf(f).then((langName) => {
      if (my !== token || !file || pane.querySelector('.pv-about')) return;
      const el = about(file, langName);
      media.after(el);
      applyCapabilities(el, caps);
      suggestRename(file, el.querySelector('.pv-rename'), my);
    });

    try {
      const mod = await loadModule(modName);
      if (my !== token) return;
      const v = await mod.render(api(my));
      if (my !== token) { if (v && v.destroy) v.destroy(); return; }
      view = v;
      dom.clear(media);
      media.appendChild(v.el);
      applyCapabilities(media, caps);
      sourceLines();
    } catch (e) {
      if (my !== token) return;
      console.warn(e);
      dom.clear(media);
      media.appendChild(h('p', { class: 'muted' }, `The preview couldn't be shown: ${fmt.errorLabel(e && e.code)}.`));
    }
  }

  /** Bring the pane in line with the store: nothing, one file, or the summary of a selection. */
  function sync() {
    setBodyState();
    if (store.get('quicklook') != null) return;
    const id = store.get('previewId');
    const sel = store.get('selection');
    if (id != null && sel && sel.size >= 2) {
      const ids = [...sel];
      if (shown !== `ids:${ids.join(',')}`) showMulti(ids);
      return;
    }
    if (shown !== (id == null ? null : String(id))) show(id);
  }

  function jumpTo(i) {
    if (!matches.length) return false;
    matchIdx = (i + matches.length) % matches.length;
    if (matchIdx >= WHY_SHOWN) expandWhy();
    matchEls.forEach((b, k) => { b.classList.toggle('current', k === matchIdx); b.setAttribute('aria-current', k === matchIdx ? 'true' : 'false'); });
    if (view && view.jump) Promise.resolve(view.jump(matches[matchIdx])).catch(() => {});
    return true;
  }

  function step(dir) {
    if (view && view.step && view.step(dir)) return true;
    if (matches.length) return jumpTo(matchIdx < 0 ? (dir > 0 ? 0 : matches.length - 1) : matchIdx + dir);
    return false;
  }

  function media() { return view && view.media ? view.media() : null; }

  // ------------------------------------------------------------------ store wiring
  let qTimer = null;
  const offs = [
    store.on('previewId', sync),
    store.on('selection', sync),
    store.on('quicklook', (id) => {
      if (id != null) { const m = media(); if (m && !m.paused) m.pause(); } else sync();
    }),
    store.on('result', (res) => {
      setBodyState();
      const id = store.get('previewId');
      if (id == null) { if (!file) emptyState(); return; }
      if (res && queryOf(store) !== builtFor.q && builtFor.id === id) {
        clearTimeout(qTimer);
        qTimer = setTimeout(() => {
          if (store.get('previewId') === id && builtFor.id === id && store.get('quicklook') == null && queryOf(store) !== builtFor.q) show(id, { quiet: true });
        }, 300);
      }
    }),
    store.on('q', setBodyState),
    store.on('libraryTick', (t) => {
      // a tick naming the previewed file, or naming none (it may be among them), re-reads it
      const id = store.get('previewId');
      if (id == null || !file || file.id !== id || !t || (t.ids && !t.ids.includes(id))) return;
      const my = token;
      engine.getFile(id).then((f) => {
        if (my !== token || !file || file.id !== id) return;
        const change = previewChange(file, f);
        if (change === 'text') show(id, { quiet: true });
        else if (change === 'chrome') refreshChrome(f);
        else { file = f; refreshTags(f); syncStar(); }
      }).catch((e) => {
        if (my === token && e && e.code === 'E_NOT_FOUND' && store.get('previewId') === id) show(id, { quiet: true });
      });
    }),
  ];
  emptyState();
  sync();

  // ------------------------------------------------------------------ keys (list scope)
  const reg = (combo, fn, label) => keys.register(combo, fn, { scope: 'list', label, owner: 'W2-PREVIEW' });
  const off = [
    reg('Space', (ev) => {
      if (ev && isActivatable(ev.target)) return false;
      return quickLook(store.get('previewId') ?? [...(store.get('selection') || [])][0]);
    }, 'Quick Look'),
    reg('ArrowRight', (ev) => {
      if (!isNarrow() || (ev && isActivatable(ev.target) && ev.target.tagName !== 'BUTTON')) return false;
      if (store.get('previewId') != null) return false;
      const id = [...(store.get('selection') || [])][0];
      if (id == null) return false;
      store.set({ previewId: id });
      return true;
    }, 'Open preview'),
    reg('ArrowLeft', (ev) => {
      // a focused player, slider or field uses ← itself (seek, move the caret); buttons do not
      if (ev && isActivatable(ev.target) && ev.target.tagName !== 'BUTTON') return false;
      if (!isNarrow() || store.get('previewId') == null) return false;
      store.set({ previewId: null });
      const l = document.getElementById('results-list');
      if (l) l.focus({ preventScroll: true });
      return true;
    }, 'Close preview'),
    reg('[', () => step(-1), 'Previous match'),
    reg(']', () => step(1), 'Next match'),
    reg('K', () => togglePlay(), 'Play / pause'),
    reg('Alt+Space', () => togglePlay(), 'Play / pause'),
    reg('J', () => nudge(-5), 'Back 5 s'),
    reg('L', () => nudge(5), 'Forward 5 s'),
  ];
  function togglePlay() {
    const m = media();
    if (!m) return false;
    if (m.paused) { const p = m.play(); if (p && p.catch) p.catch(() => {}); } else m.pause();
    return true;
  }
  function nudge(s) {
    const m = media();
    if (!m) return false;
    try { m.currentTime = Math.max(0, Math.min((m.duration || Infinity), m.currentTime + s)); } catch { /* ignore */ }
    return true;
  }

  return () => {
    off.forEach((f) => f()); offs.forEach((f) => f());
    clearTimeout(qTimer);
    token++;
    cleanup();
    if (root) dom.clear(root);
  };
}
