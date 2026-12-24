// A folder tree (ARIA tree): the "Folders" section of the sidebar and the destination picker. Owner: W4-FOLDERS-UI.
// One level is read at a time (engine.browseFolder) when a folder is opened; long levels show their first LEVEL_ROWS with
// "Show more". The rows are a flat list with aria-level, so a tree of any depth stays shallow in the page.
// Keys: ↑ ↓ Home End move, → opens or goes in, ← closes or goes out, Enter or Space picks, letters jump, Shift+F10 is the menu.
import { h, icon, clear } from '../../dom.js';
import { count as fmtCount, plural } from '../../format.js';
import { crumbsOf, dirOf, nodeKey, shownRoots } from './_model.js';
import { rootIcon } from './_places.js';

const LEVEL_ROWS = 100;
const MORE = '//+';                    // ends of the keys of rows that are not folders: no folder path has these
const RETRY = '//!';
export const MORE_FOLDERS = '//more';  // the row that keeps what the sidebar does not show
const TYPE_MS = 700;

/**
 * opts: label, roots() -> Root[], onPick(node), current() -> {rootId, rel}|null (marked in the list), selectable (a picker:
 * aria-selected instead of aria-current), onMenu(node, el), glyph(root) -> {icon, title}|null, blocked(node) -> why|null.
 * layout() -> {rows, more} (_places.js): the first level, else it is the added folders; moreOpen, onMoreOpen(open): "More folders".
 * node: {key, rootId, rel, name, total, project, isRoot, icon}. Rows of the first level also have hideId and side. Three kinds
 * are no folder of the tree (no rootId): `missing` (a standard folder that is not added), `link` (a hidden row whose folder
 * is further down in the tree: {rootId, rel}) and `group` (More folders).
 */
