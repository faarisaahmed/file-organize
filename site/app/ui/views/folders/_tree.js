// A folder tree (ARIA tree): the "Folders" section of the sidebar and the destination picker. Owner: W4-FOLDERS-UI.
// One level is read at a time (engine.browseFolder) when a folder is opened; long levels show their first LEVEL_ROWS with
// "Show more". The rows are a flat list with aria-level, so a tree of any depth stays shallow in the page.
// Keys: ↑ ↓ Home End move, → opens or goes in, ← closes or goes out, Enter or Space picks, letters jump, Shift+F10 is the menu.
import { h, icon, clear } from '../../dom.js';
import { count as fmtCount, plural } from '../../format.js';
import { crumbsOf, dirOf, nodeKey, shownRoots } from './_model.js';

const LEVEL_ROWS = 100;
const MORE = '//+';                    // ends of the keys of rows that are not folders: no folder path has these
const RETRY = '//!';
const TYPE_MS = 700;

/**
 * opts: label, roots() -> Root[], onPick(node), current() -> {rootId, rel}|null (marked in the list), selectable (a picker:
 * aria-selected instead of aria-current), onMenu(node, el), glyph(root) -> {icon, title}|null, blocked(node) -> why|null.
 * node: {key, rootId, rel, name, total, project, isRoot}.
 */
