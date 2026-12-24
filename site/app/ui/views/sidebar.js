// View 'sidebar' (docs/V2-PLAN.md §3.5.10). Owner: W3-SHEETS (was W1-SHELL).
// Header (app mark, "Sift", hide button) · Home, Recents · Folders (the standard folders and the other added ones as a tree,
// views/folders/_places.js and _tree.js; not with an engine that cannot list folders) · Library (Photos, Videos, Audio,
// Documents, Code with a languages disclosure) · Collections (Starred + the automatic collections that exist, 4, Show all) ·
// Tags (top 8, Show all) · Saved searches (count, "N new") · footer: Add folder and the privacy line. Every row runs its query through the
// search controller and the row whose query equals q is marked aria-current="page". Tags and saved searches have a
// ⋯ / right-click menu with Rename… (inline field) and Delete… (confirm), fixing dead end D3.
// Sets store `sidebar` ('shown'|'hidden'): wide windows follow settings ui.sidebar ('auto'|'shown'|'hidden', the
// toolbar button and ⌘⌥S / Ctrl+Alt+S toggle and persist it); under 1,000 px the sidebar is a drawer, closed by
// default, closed again by a row click, Esc (ui/app.js) or the scrim. Section collapse persists in
// ui.sidebarCollapsed (collapsed section ids, plus 'langs-open' when the Code languages disclosure is open; the
// wave-1 id 'langs' is read as 'langs-open'; 'more-open' and 'collections-all' in the same way for "More folders" and "Show all"
// of Collections). Folders the user hid are in ui.sidebarHidden. As a drawer it is a modal dialog: Tab stays inside it.
import { applyCapabilities } from '../../engine/contract.js';
import { controller } from './preview/_search.js';
import { sourcesFromInput } from './welcome.js';
import { refreshHome } from '../homedata.js';
import { THIS_COMPUTER } from '../words.js';
import { folderTree, MORE_FOLDERS } from './folders/_tree.js';
import { menu } from './preview/_common.js';
import { folderMenu, openPlace } from './folders/_menu.js';
import { dropTargets } from './folders/_drag.js';
import { bindAddPlace, sidebarPlaces, stillHidden } from './folders/_places.js';
import { nodeKey, rootNote, shownRoots } from './folders/_model.js';

export const KEYS = [{ combo: 'Mod+Alt+S', scope: 'global', label: 'Show or hide the sidebar' }];

export const NARROW_PX = 1000;
const MARK_URL = new URL('../../icons/icon.svg', import.meta.url).href;
export const TAGS_SHOWN = 8;
/** Collections shows this many rows before "Show all", and all of them when only one more would be left. */
export const COLLECTIONS_SHOWN = 4;
/** ui.sidebarCollapsed id meaning "the Code languages disclosure is open" (every other id means collapsed). */
export const LANGS_OPEN = 'langs-open';
/** In the same list: "More folders" is open; all collections are shown. */
export const MORE_OPEN = 'more-open';
export const COLLECTIONS_ALL = 'collections-all';

/** Library rows: [id, label, icon, query]. Groups from filetypes.json. */
export const LIBRARY = Object.freeze([
  ['photos', 'Photos', 'photo', 'type:photos'], ['videos', 'Videos', 'video', 'type:videos'],
  ['audio', 'Audio', 'audio', 'type:audio'], ['documents', 'Documents', 'doc', 'type:documents'],
  ['code', 'Code', 'code', 'type:code'],
]);
/** Automatic collections Sift builds from categories (home.shelves `is:<cat>`), in display order. */
export const AUTO_COLLECTIONS = Object.freeze([
  ['screenshot', 'Screenshots', 'photo'], ['receipt', 'Receipts', 'doc'], ['scan', 'Scans', 'pdf'],
  ['recording', 'Recordings', 'waveform'], ['screen-recording', 'Screen recordings', 'video'], ['music', 'Music', 'audio'],
]);

/** Comparable form of a query: trimmed, single spaces, lower case. */
export function normQ(q) { return String(q || '').trim().replace(/\s+/g, ' ').toLowerCase(); }

/** `tag:"name"` for a tag. */
export function tagQuery(name) { return `tag:"${String(name || '').replace(/"/g, '')}"`; }

/**
 * The key of the current row: 'home' (no query, no result), 'recents' (no query but a result: Show all / Recents),
 * else the normalised query.
 */
export function currentKey(q, result) {
  const n = normQ(q);
  if (n) return n;
  return result ? 'recents' : 'home';
}

/** Effective sidebar state for a width and the ui.sidebar setting (drawer = narrow, closed unless opened). */
export function effectiveState(width, setting, drawerOpen = false) {
  if (width < NARROW_PX) return drawerOpen ? 'shown' : 'hidden';
  return setting === 'hidden' ? 'hidden' : 'shown';
}

/**
 * The model the sidebar renders, from Home (tolerates the v1 Home without kinds/langs/saved counts) and the tag
 * list. Pure, for tests: {library:[{key,uid,label,icon,query,count}], langs:[…], collections:[…], tags:[…], saved:[…]}.
 * `key` is the normalised query (what marks a row current), `uid` names the row itself (type + id or name): two rows
 * can share a query (a saved `type:photos`), never a uid. Tags come most used first.
 */
