// View 'preview' (docs/SPEC.md §3.6, §3.7 duplicates, §3.9 file states, §3.10 keys, §3.13). Owner: P11.
// Skeleton for every kind:
//   Title (smart title or filename)                                        [☆]
//   filename · size · date (taken/modified) · folder path (each segment clickable → in:)
//   ┌ media area (kind-specific, ui/views/preview/<kind>.js) ┐
//   Why it matched ← up to 5 of engine.matches(id, q); [ and ] step; click = jump
//   Facts line · Tags [chip ×] [+ add] Suggested: [receipts +] · Also at … · [Open] [Reveal] [⋯]
// All media URLs come from the async URL methods and are released when the preview unmounts.

import { controller } from './preview/_search.js';
import { plainWords } from './preview/_query.js';
import { kindIcon, reasonIcon, titleOf, menu, copyText, toast, act, openFile, isNarrow, constants } from './preview/_common.js';
import { applyCapabilities } from '../../engine/contract.js';
import { hitNeeds } from '../waiting.js';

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

const KIND_MODULE = {
  image: 'image', design: 'image', pdf: 'pdf', document: 'doc', text: 'doc', ebook: 'doc', email: 'doc',
  presentation: 'doc', code: 'code', data: 'code', audio: 'audio', video: 'video', spreadsheet: 'sheet', archive: 'archive',
};
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Which preview module renders a file (§3.6 table). Unreadable / no text → 'other'. */
export function moduleFor(file) {
  const k = KIND_MODULE[file.kind] || 'other';
  const t = file.textStats || {};
  const hasText = (t.content || 0) + (t.ocr || 0) + (t.transcript || 0) > 0;
  if (k === 'image' || k === 'audio' || k === 'video') return k;
  if (k === 'pdf') return file.pages || hasText ? 'pdf' : 'other';
  if (!hasText) return 'other';
  return k;
}

function absDate(ts) {
  const d = new Date(Number(ts) * 1000);
  if (!Number.isFinite(d.getTime()) || !ts) return '';
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}, ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function isActivatable(t) {
  return Boolean(t && t.closest && t.closest('button, a, input, select, textarea, summary, audio, video, [contenteditable="true"]'));
}

