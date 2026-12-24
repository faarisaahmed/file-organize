// View 'folders' (docs/progress/V2-W4-FOLDERS-UI.md): browsing the added folders like a file manager. Owner: W4-FOLDERS-UI.
// A folder is on screen when store.folder is set (views/preview/_search.js openFolder); its files are the results list, so
// selection, preview, sorting and list or grid work as in a search. This view adds what a folder has and a search has not:
//   - the path bar (#view-folders, above the list): enclosing folder, crumbs, "This folder | All inside", New folder, ⋯. It
//     stays while the user searches inside the folder; a crumb then searches in that folder instead;
//   - the subfolders (#results-lead, inside the scrolling list): tiles with counts and a few pictures, and what an empty
//     folder says;
//   - dropping files on tiles and crumbs, the "New folder" popover, and the auto-sort sheet ('rules').
// Without engine.browseFolder nothing of this is there. The sidebar's tree is in views/sidebar.js (views/folders/_tree.js).
import { controller } from './preview/_search.js';
import { menu, thumbBox, fillThumb } from './preview/_common.js';
import { bind, errorText, pushToast, quiet } from './toasts.js';
import { crumbsOf, dirOf, foldCrumbs, folderSub, rootNote, samePlace, sameView } from './folders/_model.js';
import { askNewFolder, bindNewFolder, folderMenu, openPlace, whenMade } from './folders/_menu.js';
import { dragSource, dropTargets } from './folders/_drag.js';
import { bindRules } from './folders/_rules.js';

export const KEYS = [{ combo: 'Mod+ArrowUp', scope: 'global', label: 'Go to the enclosing folder' },
  { combo: 'N', scope: 'list', label: 'New folder' }];

const TILES_FIRST = 60;                // of a folder with very many folders; "Show all" adds the rest while scrolling
const TILES_STEP = 200;
const PEEKS = 3;                       // pictures on a tile
const PEEK_TILES = 60;                 // tiles that get them
const CRUMB_PX = 130;                  // room a crumb usually needs