export function model(home, tagList = null) {
  const hm = home || {};
  const kinds = Array.isArray(hm.kinds) ? hm.kinds : null;
  const kindCount = (group) => {
    if (!kinds) return null;
    const f = kinds.find((k) => k && (k.value === group || normQ(k.raw) === `type:${group}`));
    return f ? Number(f.count) || 0 : 0;
  };
  const library = LIBRARY.map(([id, label, icon, query]) => ({ key: normQ(query), uid: `lib:${id}`, id, label, icon, query, count: kindCount(id) }));
  const shelves = Array.isArray(hm.shelves) ? hm.shelves : [];
  let langs = [];
  if (Array.isArray(hm.langs)) {
    langs = hm.langs.filter((l) => l && l.raw && Number(l.count) > 0)
      .map((l) => ({ key: normQ(l.raw), uid: `lang:${normQ(l.raw)}`, label: l.label || l.value, query: l.raw, count: Number(l.count) }));
  } else {
    const code = shelves.find((s) => s && normQ(s.query) === 'type:code');
    langs = ((code && code.sub) || []).filter((s) => s && /^lang:/i.test(s.query))
      .map((s) => ({ key: normQ(s.query), uid: `lang:${normQ(s.query)}`, label: s.label, query: s.query, count: Number(s.count) || null }));
  }
  const shelfCount = (q) => { const s = shelves.find((x) => x && normQ(x.query) === q); return s ? Number(s.count) || 0 : null; };
  const collections = [{ key: 'is:favorite', uid: 'col:favorite', id: 'favorite', label: 'Starred', icon: 'star', query: 'is:favorite', count: shelfCount('is:favorite') }];
  for (const [cat, label, icon] of AUTO_COLLECTIONS) {
    const n = shelfCount(`is:${cat}`);
    if (n) collections.push({ key: `is:${cat}`, uid: `col:${cat}`, id: cat, label, icon, query: `is:${cat}`, count: n });
  }
  const homeTags = Array.isArray(hm.tags) ? hm.tags : [];
  const src = Array.isArray(tagList) && tagList.length ? tagList : homeTags;
  // home.tags (the top few) count live files only; listTags() counts every tagged file (trashed ones too) and may
  // come without counts: prefer the Home count where there is one.
  const homeCount = new Map(homeTags.filter((t) => t && t.name && t.count != null).map((t) => [String(t.name).toLowerCase(), Number(t.count)]));
  const tags = src.filter((t) => t && t.name).map((t) => {
    const query = t.query || tagQuery(t.name);
    const hc = homeCount.get(String(t.name).toLowerCase());
    const count = hc != null ? hc : (t.count != null ? Number(t.count) : null);
    return { key: normQ(query), uid: `tag:${String(t.name).toLowerCase()}`, name: t.name, label: t.name, query, count };
  });
  // the engines list tags by name: the sidebar shows the most used first (count desc, then name)
  tags.sort((a, b) => (Number(b.count) || 0) - (Number(a.count) || 0)
    || String(a.name).localeCompare(String(b.name), undefined, { sensitivity: 'base' }));
  const saved = (Array.isArray(hm.saved) ? hm.saved : []).filter((s) => s && s.query != null).map((s) => ({
    key: normQ(s.query), uid: `saved:${s.id}`, id: s.id, name: s.name, label: s.name, query: s.query,
    count: s.count != null ? Number(s.count) : null, newCount: s.newCount != null ? Number(s.newCount) : 0,
  }));
  return { library, langs, collections, tags, saved };
}