export function folderTree(ctx, opts) {
  const { engine } = ctx;
  const nodes = new Map();             // key -> node
  let tops = [];                       // keys of the added folders
  let focusKey = null;                 // the row Tab goes to
  let dead = false;
  let typed = '';
  let typedAt = 0;
  const el = h('div', { class: ['ft', opts.className], role: 'tree', 'aria-label': opts.label });

  const mark = (n) => { const c = opts.current(); return Boolean(c && n.key === nodeKey(c.rootId, c.rel)); };
  const canOpen = (n) => n.hasFolders !== false || n.gone;

  function syncRoots() {
    const roots = shownRoots(opts.roots());
    tops = roots.map((r) => {
      const key = nodeKey(r.id, '');
      const old = nodes.get(key);
      const n = old || { key, rootId: r.id, rel: '', isRoot: true, level: 1, parent: null, hasFolders: null, open: false, kids: null, limit: LEVEL_ROWS, project: null };
      n.name = r.name;
      n.root = r;
      if (n.kids === null) n.total = r.fileCount || 0;
      nodes.set(key, n);
      return key;
    });
    const live = new Set(roots.map((r) => r.id));
    for (const [k, n] of nodes) if (!live.has(n.rootId)) nodes.delete(k);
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
        Object.assign(c, { name: f.name, total: f.total, project: f.project || null, hasFolders: f.hasFolders ?? c.hasFolders ?? null, level: n.level + 1, parent: n.key });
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
    const way = crumbsOf(rootId, rel, '').slice(0, -1);
    for (const c of way) {
      const n = nodes.get(nodeKey(c.rootId, c.rel));
      if (!n) { render(); return false; }      // one above could not be read, and says so
      if (!n.kids) await load(n);
      if (dead) return false;
      n.open = true;
    }
    const key = nodeKey(rootId, rel);
    const n = nodes.get(key);
    const up = n && nodes.get(n.parent);
    if (up && up.kids) up.limit = Math.max(up.limit, up.kids.indexOf(key) + 1);
    render();
    const row = rowOf(key);
    if (row && !row.contains(document.activeElement)) row.scrollIntoView({ block: 'nearest' });
    return Boolean(n);
  }

  /** Read every open level again (files or folders changed). */
  async function refresh() {
    syncRoots();
    for (const n of [...nodes.values()]) if (n.open && (n.kids || n.failed) && nodes.get(n.key) === n) { await load(n); if (dead) return; }
    render();
  }

  // ---------------------------------------------------------------- rows
  function visible() {
    const out = [];
    const walk = (keys, parent) => {
      const limit = parent ? parent.limit : keys.length;
      keys.slice(0, limit).forEach((k, i) => {
        const n = nodes.get(k);
        if (!n) return;
        out.push({ n, pos: i + 1, size: keys.length });
        if (!n.open) return;
        if (n.kids) walk(n.kids, n); else out.push(n.failed && !n.reading ? { failed: n } : { wait: n });
      });
      if (keys.length > limit) out.push({ more: parent, left: keys.length - limit });
    };
    walk(tops, null);
    return out;
  }
  const rowOf = (key) => [...el.children].find((r) => r.dataset.key === key) || null;

  function rowEl({ n, pos, size }) {
    const on = mark(n);
    const why = opts.blocked ? opts.blocked(n) : null;
    const g = n.isRoot && opts.glyph ? opts.glyph(n.root) : null;
    const open = canOpen(n);
    const r = h('div', {
      class: ['ft-row', n.isRoot && 'is-root', n.project && 'is-project'], role: 'treeitem', tabindex: '-1', 'data-key': n.key, 'data-root': String(n.rootId), 'data-rel': n.rel,
      'aria-level': String(n.level), 'aria-posinset': String(pos), 'aria-setsize': String(size), 'aria-expanded': open ? String(Boolean(n.open)) : null,
      'aria-label': [n.name, n.project ? 'code project' : null, n.total ? plural(n.total, 'file') : null, g && g.title].filter(Boolean).join(', '),
      'aria-current': !opts.selectable && on ? 'page' : null, 'aria-selected': opts.selectable ? String(on) : null, 'aria-disabled': why ? 'true' : null, title: why || (n.name.length > 22 ? n.name : null),
    },
    h('span', { class: ['ft-twist', !open && 'is-leaf'], 'aria-hidden': 'true' }, open ? icon('chevron-right') : null),
    icon(n.project ? 'code' : 'folder', { class: 'ft-icon' }),
    h('span', { class: 'ft-name' }, n.name),
    g ? h('span', { class: ['ft-glyph', `is-${g.tone || 'warn'}`], title: g.title }, g.icon ? icon(g.icon) : null) : n.total && !opts.noCounts ? h('span', { class: 'ft-count', 'aria-hidden': 'true' }, fmtCount(n.total)) : null,
    opts.onMenu ? h('button', { type: 'button', class: 'icon-btn sm ft-more', tabindex: '-1', 'aria-label': `More for ${n.name}`, title: 'More', 'aria-haspopup': 'menu' }, icon('more')) : null);
    r.style.setProperty('--level', String(n.level - 1));
    return r;
  }

  function render() {
    if (dead) return;
    const had = el.contains(document.activeElement);
    const rows = visible();
    clear(el);
    for (const v of rows) {
      if (v.n) el.appendChild(rowEl(v));
      else if (v.wait) { const w = h('div', { class: 'ft-row is-wait', role: 'treeitem', 'aria-level': String(v.wait.level + 1), 'aria-disabled': 'true' }, 'Loading…'); w.style.setProperty('--level', String(v.wait.level)); el.appendChild(w); }
      else if (v.failed) {
        const r = h('div', { class: 'ft-row is-more is-failed', role: 'treeitem', tabindex: '-1', 'aria-level': String(v.failed.level + 1), 'data-key': v.failed.key + RETRY, title: 'Sift could not read this folder' }, 'Couldn’t open. Try again');
        r.style.setProperty('--level', String(v.failed.level));
        el.appendChild(r);
      } else {
        const m = h('div', { class: 'ft-row is-more', role: 'treeitem', tabindex: '-1', 'aria-level': String(v.more.level + 1), 'data-key': v.more.key + MORE }, `Show ${fmtCount(Math.min(v.left, LEVEL_ROWS * 2))} more`);
        m.style.setProperty('--level', String(v.more.level));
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
    const next = n.kids[n.limit];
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
    if (ev.key === 'ContextMenu' || (ev.key === 'F10' && ev.shiftKey)) { if (n && opts.onMenu) { done(); opts.onMenu(n, row); } return; }
    if (!plain) return;
    switch (ev.key) {
      case 'ArrowDown': done(); focusRow(rows[i + 1]); return;
      case 'ArrowUp': done(); focusRow(rows[i - 1]); return;
      case 'Home': done(); focusRow(rows[0]); return;
      case 'End': done(); focusRow(rows[rows.length - 1]); return;
      case 'ArrowRight': done(); if (n && canOpen(n)) { if (!n.open) setOpen(n, true); else if (n.kids && n.kids.length) focusRow(rows[i + 1]); } return;
      case 'ArrowLeft': done(); if (n && n.open && canOpen(n)) setOpen(n, false); else if (n && n.parent) focusRow(rowOf(n.parent)); return;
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
    openFirst: () => (tops.length === 1 ? setOpen(nodes.get(tops[0]), true) : Promise.resolve()),
    reveal, refresh, paint,
    syncRoots: () => { syncRoots(); render(); },
    focus: () => { const r = rowOf(focusKey) || el.querySelector('.ft-row[data-key]'); if (r) focusRow(r); return Boolean(r); },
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