/** Fields of a file shown by the preview's header, meta line and actions (a rename or move changes them). */
const CHROME_FIELDS = ['name', 'relPath', 'rootId', 'path', 'size', 'mtime', 'takenAt', 'smartTitle', 'junkName', 'kind', 'available', 'unavailableReason', 'pendingDeep', 'error'];
/** 'text' (re-render everything), 'chrome' (header, meta, notes, actions) or null (tags and star only). */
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
  let builtFor = { id: null, q: null };

  function cleanup() {
    if (view && view.destroy) { try { view.destroy(); } catch { /* ignore */ } }
    view = null;
    for (const u of urls) Promise.resolve(engine.releaseUrl(u)).catch(() => {});
    urls = new Set();
    for (const m of pane.querySelectorAll('audio, video')) { try { m.pause(); } catch { /* ignore */ } }
  }

  function setBodyState() {
    const id = store.get('previewId');
    const resultsMode = Boolean(String(store.get('q') || '').trim() || store.get('result'));
    document.body.classList.toggle('has-preview', resultsMode || id != null);
    document.body.classList.toggle('preview-open', id != null);
    // opened outside results (a Home Recent row): the pane is not docked to a list, so it shows its × at any width
    document.body.classList.toggle('preview-home', id != null && !resultsMode);
    if (id == null) document.body.classList.remove('preview-large');
  }

  function currentQ() {
    const res = store.get('result');
    const q = store.get('q') || '';
    return plainWords(store.get('text')).length || (res && res.terms && res.terms.length) ? q : '';
  }

  function emptyState() {
    dom.clear(pane);
    const res = store.get('result');
    pane.appendChild(h('div', { class: 'pv-empty' },
      h('div', { class: 'pv-empty-mark', 'aria-hidden': 'true' }, icon('search')),
      h('p', null, res && res.total ? 'Select a file to see why it matched.' : 'Select a file to preview it.'),
      h('p', { class: 'muted' }, '↑ ↓ to move · Enter to open · [ ] to step through matches')));
  }

  // ------------------------------------------------------------------ skeleton parts
  function folderSegments(f) {
    const roots = store.get('roots') || [];
    const r = roots.find((x) => x.id === f.rootId);
    const segs = String(f.relPath || '').split('/').slice(0, -1);
    const all = [r ? r.name : null, ...segs].filter(Boolean);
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
    if (f.takenAt) parts.push(h('span', { title: 'Taken' }, `Taken ${absDate(f.takenAt)}`));
    else if (f.mtime) parts.push(h('span', { title: 'Modified' }, `Modified ${absDate(f.mtime)}`));
    const crumbs = folderSegments(f);
    if (crumbs.length) parts.push(h('span', { class: 'pv-crumbs' }, crumbs));
    const out = [];
    parts.forEach((p, i) => { if (i) out.push(h('span', { class: 'sep', 'aria-hidden': 'true' }, '·')); out.push(p); });
    return h('div', { class: 'pv-meta' }, out);
  }

  function statusNote(f) {
    const roots = store.get('roots') || [];
    const r = roots.find((x) => x.id === f.rootId);
    if (f.status === 'missing') return h('div', { class: 'pv-status warn', role: 'note' }, icon('warning'), 'This file was moved or deleted.');
    if (f.status === 'offline') {
      const name = (r && (r.volumeName || r.name)) || 'the drive';
      return h('div', { class: 'pv-status', role: 'note' }, icon('offline'), 'Connect ', h('em', null, name), ' to open this file.');
    }
    if (r && r.kind === 'snapshot' && f.available === false) {
      return h('div', { class: 'pv-status', role: 'note' }, icon('folder'), 'Drop the folder again to play or open the original.');
    }
    if (f.available === false && f.unavailableReason) return h('div', { class: 'pv-status', role: 'note' }, f.unavailableReason);
    return null;
  }

  function factsLine(f, langName) {
    const facts = [];
    const labels = (f.labels || []).filter((l) => l.confidence >= minShow).map((l) => l.label);
    if (labels.length) facts.push(`Looks like ${labels.slice(0, 4).join(', ')}`);
    if (f.lang && f.group === 'code' && moduleFor(f) !== 'code') facts.push(langName || f.lang);
    if (f.pages) facts.push(`${fmt.count(f.pages)} ${f.pages === 1 ? 'page' : 'pages'}`);
    if (f.duration) facts.push(fmt.duration(f.duration));
    if (f.width && f.height) facts.push(`${f.width} × ${f.height}`);
    if (f.camera) facts.push(f.camera);
    if (f.gps) facts.push('Has location');
    const el = h('div', { class: 'pv-facts' }, facts.map((x, i) => [i ? h('span', { class: 'sep', 'aria-hidden': 'true' }, '·') : null, h('span', null, x)]));
    const need = !f.error && f.pendingDeep ? hitNeeds(f, store.get('queue')) : null;
    if (f.error) el.appendChild(h('div', { class: 'pv-err' }, icon('warning'), `Couldn't read inside: ${fmt.errorLabel(f.error)}`));
    else if (need) {
      el.appendChild(h('div', { class: 'pv-pending muted' }, h('span', { class: 'glyph glyph-needs', 'aria-hidden': 'true' }),
        `Needs the ${need} helper, a one-time download. `,
        h('button', { type: 'button', class: 'link', onclick: () => act(ctx, 'openSheet', 'activity') }, 'Get it')));
    } else if (f.pendingDeep) el.appendChild(h('div', { class: 'pv-pending muted' }, h('span', { class: 'glyph glyph-pending', 'aria-hidden': 'true' }), 'Still reading this file. More will be searchable soon.'));
    return facts.length || f.error || f.pendingDeep ? el : null;
  }

  function whyList() {
    matchEls = [];
    if (!matches.length) return null;
    const list = h('ol', { class: 'pv-why', 'aria-label': 'Why it matched' });
    matches.forEach((m, i) => {
      const snip = h('span', { class: 'pv-why-snip' });
      dom.setMarkedHtml(snip, m.snippetHtml || '');
      const b = h('button', { type: 'button', class: 'pv-why-item', 'data-kind': m.kind, onclick: () => jumpTo(i) },
        reasonIcon(m.kind, { class: 'pv-why-icon' }), h('span', { class: 'pv-why-label' }, fmt.reasonLabel(m)), snip);
      matchEls.push(b);
      list.appendChild(h('li', null, b));
    });
    // keyboard hint for stepping through the matches with [ and ] (only when there is more than one to step to);
    // drawn as two key caps so it reads as a hint, not as a stray "[ ]" (hidden from screen readers: the Shortcuts
    // sheet lists the keys)
    const hint = matches.length > 1
      ? h('span', { class: 'pv-keys', title: 'Press [ or ] to step through the matches', 'aria-hidden': 'true' }, h('kbd', null, '['), h('kbd', null, ']'))
      : null;
    return h('section', { class: 'pv-sec' }, h('h3', { class: 'pv-h' }, 'Why it matched', hint), list);
  }

  function tagsRow(f) {
    const tags = f.tags || [];
    const sugg = (f.suggestedTags || []).filter((t) => !tags.includes(t));
    const row = h('div', { class: 'pv-tags', 'aria-label': 'Tags' }, h('span', { class: 'pv-tags-label' }, icon('tag'), 'Tags'));
    for (const t of tags) {
      row.appendChild(h('span', { class: 'chip tag' }, t,
        h('button', { type: 'button', class: 'chip-x', 'aria-label': `Remove tag ${t}`, onclick: () => mutate(() => engine.untagFiles([f.id], [t])) }, '×')));
    }
    const add = h('button', { type: 'button', class: 'chip chip-add', onclick: () => act(ctx, 'tag', [f.id], add) }, '+ add');
    row.appendChild(add);
    if (sugg.length) {
      row.appendChild(h('span', { class: 'pv-sugg-label muted' }, 'Suggested:'));
      for (const t of sugg) {
        row.appendChild(h('span', { class: 'chip sugg' },
          h('button', { type: 'button', class: 'chip-take', 'aria-label': `Add tag ${t}`, onclick: () => mutate(() => engine.tagFiles([f.id], [t])) }, t, ' +'),
          h('button', { type: 'button', class: 'chip-x', 'aria-label': `Dismiss suggestion ${t}`, onclick: () => mutate(() => engine.dismissLabel(f.id, t)) }, '×')));
      }
    }
    return row;
  }

  function dupBlock(f) {
    const d = f.duplicates || [];
    if (!d.length) return null;
    const links = d.map((x, i) => [i ? ', ' : '', h('button', { type: 'button', class: 'link', onclick: () => store.set({ previewId: x.id, selection: new Set([x.id]) }) },
      fmt.folderLabel(x.path, 2))]);
    return h('div', { class: 'pv-dups' }, h('span', null, 'Also at: ', links),
      h('button', { type: 'button', class: 'link danger', 'data-cap': 'organize', hidden: !caps.organize, onclick: () => act(ctx, 'dedupe', { keepId: f.id }) }, 'Keep this one, trash the others'));
  }

  function actionsRow(f) {
    const open = h('button', { type: 'button', class: 'primary pv-open', onclick: () => doOpen() }, caps.openWithDefaultApp ? 'Open' : 'Open copy');
    const reveal = h('button', { type: 'button', class: 'pv-reveal', 'data-cap': 'revealInFileManager', hidden: !caps.revealInFileManager,
      onclick: () => Promise.resolve(engine.reveal(f.id)).catch((e) => toast(ctx, `Couldn't show it: ${fmt.errorLabel(e.code)}`)) }, icon('reveal'), 'Reveal');
    const more = h('button', { type: 'button', class: 'icon-btn pv-more', 'aria-label': 'More actions', 'aria-haspopup': 'menu' }, h('span', { class: 'dots', 'aria-hidden': 'true' }, '⋯'));
    more.addEventListener('click', () => menu(more, [
      { label: 'Rename…', run: () => act(ctx, 'rename', [f.id]), hidden: !caps.renameFiles },
      { label: 'Move…', run: () => act(ctx, 'move', [f.id]), hidden: !caps.moveFiles },
      { label: caps.systemTrash ? 'Move to Trash' : 'Move to Sift Trash folder', icon: 'trash', danger: true, run: () => act(ctx, 'trash', [f.id], more), hidden: !caps.organize },
      'sep',
      { label: 'Save search', icon: 'star', run: () => act(ctx, 'saveSearch'), hidden: !String(store.get('q') || '').trim() },
      { label: 'Copy path', run: async () => { if (await copyText(f.path)) toast(ctx, 'Path copied'); }, hidden: !isMac },
      { label: 'Show all text', icon: 'text', run: () => showAllText(), hidden: !hasAnyText(f) },
      { label: 'Copy query', run: async () => { if (await copyText(store.get('q'))) toast(ctx, 'Query copied'); }, hidden: !String(store.get('q') || '').trim() },
    ], { label: 'More actions' }));
    return h('div', { class: 'pv-actions' }, open, reveal, more);
  }

  function hasAnyText(f) { const t = f.textStats || {}; return (t.content || 0) + (t.ocr || 0) + (t.transcript || 0) > 0; }

  async function showAllText() {
    if (!file) return;
    let box = pane.querySelector('.pv-alltext');
    if (box) { box.remove(); return; }
    const myToken = token;
    const { readingView } = await import('./preview/doc.js');
    const cols = [['content', 'Document text'], ['ocr', 'Text in images & videos'], ['transcript', 'What was said']].filter(([c]) => (file.textStats || {})[c] > 0);
    box = h('section', { class: 'pv-sec pv-alltext' }, h('h3', { class: 'pv-h' }, 'All text'));
    pane.appendChild(box);
    for (const [col, label] of cols) {
      const v = await readingView(api(myToken), col, { compact: true, label });
      if (myToken !== token) return;
      box.append(h('div', { class: 'pv-subhead' }, label), v.el);
    }
    box.scrollIntoView({ block: 'nearest' });
  }

  async function doOpen() {
    if (!file) return;
    try { await openFile(ctx, file.id, file); } catch (e) { toast(ctx, `Couldn't open ${file.name}: ${fmt.errorLabel(e && e.code)}`); }
  }

  async function mutate(fn) {
    const id = file && file.id;
    try { await fn(); } catch (e) { toast(ctx, `That didn't work: ${fmt.errorLabel(e && e.code)}`); return; }
    if (id == null || id !== store.get('previewId')) return;
    try {
      const f = await engine.getFile(id);
      if (!file || file.id !== id) return;
      file = f;
      const old = pane.querySelector('.pv-tags');
      if (old) old.replaceWith(tagsRow(f));
      syncStar();
    } catch { /* keep what is shown */ }
  }

  /**
   * The file changed on disk or in the index (rename, move, size) but its text did not: rebuild the header text, the
   * meta line, the status note, facts, duplicates and the actions in place. The media area keeps playing.
   */
  async function refreshChrome(f) {
    const my = token;
    file = f;
    const title = pane.querySelector('#pv-title');
    if (title) title.textContent = titleOf(f);
    const kicon = pane.querySelector('.pv-kicon');
    if (kicon) { dom.clear(kicon); kicon.appendChild(kindIcon(f.kind)); }
    const meta = pane.querySelector('.pv-meta');
    if (meta) meta.replaceWith(metaLine(f));
    const oldSt = pane.querySelector('.pv-status');
    const st = statusNote(f);
    if (oldSt && st) oldSt.replaceWith(st); else if (oldSt) oldSt.remove(); else if (st) { const m = pane.querySelector('.pv-mediaslot'); if (m) m.before(st); }
    let langName = null;
    if (f.lang) {
      try { const { languages } = await import('./preview/code.js'); const m = await languages(); langName = m.get(f.lang) ? m.get(f.lang).name : null; } catch { /* ignore */ }
      if (my !== token || !file || file.id !== f.id) return;
    }
    const tags = pane.querySelector('.pv-tags');
    const oldFacts = pane.querySelector('.pv-facts');
    const facts = factsLine(f, langName);
    if (oldFacts && facts) oldFacts.replaceWith(facts); else if (oldFacts) oldFacts.remove(); else if (facts && tags) tags.before(facts);
    if (tags) tags.replaceWith(tagsRow(f));
    const oldDups = pane.querySelector('.pv-dups');
    const dups = dupBlock(f);
    const actions = pane.querySelector('.pv-actions');
    if (oldDups && dups) oldDups.replaceWith(dups); else if (oldDups) oldDups.remove(); else if (dups && actions) actions.before(dups);
    if (actions) actions.replaceWith(actionsRow(f));
    applyCapabilities(pane, caps);
    syncStar();
  }

  function syncStar() {
    const star = pane.querySelector('.pv-star');
    if (!star || !file) return;
    star.classList.toggle('on', Boolean(file.favorite));
    star.setAttribute('aria-pressed', String(Boolean(file.favorite)));
    star.setAttribute('aria-label', file.favorite ? 'Remove star' : 'Star');
  }

  function api(myToken) {
    return {
      ctx, engine, dom, h, icon, fmt, caps, info, file, matches, q: currentQ(), kindIcon: (k) => kindIcon(k),
      track: (u) => { if (u) urls.add(u); return u; },
      release: (u) => { if (u && urls.delete(u)) Promise.resolve(engine.releaseUrl(u)).catch(() => {}); },
      dead: () => myToken !== token,
    };
  }

  // ------------------------------------------------------------------ show a file
  async function show(id, opts = {}) {
    const my = ++token;
    cleanup();
    setBodyState();
    if (id == null) { file = null; builtFor = { id: null, q: null }; emptyState(); return; }
    if (!opts.quiet) Promise.resolve().then(() => engine.prioritize([id])).catch(() => {});
    const q = currentQ();
    builtFor = { id, q };
    let f;
    try {
      f = await engine.getFile(id);
    } catch (e) {
      if (my !== token) return;
      dom.clear(pane);
      pane.appendChild(h('div', { class: 'pv-empty' }, h('p', null, e && e.code === 'E_NOT_FOUND' ? 'This file is no longer in the index.' : `Couldn't load this file: ${fmt.errorLabel(e && e.code)}.`)));
      return;
    }
    if (my !== token) return;
    file = f;
    matches = [];
    matchIdx = -1;
    if (q) { try { matches = await engine.matches(id, q, { limit: 5 }); } catch { matches = []; } }
    if (my !== token) return;

    const title = h('h2', { class: 'pv-title', id: 'pv-title' }, titleOf(f));
    const star = h('button', { type: 'button', class: ['pv-star', 'icon-btn', f.favorite && 'on'], 'aria-pressed': String(Boolean(f.favorite)), 'aria-label': f.favorite ? 'Remove star' : 'Star', title: 'Star (S)' }, icon('star'));
    star.addEventListener('click', () => mutate(() => engine.setFavorite([f.id], !file.favorite)));
    const close = h('button', { type: 'button', class: 'icon-btn pv-close', 'aria-label': 'Close preview', title: 'Close (←)' }, '×');
    close.addEventListener('click', () => { document.body.classList.remove('preview-large'); store.set({ previewId: null }); });
    const head = h('div', { class: 'pv-head' }, h('span', { class: 'pv-kicon', 'aria-hidden': 'true' }, kindIcon(f.kind)), title, star, close);
    const media = h('div', { class: 'pv-mediaslot' });
    dom.clear(pane);
    pane.setAttribute('aria-labelledby', 'pv-title');
    pane.append(head, metaLine(f));
    const st = statusNote(f);
    if (st) pane.appendChild(st);
    pane.appendChild(media);
    const why = whyList();
    if (why) pane.appendChild(why);
    let langName = null;
    if (f.lang) {
      try { const { languages } = await import('./preview/code.js'); const m = await languages(); langName = m.get(f.lang) ? m.get(f.lang).name : null; } catch { /* ignore */ }
      if (my !== token) return;
    }
    const facts = factsLine(f, langName);
    if (facts) pane.appendChild(facts);
    pane.appendChild(tagsRow(f));
    const dups = dupBlock(f);
    if (dups) pane.appendChild(dups);
    pane.appendChild(actionsRow(f));
    applyCapabilities(pane, caps);

    // kind module
    const modName = moduleFor(f);
    media.dataset.kind = modName;
    media.appendChild(h('div', { class: 'pv-loading', 'aria-hidden': 'true' }));
    try {
      const mod = await import(`./preview/${modName}.js`);
      if (my !== token) return;
      const v = await mod.render(api(my));
      if (my !== token) { if (v && v.destroy) v.destroy(); return; }
      view = v;
      dom.clear(media);
      media.appendChild(v.el);
      applyCapabilities(media, caps);
    } catch (e) {
      if (my !== token) return;
      dom.clear(media);
      media.appendChild(h('p', { class: 'muted' }, `The preview couldn't be shown: ${fmt.errorLabel(e && e.code)}.`));
    }
  }

  function jumpTo(i) {
    if (!matches.length) return false;
    matchIdx = (i + matches.length) % matches.length;
    matchEls.forEach((b, k) => { b.classList.toggle('current', k === matchIdx); b.setAttribute('aria-current', k === matchIdx ? 'true' : 'false'); });
    const m = matches[matchIdx];
    if (view && view.jump) Promise.resolve(view.jump(m)).catch(() => {});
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
    store.on('previewId', (id) => show(id)),
    store.on('result', (res) => {
      setBodyState();
      const id = store.get('previewId');
      if (id == null) { if (!file) emptyState(); return; }
      const q = currentQ();
      if (res && q !== builtFor.q) {
        clearTimeout(qTimer);
        qTimer = setTimeout(() => { if (store.get('previewId') === id && currentQ() !== builtFor.q) show(id, { quiet: true }); }, 300);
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
        else { file = f; const old = pane.querySelector('.pv-tags'); if (old) old.replaceWith(tagsRow(f)); syncStar(); }
      }).catch((e) => {
        if (my === token && e && e.code === 'E_NOT_FOUND' && store.get('previewId') === id) show(id, { quiet: true });
      });
    }),
  ];
  setBodyState();
  emptyState();
  if (store.get('previewId') != null) show(store.get('previewId'));

  // ------------------------------------------------------------------ keys (list scope)
  const off = [
    keys.register('Space', (ev) => {
      if (ev && isActivatable(ev.target)) return false;
      const id = store.get('previewId') ?? [...(store.get('selection') || [])][0];
      if (id == null) return false;
      if (caps.quickLook) { Promise.resolve(engine.quickLook(id)).catch(() => {}); return true; }
      if (store.get('previewId') == null) store.set({ previewId: id });
      document.body.classList.toggle('preview-large');
      return true;
    }, { scope: 'list', label: 'Quick Look', owner: 'P11' }),
    keys.register('ArrowRight', (ev) => {
      if (!isNarrow() || (ev && isActivatable(ev.target) && ev.target.tagName !== 'BUTTON')) return false;
      if (store.get('previewId') != null) return false;
      const id = [...(store.get('selection') || [])][0];
      if (id == null) return false;
      store.set({ previewId: id });
      return true;
    }, { scope: 'list', label: 'Open preview', owner: 'P11' }),
    keys.register('ArrowLeft', (ev) => {
      // a focused player, slider or field uses ← itself (seek, move the caret); buttons do not
      if (ev && isActivatable(ev.target) && ev.target.tagName !== 'BUTTON') return false;
      if (document.body.classList.contains('preview-large')) { document.body.classList.remove('preview-large'); return true; }
      if (!isNarrow() || store.get('previewId') == null) return false;
      store.set({ previewId: null });
      const l = document.getElementById('results-list');
      if (l) l.focus({ preventScroll: true });
      return true;
    }, { scope: 'list', label: 'Close preview', owner: 'P11' }),
    keys.register('[', () => step(-1), { scope: 'list', label: 'Previous match', owner: 'P11' }),
    keys.register(']', () => step(1), { scope: 'list', label: 'Next match', owner: 'P11' }),
    keys.register('K', () => togglePlay(), { scope: 'list', label: 'Play / pause', owner: 'P11' }),
    keys.register('Alt+Space', () => togglePlay(), { scope: 'list', label: 'Play / pause', owner: 'P11' }),
    keys.register('J', () => nudge(-5), { scope: 'list', label: 'Back 5 s', owner: 'P11' }),
    keys.register('L', () => nudge(5), { scope: 'list', label: 'Forward 5 s', owner: 'P11' }),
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
