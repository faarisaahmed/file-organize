// View 'selection' (docs/V2-PLAN.md §3.5.13; docs/SPEC.md §3.7, §3.10): the capsule that floats over the results while
// two or more files are selected (N selected · Tag · Star · Rename · Move · Trash · x), the Trash confirmation, the Save
// search and single-file Rename popovers, and the keys T / R / M / ⌘⌫ / ⌘S. Owner: W3-ACTIONS (was P12). Buttons
// whose capability is false are hidden (data-cap, §3.13).
import { applyCapabilities } from '../../engine/contract.js';
import { put, bind, popoverFrame, showLayer, placePopover, plural, pushToast, errorText, quiet, typingIn } from './toasts.js';
import { applyAndTrack, reportDone } from './organize.js';
import { tokenize, SCOPE_FIELDS } from './preview/_query.js';
import { kindTile } from '../kinds.js';
import { BIN, THE_BIN } from '../words.js';

export const KEYS = [
  { combo: 'T', scope: 'list', label: 'Tag' },
  { combo: 'R', scope: 'list', label: 'Rename' },
  { combo: 'M', scope: 'list', label: 'Move' },
  { combo: 'Mod+Backspace', scope: 'list', label: 'Trash' },
  { combo: 'Mod+S', scope: 'global', label: 'Save search' },
];

const POPOVERS = ['trash', 'save', 'rename'];

/** Free text of a query without filters (`type:pdf`, `-in:x`, chips like `last week`); scope prefixes become words. */
export function withoutFilters(s, chips) {
  let t = tokenize(String(s || '')).map((tk) => {
    if (tk.type !== 'field') return tk.raw;
    return SCOPE_FIELDS[tk.field] && tk.value && !tk.neg ? tk.value : '';
  }).join('');
  for (const c of chips || []) if (c && c.raw && c.key !== 'scope') t = t.split(c.raw).join(' ');
  return t.replace(/\s+/g, ' ').trim();
}

/**
 * Name prefilled in the Save search popover (§11.1: the query text minus filters): the free text of the field
 * (store `text`, pills already apart), else q with its filter tokens removed; a filter-only query falls back to
 * the pill labels.
 */
export function saveName({ text, q, pills, chips } = {}) {
  const fromText = withoutFilters(text, chips);
  if (fromText) return fromText;
  const fromQ = withoutFilters(q, chips);
  if (fromQ) return fromQ;
  return (pills || []).filter((p) => p && p.label && p.key !== 'scope').map((p) => p.label).join(' · ');
}
const base = (p) => String(p || '').split('/').filter(Boolean).pop() || '';