export function folderTree(ctx, opts) {
  const { engine } = ctx;
  const nodes = new Map();             // key -> node
  let tops = [];                       // keys of the first level
  let first = new Set();               // those and the rows in "More folders": a folder has one row, so its parent does not list it again
  let focusKey = null;                 // the row Tab goes to
  let dead = false;
  let typed = '';
  let typedAt = 0;
  const el = h('div', { class: ['ft', opts.className], role: 'tree', 'aria-label': opts.label });

  const mark = (n) => { const c = opts.current(); return Boolean(c && n.key === nodeKey(c.rootId, c.rel)); };
  const canOpen = (n) => n.group || (n.hasFolders !== false && !(n.kids && n.kids.length && n.kids.every((k) => first.has(k)))) || n.gone;
  const inMore = (key) => { const g = nodes.get(MORE_FOLDERS); return Boolean(g) && g.kids.includes(key); };

  function syncRoots() {
    const roots = shownRoots(opts.roots());
    const byId = new Map(roots.map((r) => [r.id, r]));
    const places = ctx.engine.info && ctx.engine.info.places;
    const plan = opts.layout ? opts.layout() : { rows: roots.map((r) => ({ rootId: r.id, rel: '', name: r.name, icon: rootIcon(r, places) })), more: [] };
    const lost = nodes.get(focusKey);
    const put = (x, away) => {
      const key = x.missing || (away && x.rel) ? x.hideId : nodeKey(x.rootId, x.rel);
      let n = nodes.get(key);
      if (!n) {
        n = { key, open: false, kids: null, limit: LEVEL_ROWS, project: null, hasFolders: null, parent: null };
        if (x.missing) Object.assign(n, { missing: x.missing, hasFolders: false });
        else if (away && x.rel) Object.assign(n, { link: { rootId: x.rootId, rel: x.rel }, hasFolders: false });
        else Object.assign(n, { rootId: x.rootId, rel: x.rel, isRoot: !x.rel, parent: x.rel ? nodeKey(x.rootId, dirOf(x.rel)) : null });
        nodes.set(key, n);
      }
      Object.assign(n, { name: x.name, icon: x.icon, hideId: x.hideId, side: x.side });
      if (n.isRoot) { n.root = byId.get(n.rootId); if (n.kids === null) n.total = n.root.fileCount || 0; }
      return key;
    };
    // a standard folder that the folder it is in does not have (it was read) gets no row
    const there = (x) => { const up = x.rel ? nodes.get(nodeKey(x.rootId, dirOf(x.rel))) : null; return !up || !up.kids || up.kids.includes(nodeKey(x.rootId, x.rel)); };
    tops = plan.rows.filter(there).map((x) => put(x, false));
    const more = plan.more.map((x) => put(x, true));
    first = new Set([...tops, ...more]);
    if (more.length) {
      const g = nodes.get(MORE_FOLDERS) || { key: MORE_FOLDERS, group: true, name: 'More folders', icon: 'more', open: Boolean(opts.moreOpen), limit: Infinity };
      g.kids = more;
      nodes.set(MORE_FOLDERS, g);
      tops.push(MORE_FOLDERS);
    } else nodes.delete(MORE_FOLDERS);
    for (const [k, n] of nodes) if (n.missing || n.link ? !first.has(k) : !n.group && !byId.has(n.rootId)) nodes.delete(k); else if (!first.has(k)) Object.assign(n, { hideId: null, side: null });
    // a folder that was added or taken out keeps the focus, although its row is another one now
    if (lost && lost.hideId && !nodes.has(focusKey)) focusKey = [...first].find((k) => nodes.get(k).hideId === lost.hideId) || focusKey;
  }

  /** The folders that are shown above their place in the tree get their counts from the folder they are in. */
  const feeds = () => new Set(tops.map((k) => nodes.get(k)).filter((n) => n && n.rel).map((n) => n.parent));
  async function fill() {
    const todo = [...feeds()].map((k) => nodes.get(k)).filter((n) => n && !n.kids);
    if (!todo.length) return;
    await Promise.all(todo.map(load));
    render();
  }

  /** Read the folders of a node. Resolves when its children are known (or could not be read). */
  function load(n) {
    if (n.reading) return n.reading;
    n.reading = (async () => {
      let l = null;
      try { l = await engine.browseFolder(n.rootId, n.rel); n.failed = false; } catch { n.failed = true; }
      n.reading = null;
      if (dead || nodes.get(n.key) !== n) return;
      if (!l) return;                     // a level that was never read stays unread: it says so, and opening it again tries again
      n.total = l.total;
      n.kids = l.folders.map((f) => {
        const key = nodeKey(n.rootId, f.rel);
        const c = nodes.get(key) || { key, rootId: n.rootId, rel: f.rel, isRoot: false, open: false, kids: null, limit: LEVEL_ROWS };
        Object.assign(c, { name: f.name, total: f.total, project: f.project || null, hasFolders: f.hasFolders ?? c.hasFolders ?? null, parent: n.key });
        nodes.set(key, c);
        return key;
      });
      n.hasFolders = n.kids.length > 0;
      const kids = new Set(n.kids);
      for (const [k, c] of nodes) if (c.parent === n.key && !kids.has(k)) drop(c);
    })();
    return n.reading;
  }
  function drop(n) {
    nodes.delete(n.key);
    for (const k of n.kids || []) { const c = nodes.get(k); if (c) drop(c); }
  }

  async function setOpen(n, open) {
    if (!n || n.open === open) return;
    n.open = open;
    if (n.group && opts.onMoreOpen) opts.onMoreOpen(open);
    if (open && !n.kids) {
      const p = load(n);
      // a level that answers at once opens in one step, without a "Loading" row flashing by
      const quick = await Promise.race([p.then(() => true), new Promise((r) => setTimeout(r, 120, false))]);
      if (!quick) { render(); await p; }
    }
    render();
  }

  /** Open the way to a folder, so its row is there. */
  async function reveal(rootId, rel) {
    const crumbs = crumbsOf(rootId, rel, '');
    let from = crumbs.length - 1;                // the row it is under: the added folder, or a standard folder inside that
    while (from > 0 && !first.has(nodeKey(rootId, crumbs[from].rel))) from -= 1;
    if (inMore(nodeKey(rootId, crumbs[from].rel)) && !nodes.get(MORE_FOLDERS).open) { render(); return false; }      // hidden stays hidden
    for (const c of crumbs.slice(from, -1)) {
      const n = nodes.get(nodeKey(c.rootId, c.rel));
      if (!n) { render(); return false; }      // one above could not be read, and says so
      if (!n.kids) await load(n);
      if (dead) return false;
      n.open = true;
    }
    const key = nodeKey(rootId, rel);
    const n = nodes.get(key);
    const up = n && nodes.get(n.parent);
    if (up && up.kids && !first.has(key)) up.limit = Math.max(up.limit, up.kids.indexOf(key) + 1);
    render();
    const row = rowOf(key);
    if (row && !row.contains(document.activeElement)) row.scrollIntoView({ block: 'nearest' });
    return Boolean(n);
  }

  /** Read every open level again (files or folders changed). */
  async function refresh() {
    syncRoots();
    const feed = feeds();
    for (const n of [...nodes.values()]) if (!n.group && (n.open || feed.has(n.key)) && (n.kids || n.failed) && nodes.get(n.key) === n) { await load(n); if (dead) return; }
    render();
  }

  // ---------------------------------------------------------------- rows
  function visible() {
    const out = [];
    const walk = (all, parent, level) => {
      const keys = parent && !parent.group ? all.filter((k) => !first.has(k)) : all;
      const limit = parent ? parent.limit : keys.length;
      keys.slice(0, limit).forEach((k, i) => {
        const n = nodes.get(k);
        if (!n) return;
        out.push({ n, pos: i + 1, size: keys.length, level });
        if (!n.open) return;
        if (n.kids) walk(n.kids, n, level + 1); else out.push({ ...(n.failed && !n.reading ? { failed: n } : { wait: n }), level: level + 1 });
      });
      if (keys.length > limit) out.push({ more: parent, left: keys.length - limit, level });
    };
    walk(tops, null, 1);
    return out;
  }
  const rowOf = (key) => [...el.children].find((r) => r.dataset.key === key) || null;

  function rowEl({ n, pos, size, level }) {
    const on = mark(n);
    const why = opts.blocked ? opts.blocked(n) : null;
    const g = n.isRoot && opts.glyph ? opts.glyph(n.root) : null;
    const open = canOpen(n);
    const r = h('div', {
      class: ['ft-row', first.has(n.key) && 'is-root', n.project && 'is-project', n.missing && 'is-off', n.group && 'is-group'], role: 'treeitem', tabindex: '-1', 'data-key': n.key,
      'data-root': n.rootId === undefined ? null : String(n.rootId), 'data-rel': n.rel, 'aria-level': String(level), 'aria-haspopup': n.missing ? 'dialog' : null, 'aria-posinset': String(pos), 'aria-setsize': String(size), 'aria-expanded': open ? String(Boolean(n.open)) : null,
      'aria-label': [n.name, n.missing ? 'not in Sift yet' : null, n.project ? 'code project' : null, n.total ? plural(n.total, 'file') : null, g && g.title].filter(Boolean).join(', '),
      'aria-current': !opts.selectable && on ? 'page' : null, 'aria-selected': opts.selectable ? String(on) : null, 'aria-disabled': why ? 'true' : null, title: why || (n.missing ? `${n.name} is not in Sift yet` : n.name.length > 22 ? n.name : null),
    },
    h('span', { class: ['ft-twist', !open && 'is-leaf'], 'aria-hidden': 'true' }, open ? icon('chevron-right') : null),
    icon(n.project ? 'code' : (first.has(n.key) || n.group) && n.icon ? n.icon : 'folder', { class: 'ft-icon' }),
    h('span', { class: 'ft-name' }, n.name),
    g ? h('span', { class: ['ft-glyph', `is-${g.tone || 'warn'}`], title: g.title }, g.icon ? icon(g.icon) : null) : n.total && !opts.noCounts ? h('span', { class: 'ft-count', 'aria-hidden': 'true' }, fmtCount(n.total)) : null,
    opts.onMenu && !n.group ? h('button', { type: 'button', class: 'icon-btn sm ft-more', tabindex: '-1', 'aria-label': `More for ${n.name}`, title: 'More', 'aria-haspopup': 'menu' }, icon('more')) : null);
    r.style.setProperty('--level', String(level - 1));
    return r;
  }

  function render() {
    if (dead) return;
    const had = el.contains(document.activeElement);
    const rows = visible();
    clear(el);
    for (const v of rows) {
      if (v.n) el.appendChild(rowEl(v));
      else if (v.wait) { const w = h('div', { class: 'ft-row is-wait', role: 'treeitem', 'aria-level': String(v.level), 'aria-disabled': 'true' }, 'Loading…'); w.style.setProperty('--level', String(v.level - 1)); el.appendChild(w); }
      else if (v.failed) {
        const r = h('div', { class: 'ft-row is-more is-failed', role: 'treeitem', tabindex: '-1', 'aria-level': String(v.level), 'data-key': v.failed.key + RETRY, title: 'Sift could not read this folder' }, 'Couldn’t open. Try again');
        r.style.setProperty('--level', String(v.level - 1));
        el.appendChild(r);
      } else {
        const m = h('div', { class: 'ft-row is-more', role: 'treeitem', tabindex: '-1', 'aria-level': String(v.level), 'data-key': v.more.key + MORE }, `Show ${fmtCount(Math.min(v.left, LEVEL_ROWS * 2))} more`);
        m.style.setProperty('--level', String(v.level - 1));
        el.appendChild(m);
      }
    }
    const cur = opts.current();
    const at = rowOf(focusKey) || (cur && rowOf(nodeKey(cur.rootId, cur.rel))) || el.querySelector('.ft-row[data-key]');
    if (at) { at.tabIndex = 0; focusKey = at.dataset.key; if (had) at.focus({ preventScroll: true }); }
  }

  /** Move the marks without building the rows again. */
  function paint() {
    for (const r of el.children) {
      const n = nodes.get(r.dataset.key);
      if (!n) continue;
      const on = mark(n);
      if (opts.selectable) r.setAttribute('aria-selected', String(on));
      else if (on) r.setAttribute('aria-current', 'page'); else r.removeAttribute('aria-current');
    }
  }

  function focusRow(row) {
    if (!row || !row.dataset.key) return;
    for (const r of el.querySelectorAll('[tabindex="0"]')) r.tabIndex = -1;
    row.tabIndex = 0;
    focusKey = row.dataset.key;
    row.focus({ preventScroll: true });
    row.scrollIntoView({ block: 'nearest' });
  }

  function pick(n) {
    if (n.group) { setOpen(n, !n.open); return; }
    if (opts.blocked && opts.blocked(n)) return;
    opts.onPick(n);
  }
  /** The row under a level: "Show more", or "Try again" when it could not be read. */
  async function showMore(key) {
    if (key.endsWith(RETRY)) {
      const n = nodes.get(key.slice(0, -RETRY.length));
      if (!n) return;
      focusKey = n.key;
      const p = load(n);
      render();
      await p;
      render();
      return;
    }
    const n = nodes.get(key.slice(0, -MORE.length));
    if (!n) return;
    const next = n.kids.filter((k) => !first.has(k))[n.limit];
    n.limit += LEVEL_ROWS * 2;
    render();
    focusRow(rowOf(next));
  }

  el.addEventListener('click', (ev) => {
    const row = ev.target.closest('.ft-row');
    if (!row || !row.dataset.key) return;
    if (row.classList.contains('is-more')) { showMore(row.dataset.key); return; }
    const n = nodes.get(row.dataset.key);
    if (!n) return;
    focusKey = n.key;
    if (ev.target.closest('.ft-more')) { opts.onMenu(n, ev.target.closest('.ft-more')); return; }
    if (ev.target.closest('.ft-twist') && canOpen(n)) { setOpen(n, !n.open); return; }
    focusRow(row);
    if (mark(n) && canOpen(n)) setOpen(n, !n.open); else pick(n);
  });
  el.addEventListener('contextmenu', (ev) => {
    const row = ev.target.closest('.ft-row');
    const n = row && nodes.get(row.dataset.key);
    if (!n || !opts.onMenu) return;
    ev.preventDefault();
    if (n.group) return;
    focusRow(row);
    opts.onMenu(n, row);
  });
  el.addEventListener('keydown', (ev) => {
    if (ev.target.closest('.ft-more') || ev.isComposing) return;
    const row = ev.target.closest('.ft-row');
    if (!row) return;
    const plain = !(ev.metaKey || ev.ctrlKey || ev.altKey);
    const rows = [...el.querySelectorAll('.ft-row[data-key]')];
    const i = rows.indexOf(row);
    const n = nodes.get(row.dataset.key);
    const done = () => { ev.preventDefault(); ev.stopPropagation(); };
    if (ev.key === 'ContextMenu' || (ev.key === 'F10' && ev.shiftKey)) { if (n && !n.group && opts.onMenu) { done(); opts.onMenu(n, row); } return; }
    if (!plain) return;
    switch (ev.key) {
      case 'ArrowDown': done(); focusRow(rows[i + 1]); return;
      case 'ArrowUp': done(); focusRow(rows[i - 1]); return;
      case 'Home': done(); focusRow(rows[0]); return;
      case 'End': done(); focusRow(rows[rows.length - 1]); return;
      case 'ArrowRight': done(); if (n && canOpen(n)) { if (!n.open) setOpen(n, true); else if (n.kids && n.kids.length) focusRow(rows[i + 1]); } return;
      case 'ArrowLeft': done(); if (n && n.open && canOpen(n)) setOpen(n, false); else if (n) focusRow(rowOf(inMore(n.key) ? MORE_FOLDERS : first.has(n.key) ? null : n.parent)); return;
      case 'Enter': case ' ': done(); if (row.classList.contains('is-more')) showMore(row.dataset.key); else if (n) pick(n); return;
      default:
    }
    if (ev.key.length === 1 && /[\p{L}\p{N}]/u.test(ev.key)) {
      done();
      const now = Date.now();
      typed = now - typedAt < TYPE_MS ? typed + ev.key.toLowerCase() : ev.key.toLowerCase();
      typedAt = now;
      const from = typed.length > 1 ? i : i + 1;
      const order = [...rows.slice(from), ...rows.slice(0, from)];
      focusRow(order.find((r) => { const x = nodes.get(r.dataset.key); return x && x.name.toLowerCase().startsWith(typed); }));
    }
  });

  syncRoots();
  render();
  return {
    el,
    get nodes() { return nodes; },
    nodeAt: (target) => { const r = target && target.closest && target.closest('.ft-row'); return r && el.contains(r) ? nodes.get(r.dataset.key) || null : null; },
    rowOf,
    setOpen,
    /** Open the only added folder, so its folders are there without a click. */
    openFirst: () => { const own = tops.map((k) => nodes.get(k)).filter((n) => n && n.rootId !== undefined); return own.length === 1 ? setOpen(own[0], true) : Promise.resolve(); },
    fill,
    reveal, refresh, paint,
    syncRoots: () => { syncRoots(); render(); },
    focus: (key = null) => { const r = (key && rowOf(key)) || rowOf(focusKey) || el.querySelector('.ft-row[data-key]'); if (r) focusRow(r); return Boolean(r); },
    /** The folder view read this folder: an empty one needs no arrow. */
    learn(rootId, rel, hasFolders) {
      const n = nodes.get(nodeKey(rootId, rel));
      if (!n || n.isRoot || n.hasFolders === hasFolders || n.kids) return;
      n.hasFolders = hasFolders;
      render();
    },
    /** The row of the folder above, for a folder that is not in the tree (made just now). */
    async added(rootId, rel) {
      const up = nodes.get(nodeKey(rootId, dirOf(rel)));
      if (!up) return false;
      await load(up);
      return reveal(rootId, rel);
    },
    destroy() { dead = true; clear(el); el.remove(); },
  };
}
