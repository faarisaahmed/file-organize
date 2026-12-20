// View 'selection' (docs/SPEC.md §3.7, §3.10): the selection bar (N selected · Tag · Star · Rename… · Move… ·
// Trash · Reveal · ×), the Trash confirmation, Save search and single-file Rename popovers, and the keys
// T / R / M / ⌘⌫ / ⌘S. Owner: P12. Buttons whose capability is false are hidden (data-cap, §3.13).
import { applyCapabilities } from '../../engine/contract.js';
import { put, bind, popoverFrame, showLayer, placePopover, plural, pushToast, errorText, quiet, typingIn } from './toasts.js';
import { applyAndTrack, reportDone } from './organize.js';
import { tokenize, SCOPE_FIELDS } from './preview/_query.js';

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
  const bar = h('div', { class: 'selbar', role: 'toolbar', 'aria-label': 'Selected files', hidden: true });
  const popHost = h('div', { class: 'p12-host' });
  put(root, bar);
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
  const btnRect = (name) => { const b = bar.querySelector(`[data-act="${name}"]`); return b && !bar.hidden ? b : document.activeElement; };

  // ---------------------------------------------------------------- bar
  const renderBar = () => {
    const sel = selected();
    dom.clear(bar);
    // B11 (V2-PLAN §4.1): a single click selects a row without raising the bar; the bar (capsule) is for 2+ files.
    // One file is acted on from the preview, the context menu and the keys T / R / M / ⌘⌫.
    if (sel.length < 2) { bar.hidden = true; return; }
    bar.hidden = false;
    const hits = hitsById();
    const known = sel.map((id) => hits.get(id)).filter(Boolean);
    const allStarred = known.length === sel.length && known.every((x) => x.favorite);
    const c = caps();
    const btn = (act, label, iconName, onclick, opts = {}) => h('button', {
      type: 'button', class: ['selbar-btn', opts.danger && 'is-danger'], 'data-act': act, 'data-cap': opts.cap || null,
      title: opts.title || label, 'aria-pressed': opts.pressed == null ? null : String(Boolean(opts.pressed)), onclick,
    }, iconName ? dom.icon(iconName) : null, h('span', null, label));
    put(bar, 
      h('span', { class: 'selbar-count', 'aria-live': 'polite' }, `${plural(sel.length, 'file')} selected`),
      h('span', { class: 'selbar-sep', 'aria-hidden': 'true' }),
      btn('tag', 'Tag', 'tag', (ev) => actions.tag(selected(), ev.currentTarget), { title: 'Tag (T)' }),
      btn('star', allStarred ? 'Unstar' : 'Star', 'star', async () => {
        try { await engine.setFavorite(selected(), !allStarred); } catch (e) { if (!quiet(e)) pushToast(store, errorText(e)); }
      }, { pressed: allStarred, title: allStarred ? 'Remove the star' : 'Star (S)' }),
      btn('rename', 'Rename…', null, (ev) => actions.rename(selected(), ev.currentTarget), { cap: 'renameFiles', title: 'Rename (R)' }),
      btn('move', 'Move…', null, () => actions.move(selected()), { cap: 'moveFiles', title: 'Move (M)' }),
      btn('trash', 'Trash', 'trash', (ev) => actions.trash(selected(), ev.currentTarget), { cap: 'organize', danger: true, title: c.siftTrash && !c.systemTrash ? 'Move to the Sift Trash folder (⌘⌫)' : 'Move to Trash (⌘⌫)' }),
      btn('reveal', 'Reveal', 'reveal', async () => {
        for (const id of selected().slice(0, 5)) { try { await engine.reveal(id); } catch (e) { if (!quiet(e)) { pushToast(store, errorText(e)); break; } } }
      }, { cap: 'revealInFileManager', title: 'Show in Finder' }),
      h('span', { class: 'selbar-fill' }),
      h('button', { type: 'button', class: 'icon-btn selbar-clear', 'aria-label': 'Clear selection', title: 'Clear selection (Esc)', onclick: () => store.set({ selection: new Set() }) }, '×'));
    applyCapabilities(bar, c);
  };
  const offs = [store.on('selection', renderBar), store.on('result', renderBar)];
  renderBar();

  // ---------------------------------------------------------------- popovers
  let closePop = null;
  const syncPop = () => {
    if (closePop) { const c = closePop; closePop = null; c(); }
    const p = store.get('popover');
    if (!p || !POPOVERS.includes(p.kind)) return;
    const frame = popoverFrame(ctx, { kind: p.kind, label: { trash: 'Move to Trash', save: 'Save search', rename: 'Rename' }[p.kind], className: `pop-${p.kind}` });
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
    const where = c.siftTrash && !c.systemTrash ? 'the Sift Trash folder' : 'Trash';
    const head = h('h2', { class: 'pop-title' }, `Move ${plural(list.length, 'file')} to ${where}?`);
    const body = h('div', { class: 'pop-content' }, h('p', { class: 'muted' }, 'Checking the files…'));
    const status = h('p', { class: 'pop-status', role: 'status' });
    const cancel = h('button', { type: 'button', class: 'btn', onclick: () => store.set({ popover: null }) }, 'Cancel');
    const go = h('button', { type: 'button', class: 'btn danger', disabled: true, 'data-autofocus': '' }, 'Move to Trash');
    put(frame.body, head, body, status, h('div', { class: 'pop-actions' }, cancel, go));
    let plan = null;
    (async () => {
      try {
        plan = await engine.planOrganize({ op: 'trash', ids: list });
        if (!isAlive()) return;
        const ok = plan.items.filter((i) => i.status !== 'skip');
        const skip = plan.items.filter((i) => i.status === 'skip');
        dom.clear(body);
        head.textContent = ok.length ? `Move ${plural(ok.length, 'file')} to ${where}?` : 'Nothing can be moved to the Trash';
        const names = h('ul', { class: 'trash-names' }, ok.slice(0, 10).map((i) => h('li', null, h('bdi', null, base(i.displaySrc || i.src)))));
        put(body, ok.length ? names : null,
          ok.length > 10 ? h('p', { class: 'muted' }, `+ ${(ok.length - 10).toLocaleString('en-US')} more`) : null,
          skip.length ? h('div', { class: 'trash-skipped' }, h('p', { class: 'skip-head' }, `${plural(skip.length, 'file')} will be left alone:`),
            h('ul', null, skip.slice(0, 10).map((i) => h('li', null, h('bdi', null, base(i.displaySrc || i.src)), h('span', { class: 'muted' }, ` — ${i.reason || 'skipped'}`))))) : null,
          (plan.warnings || []).filter((w) => w.code !== 'missing' || !skip.length).map((w) => h('p', { class: 'pop-warning' }, w.message)),
          h('p', { class: 'muted pop-foot' }, 'You can undo this right after, or later from History.'));
        go.textContent = `Move ${ok.length.toLocaleString('en-US')} to ${c.siftTrash && !c.systemTrash ? 'Sift Trash' : 'Trash'}`;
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
      h('p', { class: 'muted pop-query' }, h('code', null, query)),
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
        pushToast(store, `Saved “${name}”. It's on Home under Saved.`);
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
    const current = h('p', { class: 'muted pop-current' }, 'Loading…');
    const reason = h('p', { class: 'pop-hint' });
    const status = h('p', { class: 'pop-status', role: 'status' });
    const ok = h('button', { type: 'submit', class: 'btn primary', disabled: true }, 'Rename');
    const form = h('form', { class: 'pop-form' }, h('h2', { class: 'pop-title' }, 'Rename'), current, input, reason, status,
      h('div', { class: 'pop-actions' }, h('button', { type: 'button', class: 'btn', onclick: () => store.set({ popover: null }) }, 'Cancel'), ok));
    put(frame.body, form);
    let cur = '';
    (async () => {
      try {
        const [s] = await engine.suggestNames([id]);
        if (!isAlive()) return;
        cur = s ? s.current : '';
        current.textContent = `Now: ${cur}`;
        input.value = (s && s.suggested) || cur;
        reason.textContent = s && s.suggested ? s.reason || 'Suggested from what is inside the file.' : 'Sift has no better name to suggest.';
        input.disabled = false; ok.disabled = false;
        input.focus();
        const dot = input.value.lastIndexOf('.');
        input.setSelectionRange(0, dot > 0 ? dot : input.value.length);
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
        const plan = await engine.planOrganize({ op: 'rename', items: [{ id, newName }] });
        if (!isAlive()) return;
        const item = (plan.items || [])[0];
        if (!item || item.status === 'skip' || !plan.totals || !plan.totals.count) {
          throw Object.assign(new Error(item && item.reason ? `Can't rename: ${item.reason}.` : "Can't use that name."), { code: 'E_BAD_REQUEST' });
        }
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
    keys.register('T', guard((t) => actions.tag(t, btnRect('tag'))), { scope: 'list', label: 'Tag', owner: 'P12' }),
    keys.register('R', guard((t) => { if (caps().renameFiles) actions.rename(t, btnRect('rename')); }), { scope: 'list', label: 'Rename', owner: 'P12' }),
    keys.register('M', guard((t) => { if (caps().moveFiles) actions.move(t); }), { scope: 'list', label: 'Move', owner: 'P12' }),
    keys.register('Mod+Backspace', guard((t) => { if (caps().organize) actions.trash(t, btnRect('trash')); }), { scope: 'list', label: 'Trash', owner: 'P12' }),
    keys.register('Mod+S', () => { actions.saveSearch(); return true; }, { scope: 'global', label: 'Save search', owner: 'P12' }),
  ];

  return () => { offs.forEach((f) => f()); offKeys.forEach((f) => f()); if (closePop) closePop(); popHost.remove(); dom.clear(root); };
}