export function mount(ctx) {
  bind(ctx);
  const { dom, keys, store, engine, actions } = ctx;
  const h = dom.h;
  const root = dom.slot('selection');
  if (!root) return () => {};
  dom.clear(root);
  const popHost = h('div', { class: 'p12-host' });
  document.body.appendChild(popHost);
  const caps = () => engine.capabilities || {};

  const selected = () => [...(store.get('selection') || [])];
  /** The files an action applies to: the selection, else the previewed file. */
  const targets = () => {
    const sel = selected();
    if (sel.length) return sel;
    const p = store.get('previewId');
    return p != null ? [p] : [];
  };
  const hitsById = () => new Map(((store.get('result') && store.get('result').hits) || []).map((x) => [x.id, x]));

  // ---------------------------------------------------------------- capsule
  // Built once and updated in place: a rebuilt bar would drop the keyboard focus after every star, silence the live
  // count and spring in again.
  const count = h('span', { class: 'selbar-n' });
  const button = (act, label, iconName, title, onclick, opts = {}) => h('button', {
    type: 'button', class: ['selbar-btn', opts.danger && 'is-danger'], 'data-act': act, 'data-cap': opts.cap || null,
    'aria-label': label, title, onclick,
  }, dom.icon(iconName), h('span', { class: 'selbar-label' }, label));
  const delKey = keys.isMac ? '⌘⌫' : 'Del';
  const trashTitle = caps().siftTrash && !caps().systemTrash ? 'Move to the Sift Trash folder' : `Move to ${BIN}`;
  const starBtn = button('star', 'Star', 'star', 'Star (S)', () => toggleStar());
  const bar = h('div', { class: 'selbar', role: 'toolbar', 'aria-label': 'Selected files', hidden: true },
    // the word "files" is read out, not shown
    h('span', { class: 'selbar-count', 'aria-live': 'polite' }, count, h('span', { class: 'sr-only' }, ' files'), h('span', { class: 'selbar-word' }, ' selected')),
    h('span', { class: 'selbar-sep', 'aria-hidden': 'true' }),
    button('tag', 'Tag', 'tag', 'Tag (T)', (ev) => actions.tag(selected(), ev.currentTarget)),
    starBtn,
    button('rename', 'Rename', 'pencil', 'Rename (R)', (ev) => actions.rename(selected(), ev.currentTarget), { cap: 'renameFiles' }),
    button('move', 'Move', 'folder', 'Move to a folder (M)', () => actions.move(selected()), { cap: 'moveFiles' }),
    button('trash', caps().siftTrash && !caps().systemTrash ? 'Trash' : BIN, 'trash', `${trashTitle} (${delKey})`, (ev) => actions.trash(selected(), ev.currentTarget), { cap: 'organize', danger: true }),
    h('span', { class: 'selbar-sep', 'aria-hidden': 'true' }),
    h('button', { type: 'button', class: 'icon-btn selbar-clear', 'aria-label': 'Clear selection', title: 'Clear selection (Esc)', onclick: () => store.set({ selection: new Set() }) }, dom.icon('x')));
  put(root, bar);

  const allStarred = () => {
    const hits = hitsById();
    const sel = selected();
    return sel.length > 0 && sel.every((id) => hits.get(id) && hits.get(id).favorite);
  };
  async function toggleStar() {
    const ids = selected();
    const on = !allStarred();
    try {
      await engine.setFavorite(ids, on);
      const res = store.get('result');           // show it now, not at the next live refresh
      if (!res) return;
      const set = new Set(ids);
      store.set({ result: { ...res, hits: res.hits.map((x) => (set.has(x.id) ? { ...x, favorite: on } : x)), __derived: true } });
    } catch (e) { if (!quiet(e)) pushToast(store, errorText(e)); }
  }

  let before = new Set();
  const renderBar = () => {
    const sel = store.get('selection') || new Set();
    // B11 (V2-PLAN §4.1): the capsule is for 2+ files. One file is acted on from the preview, the context menu and
    // the keys T / R / M / ⌘⌫.
    const show = sel.size >= 2;
    const was = before; before = new Set(sel);
    if (!show && bar.contains(document.activeElement)) {
      const list = document.getElementById('results-list');
      if (list) list.focus({ preventScroll: true });
    }
    bar.hidden = !show;
    document.body.classList.toggle('has-capsule', show);      // the list makes room at its end (selection.css)
    if (!show) return;
    const n = sel.size.toLocaleString('en-US');
    if (count.textContent !== n) count.textContent = n;
    const on = allStarred();
    starBtn.setAttribute('aria-pressed', String(on));
    starBtn.classList.toggle('on', on);
    starBtn.title = on ? 'Remove the star (S)' : 'Star (S)';
    const added = [...sel].filter((id) => !was.has(id));
    if (added.length) uncover(added);
  };
  /** Scroll the row that was just picked out from under the capsule; ⌘A and other whole ranges stay where they are. */
  function uncover(added) {
    const pid = store.get('previewId');
    const id = added.length === 1 ? added[0] : added.includes(pid) ? pid : null;
    if (id == null) return;
    requestAnimationFrame(() => {
      const row = document.getElementById(`hit-${id}`);
      const scroller = row && row.closest('.res-scroll');
      if (!scroller || bar.hidden) return;
      const cap = root.parentElement.getBoundingClientRect();
      const r = row.getBoundingClientRect();
      const by = r.bottom + 8 - cap.top;
      if (by <= 0 || r.top > cap.bottom) return;
      const still = globalThis.matchMedia && globalThis.matchMedia('(prefers-reduced-motion: reduce)').matches;
      scroller.scrollBy({ top: by, behavior: still ? 'auto' : 'smooth' });
    });
  }
  /** Where a popover opened by a key belongs: at the capsule's button, else at the file's row, else in the middle. */
  const anchorFor = (name, ids) => {
    const b = bar.hidden ? null : bar.querySelector(`[data-act="${name}"]`);
    if (b && !b.hidden) return b;
    const row = ids.length === 1 ? document.getElementById(`hit-${ids[0]}`) : null;
    const box = row && row.closest('.res-scroll');
    if (!box) return null;
    const r = row.getBoundingClientRect(); const v = box.getBoundingClientRect();
    return r.bottom > v.top && r.top < v.bottom ? row : null;
  };
  const offs = [store.on('selection', renderBar), store.on('result', renderBar)];
  applyCapabilities(bar, caps());
  renderBar();

  // ---------------------------------------------------------------- popovers
  let closePop = null;
  const syncPop = () => {
    if (closePop) { const c = closePop; closePop = null; c(); }
    const p = store.get('popover');
    if (!p || !POPOVERS.includes(p.kind)) return;
    const frame = popoverFrame(ctx, { kind: p.kind, label: { trash: caps().siftTrash && !caps().systemTrash ? 'Move to Sift Trash' : `Move to ${BIN}`, save: 'Save search', rename: 'Rename' }[p.kind], className: `pop-${p.kind}` });
    let alive = true;
    const cleanup = { fn: null };
    if (p.kind === 'trash') cleanup.fn = renderTrash(frame, p.args || {}, () => alive);
    if (p.kind === 'save') renderSave(frame, p.args || {}, () => alive);
    if (p.kind === 'rename') renderRename(frame, p.args || {}, () => alive);
    const unmount = showLayer(popHost, frame, { anchor: p.anchor, popover: true });
    closePop = () => { alive = false; if (cleanup.fn) cleanup.fn(); unmount(); };
  };
  const reposition = (frame, anchor) => placePopover(frame.box, anchor);

  function renderTrash(frame, args, isAlive) {
    const list = args.ids || [];
    const c = caps();
    const where = c.siftTrash && !c.systemTrash ? 'the Sift Trash folder' : BIN;
    const head = h('h2', { class: 'pop-title' }, `Move ${plural(list.length, 'file')} to ${where}?`);
    const body = h('div', { class: 'pop-content' }, h('p', { class: 'pop-hint' }, 'Checking the files…'));
    const status = h('p', { class: 'pop-status', role: 'status' });
    const cancel = h('button', { type: 'button', class: 'btn', onclick: () => store.set({ popover: null }) }, 'Cancel');
    const go = h('button', { type: 'button', class: 'btn danger', disabled: true, 'data-autofocus': '' }, c.siftTrash && !c.systemTrash ? 'Move to Sift Trash' : `Move to ${BIN}`);
    put(frame.body, head, body, status, h('div', { class: 'pop-actions' }, cancel, go));
    let plan = null;
    (async () => {
      try {
        plan = await engine.planOrganize({ op: 'trash', ids: list });
        if (!isAlive()) return;
        const ok = plan.items.filter((i) => i.status !== 'skip');
        const skip = plan.items.filter((i) => i.status === 'skip');
        dom.clear(body);
        head.textContent = ok.length ? `Move ${plural(ok.length, 'file')} to ${where}?` : `Nothing can be moved to ${c.siftTrash && !c.systemTrash ? 'Sift Trash' : THE_BIN}`;
        const hits = hitsById();
        const names = h('ul', { class: 'trash-names' }, ok.slice(0, 10).map((i) => h('li', null, kindTile(hits.get(i.id) || null, 16), h('bdi', null, base(i.displaySrc || i.src)))));
        put(body, ok.length ? names : null,
          ok.length > 10 ? h('p', { class: 'pop-hint' }, `+ ${(ok.length - 10).toLocaleString('en-US')} more`) : null,
          skip.length ? h('div', { class: 'trash-skipped' }, h('p', { class: 'skip-head' }, `${plural(skip.length, 'file')} will be left alone:`),
            h('ul', null, skip.slice(0, 10).map((i) => h('li', null, h('bdi', null, base(i.displaySrc || i.src)), h('span', { class: 'muted' }, `: ${i.reason || 'skipped'}`))))) : null,
          (plan.warnings || []).filter((w) => w.code !== 'missing' || !skip.length).map((w) => h('p', { class: 'pop-warning' }, w.message)),
          h('p', { class: 'pop-foot' }, 'You can undo this right after, or later from History.'));
        go.textContent = `Move ${ok.length.toLocaleString('en-US')} to ${c.siftTrash && !c.systemTrash ? 'Sift Trash' : BIN}`;
        go.disabled = !ok.length;
        if (ok.length) go.focus(); else cancel.focus();
        reposition(frame, store.get('popover') && store.get('popover').anchor);
      } catch (e) {
        if (!isAlive()) return;
        dom.clear(body);
        status.textContent = errorText(e);
        status.className = 'pop-status is-error';
      }
    })();
    go.addEventListener('click', async () => {
      if (!plan || go.disabled) return;
      go.disabled = true; cancel.disabled = true;
      go.textContent = 'Moving…';
      try {
        const b = await applyAndTrack(ctx, plan);
        if (store.get('popover') && store.get('popover').kind === 'trash') store.set({ popover: null });
        reportDone(ctx, plan, b);
      } catch (e) {
        if (!isAlive()) { if (!quiet(e)) pushToast(store, errorText(e)); return; }
        status.textContent = errorText(e);
        status.className = 'pop-status is-error';
        go.disabled = false; cancel.disabled = false;
        go.textContent = 'Try again';
      }
    });
    return null;
  }

  function renderSave(frame, args, isAlive) {
    const query = String(args.query || store.get('q') || '').trim();
    const res = store.get('result');
    const name0 = saveName({ text: store.get('text'), q: query, pills: store.get('pills'), chips: res && res.q === query ? res.chips : null });
    const input = h('input', { type: 'text', class: 'pop-input', value: name0.slice(0, 80), 'aria-label': 'Name of the saved search', 'data-autofocus': '', 'data-select': '', maxlength: '80', spellcheck: 'false' });
    input.value = name0.slice(0, 80);
    const status = h('p', { class: 'pop-status', role: 'status' });
    const save = h('button', { type: 'submit', class: 'btn primary' }, 'Save');
    const form = h('form', { class: 'pop-form' },
      h('h2', { class: 'pop-title' }, 'Save this search'),
      h('p', { class: 'pop-query' }, dom.icon('search'), h('code', null, query)),
      input, status,
      h('div', { class: 'pop-actions' }, h('button', { type: 'button', class: 'btn', onclick: () => store.set({ popover: null }) }, 'Cancel'), save));
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const name = input.value.trim();
      if (!name) { status.textContent = 'Give it a name.'; status.className = 'pop-status is-error'; return; }
      save.disabled = true;
      try {
        await engine.saveSearch(name, query);
        if (!isAlive()) return;
        store.set({ popover: null });
        pushToast(store, `Saved “${name}”. It's in the sidebar under Saved searches.`);
      } catch (e) {
        if (!isAlive()) return;
        save.disabled = false;
        status.textContent = e && e.code === 'E_CONFLICT' ? 'A saved search with this name exists. Pick another name.' : errorText(e);
        status.className = 'pop-status is-error';
        input.focus(); input.select();
      }
    });
    put(frame.body, form);
  }

  function renderRename(frame, args, isAlive) {
    const id = (args.ids || [])[0];
    const input = h('input', { type: 'text', class: 'pop-input name-input', 'aria-label': 'New name', 'data-autofocus': '', spellcheck: 'false', disabled: true });
    const current = h('p', { class: 'pop-current' }, 'Loading…');
    const reason = h('p', { class: 'pop-hint' });
    const about = h('p', { class: 'pop-hint', hidden: true });                 // what this browser does to a renamed file
    const status = h('p', { class: 'pop-status', role: 'status' });
    const ok = h('button', { type: 'submit', class: 'btn primary', disabled: true }, 'Rename');
    const form = h('form', { class: 'pop-form' }, h('h2', { class: 'pop-title' }, 'Rename'), current, input, reason, about, status,
      h('div', { class: 'pop-actions' }, h('button', { type: 'button', class: 'btn', onclick: () => store.set({ popover: null }) }, 'Cancel'), ok));
    put(frame.body, form);
    let cur = '';
    let shown = null;                      // {plan, name}: the plan whose changed name is in the field, waiting for a second OK
    (async () => {
      try {
        const [s] = await engine.suggestNames([id]);
        if (!isAlive()) return;
        cur = s ? s.current : '';
        dom.clear(current);
        put(current, 'Now: ', h('bdi', null, cur));
        input.value = cur;                                                     // the name stays the user's own…
        const pick = () => { const dot = input.value.lastIndexOf('.'); input.focus(); input.setSelectionRange(0, dot > 0 ? dot : input.value.length); };
        dom.clear(reason);
        if (s && s.suggested && s.suggested !== cur) {                         // …a suggestion only comes when it is asked for
          const ask = h('button', { type: 'button', class: 'link pop-suggest', onclick: () => {
            input.value = s.suggested;
            dom.clear(reason);
            put(reason, dom.icon('sparkle'), s.reason || 'Suggested from what is inside the file.');
            pick();
          } }, 'Suggest a name');
          put(reason, ask);
        }
        about.textContent = (s && s.note) || '';
        about.hidden = !about.textContent;
        reposition(frame, store.get('popover') && store.get('popover').anchor);
        input.disabled = false; ok.disabled = false;
        pick();
      } catch (e) {
        if (!isAlive()) return;
        status.textContent = errorText(e);
        status.className = 'pop-status is-error';
      }
    })();
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const newName = input.value.trim();
      if (!newName || newName === cur) { store.set({ popover: null }); return; }
      ok.disabled = true; input.disabled = true;
      status.textContent = ''; status.className = 'pop-status';
      try {
        const plan = shown && shown.name === newName ? shown.plan : await engine.planOrganize({ op: 'rename', items: [{ id, newName }] });
        if (!isAlive()) return;
        const item = (plan.items || [])[0];
        if (!item || item.status === 'skip' || !plan.totals || !plan.totals.count) {
          throw Object.assign(new Error(item && item.reason ? `Can't rename: ${item.reason}.` : "Can't use that name."), { code: 'E_BAD_REQUEST' });
        }
        if (item.changedForWindows && !(shown && shown.plan === plan)) {
          // not the name that was typed: show it with the reason, and rename on the next OK
          input.value = base(item.dst);
          shown = { plan, name: input.value };
          status.textContent = `${item.note} Press Rename to use this name.`;
          ok.disabled = false; input.disabled = false;
          ok.focus();
          return;
        }
        shown = null;
        const b = await applyAndTrack(ctx, plan);
        if (store.get('popover') && store.get('popover').kind === 'rename') store.set({ popover: null });
        reportDone(ctx, plan, b);
      } catch (e) {
        if (!isAlive()) { if (!quiet(e)) pushToast(store, errorText(e)); return; }
        status.textContent = errorText(e);
        status.className = 'pop-status is-error';
        ok.disabled = false; input.disabled = false;
        input.focus();
      }
    });
  }

  offs.push(store.on('popover', syncPop));
  syncPop();

  // ---------------------------------------------------------------- keys (§3.10)
  const guard = (fn) => (ev) => {
    if (typingIn(ev && ev.target)) return false;
    const t = targets();
    if (!t.length) return false;
    fn(t);
    return true;
  };
  const offKeys = [
    keys.register('T', guard((t) => actions.tag(t, anchorFor('tag', t))), { scope: 'list', label: 'Tag', owner: 'W3-ACTIONS' }),
    keys.register('R', guard((t) => { if (caps().renameFiles) actions.rename(t, anchorFor('rename', t)); }), { scope: 'list', label: 'Rename', owner: 'W3-ACTIONS' }),
    keys.register('M', guard((t) => { if (caps().moveFiles) actions.move(t); }), { scope: 'list', label: 'Move', owner: 'W3-ACTIONS' }),
    keys.register('Mod+Backspace', guard((t) => { if (caps().organize) actions.trash(t, anchorFor('trash', t)); }), { scope: 'list', label: 'Trash', owner: 'W3-ACTIONS' }),
    keys.register('Mod+S', () => { actions.saveSearch(); return true; }, { scope: 'global', label: 'Save search', owner: 'W3-ACTIONS' }),
  ];

  return () => { offs.forEach((f) => f()); offKeys.forEach((f) => f()); if (closePop) closePop(); document.body.classList.remove('has-capsule'); popHost.remove(); dom.clear(root); };
}