export function mount(ctx) {
  const { dom, store, engine, keys, fmt, actions } = ctx;
  const h = dom.h;
  const root = dom.slot('sidebar');
  if (!root) return () => {};
  dom.clear(root);
  const ctl = controller(ctx);
  const caps = () => engine.capabilities || {};
  const isMac = () => (engine.info && engine.info.engine) === 'mac';
  const width = () => globalThis.innerWidth || 1200;
  const toggleBtn = document.getElementById('sidebar-toggle');
  const scrim = document.getElementById('sidebar-scrim');
  const popHost = h('div', { class: 'sb-pophost' });
  document.body.appendChild(popHost);

  let tagList = null;          // engine.listTags() (all tags with counts), refreshed with Home
  let showAllTags = false;
  let renaming = null;         // {type, uid} while an inline rename field is open
  let picked = null;           // uid of the row last clicked: wins when several rows share the current query
  let curUid = null;           // uid of the row marked aria-current in the last render
  let pendingRender = false;
  let collapsedLocal = null;   // section ids, until the settings echo arrives
  let hiddenLocal = null;      // ui.sidebarHidden, until the settings echo arrives
  let settingLocal = null;     // ui.sidebar written by this tab, until the settings echo arrives
  let drawerOpen = false;
  let wasNarrow = width() < NARROW_PX;

  // ---------------------------------------------------------------- state
  const settings = () => store.get('settings') || {};
  const collapsed = () => new Set(collapsedLocal || (Array.isArray(settings()['ui.sidebarCollapsed']) ? settings()['ui.sidebarCollapsed'] : []));
  const hiddenFolders = () => hiddenLocal || (Array.isArray(settings()['ui.sidebarHidden']) ? settings()['ui.sidebarHidden'] : []);
  const sidebarSetting = () => settingLocal || settings()['ui.sidebar'] || 'auto';
  const save = (patch) => Promise.resolve().then(() => engine.setSettings(patch)).catch(() => { /* older engines: keep it for this session */ });

  function applyState() {
    const st = effectiveState(width(), sidebarSetting(), drawerOpen);
    if (store.get('sidebar') !== st) store.set({ sidebar: st });
    reflect();
  }
  function reflect() {
    const shown = store.get('sidebar') === 'shown';
    const narrow = width() < NARROW_PX;
    root.toggleAttribute('inert', !shown);
    root.setAttribute('aria-hidden', shown ? 'false' : 'true');
    if (narrow) { root.setAttribute('role', shown ? 'dialog' : 'navigation'); if (shown) root.setAttribute('aria-modal', 'true'); else root.removeAttribute('aria-modal'); }
    else { root.removeAttribute('role'); root.removeAttribute('aria-modal'); }
    if (toggleBtn) {
      toggleBtn.setAttribute('aria-expanded', String(shown));
      const label = shown ? 'Hide sidebar' : 'Show sidebar';
      toggleBtn.setAttribute('aria-label', label);
      toggleBtn.title = `${label} (${keyHint()})`;
    }
  }
  function keyHint() { return /mac|iphone|ipad/i.test((globalThis.navigator && (navigator.userAgentData?.platform || navigator.platform)) || '') ? '⌥⌘S' : 'Ctrl+Alt+S'; }

  /** Toolbar button, sidebar header button, ⌘⌥S. */
  function toggle() {
    const narrow = width() < NARROW_PX;
    if (narrow) {
      drawerOpen = store.get('sidebar') !== 'shown';
      applyState();
      if (drawerOpen) focusCurrent();
      else if (toggleBtn) toggleBtn.focus({ preventScroll: true });
      return;
    }
    const next = store.get('sidebar') === 'shown' ? 'hidden' : 'shown';
    settingLocal = next;
    applyState();
    save({ 'ui.sidebar': next });
    if (next === 'hidden' && root.contains(document.activeElement) && toggleBtn) toggleBtn.focus({ preventScroll: true });
  }
  function closeDrawer() {
    if (width() >= NARROW_PX || !drawerOpen) return;
    drawerOpen = false;
    applyState();
  }

  // ---------------------------------------------------------------- navigation
  function go(item) {
    picked = item.uid || item.key;
    store.set({ popover: null });
    if (item.key === 'home') ctl.goHome();
    else if (item.key === 'recents') ctl.setQuery('', { showAll: true, sort: 'newest' });
    else ctl.setQuery(item.query);
    if (item.savedId != null) markSeen(item.savedId);
    closeDrawer();
  }
  function markSeen(id) {
    const seen = { ...(settings()['saved.seenAt'] || {}) };
    seen[String(id)] = Math.floor(Date.now() / 1000);
    save({ 'saved.seenAt': seen });
  }
  function focusCurrent() {
    requestAnimationFrame(() => {
      const el = root.querySelector('.sb-row[aria-current="page"], .ft-row[aria-current="page"]') || root.querySelector('.sb-row');
      if (el) el.focus({ preventScroll: true });
    });
  }

  // ---------------------------------------------------------------- folders
  // One tree for the life of the sidebar: render() puts it back into its section, with what is open and focused.
  let tree = null;
  const rootGlyph = (r) => {
    const n = rootNote(r);
    return n && { tone: n.tone, title: n.text, icon: n.tone === 'busy' ? null : r.state === 'offline' ? 'offline' : 'warning' };
  };
  let treeTimer = null;
  let treeAt = 0;
  let treeStarted = false;
  function startTree() {
    if (!tree || treeStarted || collapsed().has('folders') || !shownRoots(store.get('roots')).length) return;
    treeStarted = true;
    setTimeout(() => {
      tree.fill().catch(() => {});
      // the only folder opens also when it is on screen already: one that was just added may be shown before this runs, or after it
      tree.openFirst().then(() => { const f = store.get('folder'); return f && tree.reveal(f.rootId, f.rel); }).catch(() => {});
    }, 0);
  }
  const layout = () => sidebarPlaces(store.get('roots'), engine.info && engine.info.places, hiddenFolders());
  function setHidden(list) {
    hiddenLocal = list;
    save({ 'ui.sidebarHidden': list });
    tree.syncRoots();
    render();
  }
  function hideFolder(n) {
    setHidden([...hiddenFolders().filter((id) => id !== n.hideId), n.hideId]);
    tree.focus(MORE_FOLDERS);
    actions.toast(`“${n.name}” is under More folders now. ${n.missing ? '' : 'It stays in Sift.'}`.trim(), { label: 'Undo', run: () => showFolder(n) });
  }
  function showFolder(n) {
    setHidden(hiddenFolders().filter((id) => id !== n.hideId));
    tree.focus(n.link ? nodeKey(n.link.rootId, n.link.rel) : n.key);
    tree.fill().catch(() => {});
  }
  const askAdd = (n, el) => store.set({ popover: { kind: 'addplace', anchor: el.getBoundingClientRect(), args: { id: n.missing.id, name: n.missing.name } } });
  function openMenuOf(n, el) {
    const row = tree.rowOf(n.key) || el;
    const side = n.side === 'hide' ? { label: 'Hide from sidebar', icon: 'sidebar', run: () => hideFolder(n) }
      : n.side === 'show' ? { label: 'Show in sidebar', icon: 'sidebar', run: () => showFolder(n) } : null;
    const back = () => tree.focus(n.key);                    // the rows may have been drawn again meanwhile
    if (n.missing) menu(el, [{ label: 'Add to Sift…', icon: 'plus', run: () => askAdd(n, row) }, ...(side ? ['sep', side] : [])], { label: `Folder ${n.name}`, back });
    else folderMenu(ctx, n.link ? { ...n.link, name: n.name } : n, el, { side, back, onOpen: closeDrawer });
  }
  if (typeof engine.browseFolder === 'function') {
    tree = folderTree(ctx, { label: 'Folders', className: 'sb-tree', roots: () => store.get('roots'), current: () => store.get('folder'), glyph: rootGlyph, layout,
      moreOpen: collapsed().has(MORE_OPEN),
      onMoreOpen: (open) => { const c = collapsed(); if (open) c.add(MORE_OPEN); else c.delete(MORE_OPEN); collapsedLocal = [...c]; save({ 'ui.sidebarCollapsed': collapsedLocal }); },
      onPick: (n) => {
        if (n.missing) { askAdd(n, tree.rowOf(n.key)); return; }
        openPlace(ctx, n.link || { rootId: n.rootId, rel: n.rel });
        closeDrawer();
      },
      onMenu: openMenuOf });
  }

  // ---------------------------------------------------------------- render
  const head = h('header', { class: 'sb-head' },
    h('img', { class: 'sb-mark app-mark cont', src: MARK_URL, alt: '', width: '20', height: '20', draggable: 'false' }),
    h('span', { class: 'sb-brand' }, 'Sift'),
    h('button', { type: 'button', class: 'icon-btn sb-toggle', 'aria-label': 'Hide sidebar', title: `Hide sidebar (${keyHint()})`, onclick: toggle }, dom.icon('sidebar')));
  const scroll = h('div', { class: 'sb-scroll' });
  const dirInput = h('input', { type: 'file', class: 'sr-only', webkitdirectory: '', multiple: '', tabindex: '-1', 'aria-hidden': 'true' });
  const addBtn = h('button', { type: 'button', class: 'sb-foot-row sb-add', 'data-sb': 'add-folder' }, dom.icon('folder-plus'), h('span', null, 'Add folder'));
  const lockBtn = h('button', { type: 'button', class: 'sb-foot-row sb-lock', 'data-sb': 'privacy', title: 'Privacy settings' }, dom.icon('lock'), h('span', { class: 'sb-lock-text' }));
  const foot = h('footer', { class: 'sb-foot' }, addBtn, lockBtn, dirInput);
  const wrap = h('div', { class: 'sb' }, head, scroll, foot);
  root.appendChild(wrap);

  function row(item, { icon, count, badge, indent, extra, more } = {}) {
    const uid = item.uid || item.key;
    const current = curUid != null && uid === curUid;
    const btn = h('button', {
      type: 'button', class: ['sb-row', indent && 'is-sub'], 'data-key': item.key, 'data-uid': uid, 'data-sb-type': item.type || null,
      'aria-current': current ? 'page' : null, title: item.title || null,
    },
    icon ? dom.icon(icon) : null,
    h('span', { class: 'sb-name' }, item.label),
    badge ? h('span', { class: 'badge accent sb-new', title: `${badge} new since you last looked` }, `${fmt.count(badge)} new`) : null,
    !badge && count != null && count > 0 ? h('span', { class: 'sb-count' }, fmt.count(count)) : null);
    btn.addEventListener('click', () => go(item));
    if (!more && !extra) return btn;
    const box = h('div', { class: ['sb-item', more && 'has-more'], 'data-key': item.key, 'data-uid': uid }, btn, extra || null);
    if (more) {
      const mb = h('button', { type: 'button', class: 'icon-btn sm sb-more', 'aria-label': `More for ${item.label}`, title: 'Rename or delete', 'aria-haspopup': 'menu' }, dom.icon('more'));
      mb.addEventListener('click', (ev) => { ev.stopPropagation(); openMenu(item, mb.getBoundingClientRect()); });
      btn.addEventListener('contextmenu', (ev) => { ev.preventDefault(); openMenu(item, { left: ev.clientX, top: ev.clientY, right: ev.clientX, bottom: ev.clientY, width: 0, height: 0 }); });
      box.appendChild(mb);
    }
    return box;
  }

  function section(id, label, items, opts = {}) {
    const isCollapsed = collapsed().has(id);
    const list = h('div', { class: 'sb-list', id: `sb-list-${id}`, role: 'list', hidden: isCollapsed });
    for (const el of items) list.appendChild(h('div', { role: 'listitem', class: 'sb-li' }, el));
    if (opts.after) list.appendChild(opts.after);
    const lab = h('button', { type: 'button', class: 'sb-label side-label', 'aria-expanded': String(!isCollapsed), 'aria-controls': `sb-list-${id}`, 'data-sec': id },
      h('span', null, label), dom.icon(isCollapsed ? 'chevron-right' : 'chevron-down', { class: 'sb-chev' }));
    lab.addEventListener('click', () => toggleSection(id));
    return h('section', { class: 'sb-sec', 'data-sec': id, 'aria-label': label }, lab, list);
  }

  /** "Show all 12" under the first rows of a section. */
  function showAll(id, count, open, toggleIt) {
    const b = h('button', { type: 'button', class: 'sb-showall', 'aria-expanded': String(open), 'data-all': id }, open ? 'Show fewer' : `Show all ${fmt.count(count)}`);
    b.addEventListener('click', () => { toggleIt(); const again = root.querySelector(`.sb-showall[data-all="${id}"]`); if (again) again.focus({ preventScroll: true }); });
    return b;
  }

  function toggleSection(id) {
    const c = collapsed();
    if (id === LANGS_OPEN) {
      const open = c.has(LANGS_OPEN) || c.has('langs');
      c.delete('langs'); c.delete(LANGS_OPEN);
      if (!open) c.add(LANGS_OPEN);
    } else if (c.has(id)) c.delete(id); else c.add(id);
    collapsedLocal = [...c];
    save({ 'ui.sidebarCollapsed': collapsedLocal });
    render();
    const lab = root.querySelector(`.sb-label[data-sec="${id}"]`);
    if (lab) lab.focus({ preventScroll: true });
  }

  function render() {
    if (renaming) { pendingRender = true; return; }
    pendingRender = false;
    const focusUid = root.contains(document.activeElement) && document.activeElement.dataset ? (document.activeElement.dataset.uid || null) : null;
    const inTree = Boolean(tree) && tree.el.contains(document.activeElement);
    const button = !focusUid && !inTree && scroll.contains(document.activeElement) ? sameButton(document.activeElement) : null;
    const top = scroll.scrollTop;
    const m = model(store.get('home'), tagList);
    curUid = currentUid(m);
    dom.clear(scroll);

    scroll.appendChild(h('div', { class: 'sb-sec sb-top', role: 'list' },
      h('div', { role: 'listitem', class: 'sb-li' }, row({ key: 'home', label: 'Home' }, { icon: 'home' })),
      h('div', { role: 'listitem', class: 'sb-li' }, row({ key: 'recents', label: 'Recents' }, { icon: 'clock' }))));

    if (tree && tree.el.firstElementChild) {
      const sec = section('folders', 'Folders', [], { after: tree.el });
      sec.querySelector('.sb-list').removeAttribute('role');       // the tree is not an item of a list
      scroll.appendChild(sec);
      tree.paint();
      startTree();
    }

    // Library (+ languages disclosure under Code)
    const libItems = [];
    const langsOpen = collapsed().has(LANGS_OPEN) || collapsed().has('langs');
    for (const it of m.library) {
      if (it.id === 'code' && m.langs.length) {
        const disc = h('button', { type: 'button', class: 'sb-disclose', 'aria-expanded': String(langsOpen), 'aria-controls': 'sb-langs',
          'aria-label': langsOpen ? 'Hide languages' : 'Show languages', title: langsOpen ? 'Hide languages' : 'Show languages' },
        dom.icon(langsOpen ? 'chevron-down' : 'chevron-right'));
        disc.addEventListener('click', (ev) => { ev.stopPropagation(); toggleSection(LANGS_OPEN); });
        libItems.push(row(it, { icon: it.icon, count: it.count, extra: disc }));
        if (langsOpen) {
          libItems.push(h('div', { class: 'sb-langs', id: 'sb-langs' }, m.langs.map((l) => row({ ...l, type: 'lang' }, { count: l.count, indent: true }))));
        }
      } else {
        libItems.push(row(it, { icon: it.icon, count: it.count }));
      }
    }
    scroll.appendChild(section('library', 'Library', libItems));

    const all = m.collections;
    const few = all.length > COLLECTIONS_SHOWN + 1;
    const allOpen = collapsed().has(COLLECTIONS_ALL);
    const cut = few && !allOpen ? all.slice(0, COLLECTIONS_SHOWN) : all;
    const here = few && !cut.includes(all.find((c) => c.uid === curUid)) ? all.filter((c) => c.uid === curUid) : [];      // what is open has its row
    scroll.appendChild(section('collections', 'Collections', [...cut, ...here].map((c) => row(c, { icon: c.icon, count: c.count })),
      { after: few ? showAll('collections', all.length, allOpen, () => toggleSection(COLLECTIONS_ALL)) : null }));

    if (m.tags.length) {
      const shown = showAllTags ? m.tags : m.tags.slice(0, TAGS_SHOWN);
      const more = m.tags.length > TAGS_SHOWN ? showAll('tags', m.tags.length, showAllTags, () => { showAllTags = !showAllTags; render(); }) : null;
      scroll.appendChild(section('tags', 'Tags', shown.map((t) => row({ ...t, type: 'tag', title: t.name }, { icon: 'tag', count: t.count, more: true })), { after: more }));
    }

    if (m.saved.length) {
      scroll.appendChild(section('saved', 'Saved searches', m.saved.map((s) => row({ ...s, type: 'saved', savedId: s.id, title: `${s.name}: ${s.query}` },
        { icon: 'bookmark', count: s.count, badge: s.newCount > 0 ? s.newCount : 0, more: true }))));
    }

    // footer
    const c = caps();
    addBtn.hidden = !(c.nativeFolderDialog || c.directoryPicker || c.fileInput);
    lockBtn.querySelector('.sb-lock-text').textContent = isMac() ? `Private · on ${THIS_COMPUTER}` : 'Private · in this browser';
    applyCapabilities(wrap, c);
    scroll.scrollTop = top;
    if (focusUid) {
      const el = scroll.querySelector(`.sb-row[data-uid="${CSS.escape(focusUid)}"]`);
      if (el) el.focus({ preventScroll: true });
    } else if (inTree) tree.focus();
    else if (button) { const el = scroll.querySelector(button); if (el) el.focus({ preventScroll: true }); }
  }

  /** Finds a section's button again after the rows were built anew: its heading, "Show all", the arrow of the languages. */
  function sameButton(el) {
    if (el.matches('.sb-label[data-sec]')) return `.sb-label[data-sec="${el.dataset.sec}"]`;
    if (el.matches('.sb-showall[data-all]')) return `.sb-showall[data-all="${el.dataset.all}"]`;
    return el.matches('.sb-disclose') ? '.sb-disclose' : null;
  }

  /** The one row to mark current: the last clicked row if it still matches q, else the first match in order. */
  function currentUid(m) {
    const k = currentKey(store.get('q'), store.get('result'));
    if (k === 'home' || k === 'recents') return k;
    if (tree && store.get('folder') && ctl.folderOpen()) return null;        // its row in the tree is the current one
    const all = [...m.library, ...m.langs, ...m.collections, ...m.tags, ...m.saved].filter((it) => it.key === k);
    if (!all.length) return null;
    const p = all.find((it) => it.uid === picked);
    return (p || all[0]).uid;
  }

  // ---------------------------------------------------------------- tag / saved menu, rename, delete
  let popEl = null;
  let popRestore = null;
  function openMenu(item, anchor) {
    store.set({ popover: { kind: 'sidebar', anchor, args: { type: item.type, key: item.key, uid: item.uid || item.key, name: item.name, id: item.id ?? null, count: item.count, step: 'menu' } } });
  }
  function closePop() {
    if (!popEl) return;
    popEl.remove();
    popEl = null;
    document.removeEventListener('mousedown', onDocDown, true);
    const r = popRestore; popRestore = null;
    if (r && r.isConnected && !renaming) { try { r.focus({ preventScroll: true }); } catch { /* ignore */ } }
  }
  function onDocDown(ev) { if (popEl && !popEl.contains(ev.target)) { const p = store.get('popover'); if (p && p.kind === 'sidebar') store.set({ popover: null }); } }
  function placePop(el, a) {
    const vw = globalThis.innerWidth || 1200, vh = globalThis.innerHeight || 800;
    const r = el.getBoundingClientRect();
    let x = a ? a.left : 16, y = a ? a.bottom + 4 : 16;
    if (x + r.width > vw - 8) x = Math.max(8, vw - 8 - r.width);
    if (y + r.height > vh - 8) y = Math.max(8, (a ? a.top - 4 : vh) - r.height);
    el.style.left = `${Math.round(x)}px`;
    el.style.top = `${Math.round(y)}px`;
  }
  function syncPop() {
    const p = store.get('popover');
    const keepFocus = popRestore;
    closePop();
    if (!p || p.kind !== 'sidebar') return;
    const a = p.args || {};
    popRestore = keepFocus || document.activeElement;
    const isTag = a.type === 'tag';
    if (a.step === 'confirm') {
      const what = isTag ? `the tag “${a.name}”` : `the saved search “${a.name}”`;
      const note = isTag
        ? (a.count ? `It is removed from ${fmt.plural(a.count, 'file')}. The files stay where they are.` : 'The files stay where they are.')
        : 'Only the saved search goes; no file is touched.';
      const status = h('p', { class: 'sb-confirm-status', role: 'status' });
      const del = h('button', { type: 'button', class: 'btn sm danger', 'data-autofocus': '' }, 'Delete');
      const cancel = h('button', { type: 'button', class: 'btn sm', onclick: () => store.set({ popover: null }) }, 'Cancel');
      popEl = h('div', { class: 'popover menu-confirm sb-confirm', role: 'alertdialog', 'aria-label': `Delete ${what}?`, tabindex: '-1' },
        h('p', { class: 'sb-confirm-title' }, `Delete ${what}?`), h('p', { class: 'sb-confirm-note' }, note), status,
        h('div', { class: 'sb-confirm-actions' }, cancel, del));
      del.addEventListener('click', async () => {
        del.disabled = true; cancel.disabled = true;
        try {
          if (isTag) await engine.deleteTag(a.name); else await engine.deleteSaved(a.id);
          store.set({ popover: null });
          afterChange();
          if (normQ(store.get('q')) === a.key) ctl.goHome();
        } catch (e) {
          del.disabled = false; cancel.disabled = false;
          status.textContent = errText(e);
        }
      });
      popEl.addEventListener('keydown', (ev) => trapTab(ev, popEl));
    } else {
      popEl = h('div', { class: 'menu sb-menu', role: 'menu', 'aria-label': isTag ? `Tag ${a.name}` : `Saved search ${a.name}`, tabindex: '-1' },
        h('button', { type: 'button', role: 'menuitem', class: 'menu-item', 'data-act': 'rename', tabindex: '-1', onclick: () => { store.set({ popover: null }); startRename(a); } },
          dom.icon('pencil'), h('span', null, 'Rename…')),
        h('div', { class: 'menu-sep', role: 'separator' }),
        h('button', { type: 'button', role: 'menuitem', class: 'menu-item danger', 'data-act': 'delete', tabindex: '-1', onclick: () => {
          store.set({ popover: { ...p, args: { ...a, step: 'confirm' } } });
        } }, dom.icon('trash'), h('span', null, 'Delete…')));
      popEl.addEventListener('keydown', (ev) => {
        const list = [...popEl.querySelectorAll('.menu-item')];
        const i = list.indexOf(document.activeElement);
        if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') { ev.preventDefault(); list[(i + (ev.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length].focus(); }
        if (ev.key === 'Tab') { ev.preventDefault(); store.set({ popover: null }); }
      });
    }
    popHost.appendChild(popEl);
    placePop(popEl, p.anchor);
    document.addEventListener('mousedown', onDocDown, true);
    const f = popEl.querySelector('[data-autofocus]') || popEl.querySelector('.menu-item') || popEl;
    f.focus({ preventScroll: true });
  }
  function trapTab(ev, box) {
    if (ev.key !== 'Tab') return;
    const f = [...box.querySelectorAll('button:not([disabled])')];
    if (!f.length) return;
    const i = f.indexOf(document.activeElement);
    ev.preventDefault();
    f[(i + (ev.shiftKey ? -1 : 1) + f.length) % f.length].focus();
  }
  function errText(e) {
    if (e && e.code === 'E_CONFLICT') return 'That name is taken. Pick another one.';
    if (e && e.code === 'E_BAD_REQUEST' && e.message) return e.message;
    return `Couldn't do that: ${fmt.errorLabel(e && e.code)}.`;
  }

  function startRename(a) {
    const box = scroll.querySelector(`.sb-item[data-uid="${CSS.escape(a.uid || a.key)}"]`);
    if (!box) return;
    renaming = { type: a.type, uid: a.uid };
    const old = a.name;
    const input = h('input', { type: 'text', class: 'field sb-rename', value: old, 'aria-label': a.type === 'tag' ? 'Tag name' : 'Saved search name',
      maxlength: a.type === 'tag' ? '40' : '80', spellcheck: 'false', autocomplete: 'off' });
    input.value = old;
    const err = h('p', { class: 'sb-rename-error', role: 'status' });
    const form = h('form', { class: 'sb-rename-form' }, dom.icon(a.type === 'tag' ? 'tag' : 'bookmark'), input);
    dom.clear(box);
    box.append(form, err);
    let done = false;
    const finish = (refocus = true) => {
      if (done) return;
      done = true;
      renaming = null;
      render();
      if (refocus) { const el = scroll.querySelector(`.sb-row[data-uid="${CSS.escape(a.uid || a.key)}"]`) || scroll.querySelector('.sb-row'); if (el) el.focus({ preventScroll: true }); }
    };
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const name = input.value.trim();
      if (!name || name === old) { finish(); return; }
      input.disabled = true;
      try {
        if (a.type === 'tag') await engine.renameTag(old, name); else await engine.renameSaved(a.id, name);
        const wasCurrent = normQ(store.get('q')) === a.key && curUid === a.uid;
        done = true; renaming = null;
        if (a.type === 'tag') {
          tagList = (tagList || []).map((t) => (t.name === old ? { ...t, name } : t));
          const home = store.get('home');
          if (home && Array.isArray(home.tags)) store.set({ home: { ...home, tags: home.tags.map((t) => (t.name === old ? { ...t, name, query: tagQuery(name) } : t)) } });
          if (wasCurrent) { picked = `tag:${name.toLowerCase()}`; ctl.setQuery(tagQuery(name)); }
        } else {
          const home = store.get('home');
          if (home && Array.isArray(home.saved)) store.set({ home: { ...home, saved: home.saved.map((s) => (s.id === a.id ? { ...s, name } : s)) } });
        }
        afterChange();
        render();
        const u = a.type === 'tag' ? `tag:${name.toLowerCase()}` : a.uid;
        const el = scroll.querySelector(`.sb-row[data-uid="${CSS.escape(u)}"]`);
        if (el) el.focus({ preventScroll: true });
      } catch (e) {
        input.disabled = false;
        err.textContent = errText(e);
        input.focus(); input.select();
      }
    });
    input.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); finish(); }
    });
    input.addEventListener('blur', () => { setTimeout(() => { if (!done && !input.disabled && document.activeElement !== input) finish(false); }, 0); });
    input.focus();
    input.select();
  }

  function afterChange() {
    refreshHome({ now: true }).then(() => refreshTags());
  }

  async function refreshTags() {
    if (typeof engine.listTags !== 'function') return;
    try {
      const list = await engine.listTags();
      tagList = Array.isArray(list) ? list.map((t) => ({ name: t.name, count: t.count, query: tagQuery(t.name) })) : null;
    } catch { tagList = null; }
    render();
  }

  // ---------------------------------------------------------------- footer actions
  async function addSources(p) {
    try {
      const sources = await p;
      for (const s of sources || []) {
        try { await engine.addRoot(s); } catch (e) {
          if (e && e.code === 'E_CANCELLED') continue;
          actions.toast(e && e.code === 'E_CONFLICT' ? 'That folder is already in Sift.' : `Couldn't add the folder: ${fmt.errorLabel(e && e.code)}.`);
        }
      }
    } catch (e) {
      if (e && (e.code === 'E_CANCELLED' || e.name === 'AbortError')) return;
      actions.toast(`Couldn't add the folder: ${fmt.errorLabel(e && e.code)}.`);
    }
  }
  addBtn.addEventListener('click', () => {
    const c = caps();
    if (c.nativeFolderDialog || c.directoryPicker) { addSources(engine.pickFolders()); return; }   // inside the click (user activation)
    if (c.fileInput) dirInput.click();
  });
  dirInput.addEventListener('change', () => { const files = dirInput.files; addSources(Promise.resolve(sourcesFromInput(files))); dirInput.value = ''; });
  lockBtn.addEventListener('click', () => { closeDrawer(); actions.openSheet('settings', { section: 'privacy' }); });

  // ---------------------------------------------------------------- wiring
  const onToolbar = () => toggle();
  if (toggleBtn) toggleBtn.addEventListener('click', onToolbar);
  // drawer (role=dialog, aria-modal): keep Tab inside it
  const onTrap = (ev) => {
    if (ev.key !== 'Tab' || width() >= NARROW_PX || store.get('sidebar') !== 'shown') return;
    const f = [...root.querySelectorAll('button, input, [tabindex]:not([tabindex="-1"])')]
      .filter((el) => !el.disabled && !el.hidden && el.getClientRects().length && el.tabIndex >= 0);
    if (!f.length) return;
    const i = f.indexOf(document.activeElement);
    const last = f.length - 1;
    if (ev.shiftKey ? i <= 0 : (i === last || i < 0)) {
      ev.preventDefault();
      f[ev.shiftKey ? last : 0].focus({ preventScroll: true });
    }
  };
  root.addEventListener('keydown', onTrap);
  const onScrim = () => closeDrawer();
  if (scrim) scrim.addEventListener('click', onScrim);
  const onResize = () => {
    const narrow = width() < NARROW_PX;
    if (narrow !== wasNarrow) { wasNarrow = narrow; drawerOpen = false; applyState(); }
    else reflect();
  };
  globalThis.addEventListener('resize', onResize);
  const offKey = keys.register('Mod+Alt+S', () => { toggle(); return true; }, { scope: 'global', label: 'Show or hide the sidebar', owner: 'W1-SHELL' });

  let lastHome = null;
  const offs = [
    store.on('home', (v) => { if (v !== lastHome) { lastHome = v; render(); refreshTags(); } }),
    store.on('q', () => render()),
    store.on('result', (v, old) => { if (Boolean(v) !== Boolean(old) || !normQ(store.get('q'))) render(); }),
    store.on('settings', (v, old) => {
      const s = v || {}, o = old || {};
      if (JSON.stringify(s['ui.sidebarCollapsed']) !== JSON.stringify(o['ui.sidebarCollapsed'])) { collapsedLocal = null; render(); }
      if (JSON.stringify(s['ui.sidebarHidden']) !== JSON.stringify(o['ui.sidebarHidden'])) { hiddenLocal = null; if (tree) { tree.syncRoots(); render(); } }
      if (s['ui.sidebar'] !== o['ui.sidebar']) { settingLocal = null; applyState(); }
    }),
    store.on('sidebar', (v) => {
      if (width() < NARROW_PX) drawerOpen = v === 'shown';   // Esc (app.js) closes the drawer through the store
      reflect();
      if (v === 'hidden' && width() < NARROW_PX && root.contains(document.activeElement) && toggleBtn) toggleBtn.focus({ preventScroll: true });
    }),
    store.on('popover', syncPop),
    store.on('roots', (v, old) => {
      if (tree) {
        const kept = stillHidden(hiddenFolders(), old, v);
        if (kept.length < hiddenFolders().length) { hiddenLocal = kept; save({ 'ui.sidebarHidden': kept }); }
        tree.syncRoots();
        if (treeStarted) tree.fill().catch(() => {});
      }
      render();
    }),
    store.on('folder', (v, old) => {
      if (!tree) return;
      tree.paint();
      if (v && v.listing) tree.learn(v.rootId, v.rel, v.listing.folders.length > 0);
      if (v && !(old && nodeKey(v.rootId, v.rel) === nodeKey(old.rootId, old.rel)) && treeStarted) tree.reveal(v.rootId, v.rel).catch(() => {});
    }),
    // files or folders changed: the open levels follow at once, then at most every second and a half
    store.on('libraryTick', () => {
      if (!tree || !treeStarted || treeTimer) return;
      treeTimer = setTimeout(() => { treeTimer = null; treeAt = Date.now(); tree.refresh().catch(() => {}); }, Math.max(150, treeAt + 1500 - Date.now()));
    }),
  ];
  if (tree) {
    offs.push(dropTargets(ctx, tree.el, (t) => {
      const n = tree.nodeAt(t);
      return n && n.rootId !== undefined && { el: tree.rowOf(n.key), rootId: n.rootId, rel: n.rel, name: n.name, spring: () => tree.setOpen(n, true) };
    }));
  }
  if (tree) {
    offs.push(bindAddPlace(ctx, popHost, {
      onAdded: (place, id, waiting) => {
        if (hiddenFolders().includes(`place:${id}`)) setHidden(hiddenFolders().filter((x) => x !== `place:${id}`));
        if (waiting) { openPlace(ctx, place); closeDrawer(); }
      },
      onClose: () => { if (document.activeElement === document.body) tree.focus(); },      // its row was built again meanwhile
    }));
  }
  applyState();
  render();
  if (store.get('home')) { lastHome = store.get('home'); refreshTags(); }

  return () => {
    offs.forEach((f) => f()); offKey();
    globalThis.removeEventListener('resize', onResize);
    root.removeEventListener('keydown', onTrap);
    if (toggleBtn) toggleBtn.removeEventListener('click', onToolbar);
    if (scrim) scrim.removeEventListener('click', onScrim);
    clearTimeout(treeTimer);
    if (tree) tree.destroy();
    closePop(); popHost.remove(); dom.clear(root);
  };
}