export function mount(ctx) {
  bind(ctx);
  const { dom, store, engine, keys, fmt } = ctx;
  const { h, icon } = dom;
  const bar = dom.slot('folders');
  const lead = document.getElementById('results-lead');
  if (!bar || !lead || typeof engine.browseFolder !== 'function') { if (bar) bar.hidden = true; return () => {}; }
  dom.clear(bar);
  const ctl = controller(ctx);
  const host = h('div', { class: 'p12-host', id: 'folders-layers' });
  (document.querySelector('.app-layers') || document.body).appendChild(host);
  const caps = () => engine.capabilities || {};
  const canMake = () => Boolean(caps().organize && typeof engine.createFolder === 'function');
  const rootOf = (f) => (store.get('roots') || []).find((r) => f && r.id === f.rootId) || null;
  /** The folder itself is on screen, not a search inside it. */
  const browsing = () => { const f = store.get('folder'); return f && ctl.folderOpen() ? f : null; };

  // ---------------------------------------------------------------- the path bar
  const upBtn = h('button', { type: 'button', class: 'icon-btn fb-up', 'aria-label': 'Enclosing folder', title: `Enclosing folder (${keys.isMac ? '⌘↑' : 'Ctrl ↑'})` }, icon('chevron-up'));
  const crumbs = h('ol', { class: 'fb-crumbs' });
  const nav = h('nav', { class: 'fb-path', 'aria-label': 'Folder path' }, crumbs);
  const hereBtn = h('button', { type: 'button', class: 'seg-btn', 'aria-pressed': 'true' }, 'This folder');
  const allBtn = h('button', { type: 'button', class: 'seg-btn', 'aria-pressed': 'false' }, 'All inside');
  const seg = h('div', { class: 'seg fb-deep', role: 'group', 'aria-label': 'Which files' }, hereBtn, allBtn);
  const newBtn = h('button', { type: 'button', class: 'icon-btn fb-new', 'aria-label': 'New folder', title: 'New folder (N)' }, icon('folder-plus'));
  const moreBtn = h('button', { type: 'button', class: 'icon-btn fb-more', 'aria-label': 'More for this folder', title: 'More', 'aria-haspopup': 'menu' }, icon('more'));
  const note = h('div', { class: 'fb-note', role: 'status', hidden: true });
  bar.append(h('div', { class: 'fb' }, upBtn, nav, h('div', { class: 'fb-tools' }, seg, newBtn, moreBtn)), note);
  upBtn.addEventListener('click', () => goUp());
  hereBtn.addEventListener('click', () => ctl.setFolderDeep(false));
  allBtn.addEventListener('click', () => ctl.setFolderDeep(true));
  newBtn.addEventListener('click', () => { const f = store.get('folder'); if (f) askNewFolder(ctx, f, newBtn); });
  moreBtn.addEventListener('click', () => { const f = store.get('folder'); if (f) folderMenu(ctx, f, moreBtn, { here: true, modes: !seg.hidden && !seg.offsetWidth, alignRight: true }); });

  const visit = (place) => openPlace(ctx, place, { keep: !browsing() });
  function goUp() {
    const f = store.get('folder');
    if (!f || !f.rel) return false;
    const from = f.rel;
    visit({ rootId: f.rootId, rel: dirOf(f.rel) }).then(() => { const at = document.activeElement; if (at === document.body || bar.contains(at) || lead.contains(at) || at.closest('#results-list')) showTile(from); });
    return true;
  }

  function crumbEl(c, last) {
    const b = last ? h('span', { class: 'fb-crumb is-here', 'aria-current': 'location', title: c.name }, c.name)
      : h('button', { type: 'button', class: 'fb-crumb', 'data-rel': c.rel, title: c.name }, c.name);
    if (!last) b.addEventListener('click', () => visit(c));
    b.__place = c;
    return h('li', { class: ['fb-li', last && 'is-last'] }, b, last ? null : icon('chevron-right', { class: 'fb-sep' }));
  }
  function renderBar() {
    const f = store.get('folder');
    bar.hidden = !f;
    document.body.classList.toggle('in-folder', Boolean(f));
    if (!f) return;
    const root = rootOf(f);
    const all = crumbsOf(f.rootId, f.rel, root ? root.name : f.name);
    const { head, hidden, tail } = foldCrumbs(all, Math.max(2, Math.floor((nav.clientWidth || 600) / CRUMB_PX)));
    const had = crumbs.contains(document.activeElement);
    dom.clear(crumbs);
    head.forEach((c, i) => crumbs.appendChild(crumbEl(c, !tail.length && i === head.length - 1)));
    if (hidden.length) {
      const b = h('button', { type: 'button', class: 'fb-crumb fb-fold', 'aria-label': `${hidden.length} more folders`, title: hidden.map((c) => c.name).join(' / '), 'aria-haspopup': 'menu' }, icon('more'));
      b.addEventListener('click', () => menu(b, hidden.map((c) => ({ label: c.name, icon: 'folder', run: () => visit(c) })), { label: 'Folders between' }));
      crumbs.appendChild(h('li', { class: 'fb-li' }, b, icon('chevron-right', { class: 'fb-sep' })));
    }
    tail.forEach((c, i) => crumbs.appendChild(crumbEl(c, i === tail.length - 1)));
    if (had) { const b = crumbs.querySelector('button'); if (b) b.focus({ preventScroll: true }); else upBtn.focus({ preventScroll: true }); }
    const open = browsing();
    upBtn.disabled = !f.rel;
    const l = f.listing;
    seg.hidden = !open || !(f.deep || (l && l.folders.length));
    hereBtn.setAttribute('aria-pressed', String(!f.deep));
    allBtn.setAttribute('aria-pressed', String(Boolean(f.deep)));
    newBtn.hidden = !open || !canMake();
    renderNote(root);
  }
  function renderNote(root) {
    dom.clear(note);
    const q = store.get('queue');
    const scan = root && ((q && q.scanning) || []).find((s) => s.rootId === root.id);
    const n = rootNote(root, { found: (scan && scan.found) || 0, info: engine.info });
    note.hidden = !n;
    if (!n) return;
    note.className = `fb-note is-${n.tone}`;
    note.append(n.tone === 'busy' ? h('span', { class: 'fb-spin', 'aria-hidden': 'true' }) : icon(root.state === 'offline' ? 'offline' : 'warning'), h('span', null, n.text));
    if (n.action) {
      const b = h('button', { type: 'button', class: 'link' }, n.action);
      b.addEventListener('click', () => {
        if (root.state === 'needs_attention') { ctx.actions.openSheet('skips', { rootId: root.id }); return; }
        Promise.resolve(engine.reconnectRoot(root.id)).catch((e) => { if (!quiet(e)) pushToast(store, errorText(e)); });       // inside the click (user activation)
      });
      note.append(b);
    }
  }

  // ---------------------------------------------------------------- the subfolders
  let shownFor = '';                   // which folder the tiles are of
  let limit = TILES_FIRST;
  let focusRel = null;
  let wantFocus = null;                // rel of the tile that gets the focus once it is there
  const peeks = new Map();             // 'root:rel:total' -> hits with a picture
  const peekQueue = [];
  let peeking = 0;

  const io = 'IntersectionObserver' in globalThis ? new IntersectionObserver((list) => {
    for (const x of list) {
      if (!x.isIntersecting) continue;
      if (x.target === sentinel) { if (limit > TILES_FIRST) { limit += TILES_STEP; renderLead(); } continue; }
      io.unobserve(x.target);
      peekQueue.push(x.target);
      pump();
    }
  }, { root: lead.closest('.res-scroll'), rootMargin: '200px' }) : null;
  const sentinel = h('div', { class: 'fv-sentinel', 'aria-hidden': 'true' });

  /** Pictures of the newest files of a folder, two folders at a time, for tiles in view. */
  function pump() {
    while (peeking < 2 && peekQueue.length) {
      const el = peekQueue.pop();
      if (!el.isConnected) continue;
      const { __f: f, __key: key } = el;
      peeking += 1;
      Promise.resolve(peeks.get(key) || engine.folderFiles(f.rootId, f.rel, { sort: 'newest', limit: 12 }).then((p) => p.hits.filter((x) => x.hasThumb).slice(0, PEEKS))).then((hits) => {
        peeks.set(key, hits);
        if (peeks.size > 500) peeks.delete(peeks.keys().next().value);
        if (el.isConnected) fillPeek(el, hits);
      }).catch(() => {}).finally(() => { peeking -= 1; pump(); });
    }
  }
  function fillPeek(el, hits) {
    const box = el.querySelector('.fv-peek');
    if (!box || box.firstChild) return;
    for (const x of hits) { const t = thumbBox(engine, x, 128, 'thumb thumb-s'); box.appendChild(t); fillThumb(engine, t); }
  }

  function tile(f, i) {
    const el = h('button', { type: 'button', class: ['fv-tile', f.project && 'is-project'], 'data-rel': f.rel, tabindex: '-1', title: f.name, 'aria-label': `Folder ${f.name}, ${folderSub(f)}` },
      h('span', { class: 'fv-icon', 'aria-hidden': 'true' }, icon(f.project ? 'code' : 'folder')),
      h('span', { class: 'fv-text' }, h('span', { class: 'fv-name' }, f.name), h('span', { class: 'fv-sub' }, folderSub(f))),
      h('span', { class: 'fv-peek', 'aria-hidden': 'true' }));
    el.__f = f;
    el.__key = `${f.rootId}:${f.rel}:${f.total}`;
    if (f.files && i < PEEK_TILES) { const hits = peeks.get(el.__key); if (hits) fillPeek(el, hits); else if (io) io.observe(el); }
    return el;
  }
  const tiles = () => [...lead.querySelectorAll('.fv-tile')];

  function renderLead() {
    const f = browsing();
    const l = f && f.listing;
    const key = f ? `${f.rootId}:${f.rel}:${f.deep}` : '';
    if (key !== shownFor) { shownFor = key; limit = TILES_FIRST; focusRel = null; wantFocus = null; }
    const had = lead.contains(document.activeElement) && document.activeElement.dataset ? document.activeElement.dataset.rel : null;
    if (io) io.disconnect();
    dom.clear(lead);
    const failed = Boolean(f && ctl.folderError);           // the message below says it (views/results.js)
    const res = failed ? null : store.get('result');
    if (!l || (res && !res.folder)) return;                 // the page before stays until there is something to show
    // only rows of this folder in this mode say how many files it has, or that it has none
    const page = res && sameView(res.folder, f) ? res : null;
    const folders = f.deep ? [] : l.folders.map((x) => ({ ...x, rootId: f.rootId }));
    if (folders.length) {
      if (wantFocus !== null) limit = Math.max(limit, folders.findIndex((x) => x.rel === wantFocus) + 1);      // it may be far down
      const grid = h('div', { class: 'fv-grid', role: 'group', 'aria-label': fmt.plural(folders.length, 'folder') });
      folders.slice(0, limit).forEach((x, i) => grid.appendChild(tile(x, i)));
      lead.append(h('h2', { class: 'side-label fv-label' }, fmt.plural(folders.length, 'folder')), grid);
      if (folders.length > limit) {
        if (limit === TILES_FIRST) {
          const all = h('button', { type: 'button', class: 'link fv-all' }, `Show all ${fmt.count(folders.length)} folders`);
          all.addEventListener('click', () => { const next = folders[limit].rel; limit += TILES_STEP; wantFocus = next; renderLead(); });
          lead.append(all);
        } else { lead.append(sentinel); if (io) io.observe(sentinel); }
      }
      const at = tiles().find((t) => t.dataset.rel === (had ?? focusRel)) || tiles()[0];
      at.tabIndex = 0;
      if (wantFocus !== null && focusTile(wantFocus)) wantFocus = null;
      else if (had != null) at.focus({ preventScroll: true });
      const none = page ? !page.total : !res && !f.deep && l.files === 0;       // the listing knows that there is nothing to wait for
      if (failed) return;
      if (!page && !none) { if (!res) lead.append(loading(f)); }
      else if (!none) lead.append(h('h2', { class: 'side-label fv-label is-files' }, fmt.plural(page.total, 'file')));
      else if (l.total) {
        const all = h('button', { type: 'button', class: 'link' }, `Show ${l.total === 1 ? 'the 1 file' : `all ${fmt.count(l.total)} files`} inside`);
        all.addEventListener('click', () => {
          ctl.setFolderDeep(true);                          // takes this button away: the focus goes to what switches back
          if (document.activeElement === document.body) (allBtn.offsetWidth ? allBtn : moreBtn).focus({ preventScroll: true });
        });
        lead.append(h('p', { class: 'fv-none' }, 'No files directly in this folder. ', all));
      }
    } else if (failed) return;
    else if (!page) { if (!res) lead.append(loading(f)); }
    else if (!page.total) lead.append(emptyFolder(f));
  }

  /** In the place of files that take a while (the controller gives up the rows of the page before then). */
  function loading(f) {
    const n = f.deep ? f.listing.total : f.listing.files;   // counted with the folders
    const grid = store.get('layout') === 'grid';
    return h('div', { class: 'fv-wait' },
      h('p', { class: 'fv-wait-text', role: 'status' }, h('span', { class: 'fb-spin', 'aria-hidden': 'true' }), n > 1 ? `Loading ${fmt.count(n)} files…` : 'Loading files…'),
      h('div', { class: ['fv-wait-files', grid && 'is-grid'], 'aria-hidden': 'true' }, Array.from({ length: grid ? 12 : 6 }, () => h('span', { class: 'skeleton' }))));
  }

  function emptyFolder(f) {
    const root = rootOf(f);
    const busy = root && root.state === 'scanning';
    const make = !busy && canMake() ? h('button', { type: 'button', class: 'btn' }, icon('folder-plus'), 'New folder') : null;
    if (make) make.addEventListener('click', () => askNewFolder(ctx, f, make));
    return h('div', { class: 'empty fv-empty' }, h('div', { class: 'empty-icon', 'aria-hidden': 'true' }, icon('folder')),
      h('h2', { class: 'empty-title' }, busy ? 'Nothing here yet' : 'This folder is empty'),
      h('p', { class: 'empty-text' }, busy ? 'Sift is still looking for files.' : 'Files that Sift leaves out are not shown here.'),
      make ? h('div', { class: 'empty-actions' }, make) : null);
  }

  /** Focus the tile of a folder in this one, drawing the tiles up to it first when it is further down. */
  function showTile(rel) {
    if (!browsing() || focusTile(rel)) return;
    wantFocus = rel;
    renderLead();
    wantFocus = null;
  }
  function focusTile(rel) {
    const t = tiles().find((x) => x.dataset.rel === rel);
    if (!t) return false;
    for (const x of tiles()) x.tabIndex = -1;
    t.tabIndex = 0;
    focusRel = rel;
    t.focus({ preventScroll: true });
    t.scrollIntoView({ block: 'nearest' });
    return true;
  }

  lead.addEventListener('click', (ev) => {
    const t = ev.target.closest('.fv-tile');
    if (!t) return;
    const byKeys = ev.detail === 0;
    openPlace(ctx, t.__f).then(() => { if (byKeys) enterLead('top'); });
  });
  lead.addEventListener('contextmenu', (ev) => {
    const t = ev.target.closest('.fv-tile');
    if (!t) return;
    ev.preventDefault();
    folderMenu(ctx, t.__f, t);
  });
  /** Focus the first folder, or the first file of a folder without folders. */
  function enterLead(from) {
    const list = tiles();
    if (list.length && browsing()) {
      const last = list[list.length - 1].offsetTop;
      return focusTile((from === 'files' ? list.find((x) => x.offsetTop === last) : list[0]).dataset.rel);
    }
    return enterFiles();
  }
  function enterFiles() {
    const v = document.getElementById('view-results');
    return Boolean(v) && !v.dispatchEvent(new CustomEvent('sift:enter-list', { cancelable: true, detail: { files: true } }));
  }
  lead.addEventListener('sift:enter-folders', (ev) => { if (tiles().length && browsing() && enterLead(ev.detail && ev.detail.from)) ev.preventDefault(); });
  lead.addEventListener('keydown', (ev) => {
    const t = ev.target.closest('.fv-tile');
    if (!t) return;
    const done = () => { ev.preventDefault(); ev.stopPropagation(); };
    if (ev.key === 'ContextMenu' || (ev.key === 'F10' && ev.shiftKey)) { done(); folderMenu(ctx, t.__f, t); return; }
    if (ev.metaKey || ev.ctrlKey || ev.altKey || ev.shiftKey) return;
    if (ev.key === 'Enter' || ev.key === ' ') { ev.stopPropagation(); return; }       // the button's own click
    const list = tiles();
    const i = list.indexOf(t);
    const row = list.filter((x) => x.offsetTop === list[0].offsetTop).length;
    let j;
    switch (ev.key) {
      case 'ArrowRight': j = i + 1; break;
      case 'ArrowLeft': j = i - 1; break;
      case 'ArrowDown': j = i + row < list.length ? i + row : list[i].offsetTop < list[list.length - 1].offsetTop ? list.length - 1 : -2; break;
      case 'ArrowUp': j = i - row; break;
      case 'Home': j = 0; break;
      case 'End': j = list.length - 1; break;
      default: return;
    }
    done();
    if (j === -2) { enterFiles(); return; }
    if (j < 0 && ev.key === 'ArrowUp') { const inp = document.getElementById('search-input'); if (inp) inp.focus(); return; }
    if (list[j]) focusTile(list[j].dataset.rel);
  });

  // ---------------------------------------------------------------- wiring
  const results = document.getElementById('view-results');
  const crumbTarget = (t) => { const b = t && t.closest && t.closest('.fb-crumb'); return b && b.__place && !b.classList.contains('is-here') ? { el: b, ...b.__place } : null; };
  const tileTarget = (t) => { const b = t && t.closest && t.closest('.fv-tile'); return b ? { el: b, rootId: b.__f.rootId, rel: b.__f.rel, name: b.__f.name } : null; };
  const offs = [
    dragSource(ctx, results), dropTargets(ctx, crumbs, crumbTarget), dropTargets(ctx, lead, tileTarget),
    bindNewFolder(ctx, host), bindRules(ctx, host),
    whenMade((f) => {
      const open = browsing();
      if (!open || !samePlace(open, { rootId: f.rootId, rel: dirOf(f.rel) })) return;
      wantFocus = f.rel;
      ctl.refreshFolder();
    }),
    store.on('folder', () => { renderBar(); renderLead(); }),
    store.on('q', () => { renderBar(); renderLead(); }),
    store.on('result', (v, old) => { if (!v || !old || v.folder !== old.folder || v.total !== old.total) { renderBar(); renderLead(); } }),
    ctl.on((type) => { if (type === 'error' && ctl.folderError) renderLead(); }),
    store.on('layout', () => { if (lead.querySelector('.fv-wait')) renderLead(); }),
    store.on('roots', () => { renderBar(); if (lead.querySelector('.fv-empty')) renderLead(); }),
    store.on('queue', () => { const f = store.get('folder'); if (f) renderNote(rootOf(f)); }),
    keys.register('Mod+ArrowUp', (ev) => {
      if (store.get('sheet') || store.get('popover') || !store.get('folder')) return false;
      const t = ev && ev.target;
      if (t && t.tagName === 'INPUT' && t.value) return false;         // the start of the text there
      return goUp();
    }, { scope: 'global', label: 'Go to the enclosing folder', owner: 'W4-FOLDERS-UI' }),
    keys.register('N', () => {
      const f = browsing();
      if (!f || !canMake() || store.get('sheet') || store.get('popover')) return false;
      askNewFolder(ctx, f, newBtn);
      return true;
    }, { scope: 'list', label: 'New folder', owner: 'W4-FOLDERS-UI' }),
  ];
  let ro = null;
  if ('ResizeObserver' in globalThis) {
    let w = 0;
    ro = new ResizeObserver(() => { const n = Math.floor(nav.clientWidth / CRUMB_PX); if (n !== w) { w = n; requestAnimationFrame(renderBar); } });
    ro.observe(nav);
  }
  renderBar();
  renderLead();
  return () => {
    offs.forEach((f) => f());
    if (ro) ro.disconnect();
    if (io) io.disconnect();
    host.remove(); dom.clear(bar); dom.clear(lead);
    document.body.classList.remove('in-folder');
  };
}
