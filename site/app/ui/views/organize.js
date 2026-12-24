// View 'organize' (docs/V2-PLAN.md §3.5.13; docs/SPEC.md §3.7, §11.6, §11.8): the Organize preview sheet (plan →
// preview → apply), batch progress, the result toast with Undo, ⌘Z and the recovery dialog after an interrupted batch.
// Owner: W3-ACTIONS (was P12).
//
// sheetArgs (§3.14 organize {plan}, extended): {plan, req?}. req is the planOrganize request the plan came from, so the
// sheet can re-plan (edited names, the date-subfolder checkbox, PLAN_STALE). Two pre-plan steps use plan:null:
// {move:{ids}} (where to: suggested folders and the folder tree, views/folders/_pick.js) and {dedupe:{}} ("Keep one of
// each…"). Plans of the auto-sort rules (op 'sort') name the rule under each file.
import { put, bind, sheetFrame, showLayer, bindSheet, fx, plural, pushToast, errorText, quiet, progressBar, uid, typingIn } from './toasts.js';
import { controller } from './preview/_search.js';
import { folderPicker } from './folders/_pick.js';
import { dirOf, matchWords, placeWords } from './folders/_model.js';
import { fileOfName, kindTile } from '../kinds.js';
import { BIN, shownPath } from '../words.js';

export const KEYS = [{ combo: 'Mod+Z', scope: 'global', label: 'Undo last organize' }];

const FINAL = ['done', 'partial', 'failed', 'undone', 'abandoned'];
const MAX_ROWS = 800;
let lastBatch = null;            // {batchId, op} of the last batch applied in this session

const base = (p) => String(p || '').split('/').filter(Boolean).pop() || '';
const parent = (p) => { const s = String(p || '').split('/').filter(Boolean); s.pop(); return s.pop() || ''; };

function trashWord(caps) { return caps && caps.siftTrash && !caps.systemTrash ? 'the Sift Trash folder' : BIN; }
/** The same on a button, where there is less room. */
const trashShort = (caps) => trashWord(caps).replace(/^the (Sift Trash) folder$/, '$1');

/** Primary button label for a plan (§3.7: "naming the action and count"). */
export function primaryLabel(plan, caps) {
  const n = plan.totals ? plan.totals.count : 0;
  if (!n) return 'Nothing to change';
  switch (plan.op) {
    case 'rename': return `Rename ${plural(n, 'file')}`;
    case 'move': return `Move ${plural(n, 'file')}`;
    case 'sort': return `Sort ${plural(n, 'file')}`;
    case 'newFolder': return 'Make the folder';
    case 'trash': return `Move ${plural(n, 'file')} to ${trashShort(caps)}`;
    case 'dedupe': return `Move ${plural(n, 'duplicate')} to ${trashShort(caps)}`;
    case 'undo': return `Undo ${plural(n, 'change')}`;
    default: return `Apply ${plural(n, 'change')}`;
  }
}

function progressWord(op, caps) {
  const bin = trashShort(caps);
  return { rename: 'Renaming', move: 'Moving', sort: 'Sorting', newFolder: 'Making the folder', trash: `Moving to ${bin}`, dedupe: `Moving duplicates to ${bin}`, undo: 'Putting back' }[op] || 'Applying';
}

/** What the undo of an undo did, by what its items do: "Renamed 2 files again". */
function redoneMessage(plan, n, caps) {
  const kinds = new Set((plan.items || []).filter((i) => i.status !== 'skip').map((i) => i.kind));
  const kind = kinds.size === 1 ? [...kinds][0] : null;
  if (kind === 'rename') return `Renamed ${plural(n, 'file')} again`;
  if (kind === 'trash') return `Moved ${plural(n, 'file')} to ${trashWord(caps)} again`;
  if (kind === 'move') return `Moved ${plural(n, 'file')} again`;
  return `Changed ${plural(n, 'file')} again`;
}

/** What a change of folders only did: made one, or took it away again (undo). null when files changed too. */
function folderMessage(plan, n) {
  const done = (plan.items || []).filter((i) => i.status !== 'skip');
  if (!n || !done.length || !done.every((i) => i.kind === 'newFolder' || i.kind === 'removeFolder')) return null;
  const name = base(done[0].dst || done[0].src);
  if (done[0].kind === 'newFolder') return done.length === 1 ? `Made the folder “${name}”` : `Made ${plural(done.length, 'folder')}`;
  return done.length === 1 ? `Removed the folder “${name}”` : `Removed ${plural(done.length, 'folder')}`;
}

/** Why the undo of "New folder" does nothing, or null. */
export function keptFolder(plan) {
  const kept = (plan.items || []).find((i) => i.kind === 'removeFolder' && i.status === 'skip');
  return kept ? `Kept the folder “${base(kept.src)}”: there are files in it now.` : null;
}

/** Toast text after a batch finished. `redo`: the plan was the undo of an undo. */
export function doneMessage(plan, b, caps, { redo = false } = {}) {
  const n = b.done != null ? b.done : (plan.totals ? plan.totals.count : 0);
  const made = folderMessage(plan, n);
  if (made) return made;
  let msg;
  switch (plan.op) {
    case 'rename': {
      const one = plan.items && plan.items.filter((i) => i.status !== 'skip');
      msg = n === 1 && one && one.length === 1 && one[0].dst ? `Renamed to “${base(one[0].dst)}”` : `Renamed ${plural(n, 'file')}`;
      break;
    }
    case 'move': {
      const first = plan.items && plan.items.find((i) => i.status !== 'skip' && i.dst);
      msg = `Moved ${plural(n, 'file')}${first ? ` to ${parent(first.dst)}` : ''}`;
      break;
    }
    case 'sort': msg = `Sorted ${plural(n, 'file')}`; break;
    case 'trash': case 'dedupe': msg = `Moved ${plural(n, 'file')} to ${trashWord(caps)}`; break;
    case 'undo': msg = redo ? redoneMessage(plan, n, caps) : `Put back ${plural(n, 'file')}`; break;
    default: msg = `Done: ${plural(n, 'file')}`;
  }
  const open = Math.min(b.openElsewhere || 0, b.failed || 0);
  if (open) msg += ` · ${local(open)} not changed, open in another program`;
  if (b.failed > open) msg += ` · ${local(b.failed - open)} failed`;
  const left = leftAlone(plan, b);
  if (left) msg += ` · ${local(left)} left alone`;
  return msg;
}
/** Files not touched: skipped while the batch ran, and skipped by the plan (part of the Mac's total, not the browser's). */
function leftAlone(plan, b) {
  const t = plan.totals || {};
  const planned = t.skipped || 0;
  if (b.total == null || b.done == null) return planned;
  const inTotal = b.total >= (t.count || 0) + planned;
  return Math.max(0, b.total - b.done - (b.failed || 0)) + (inTotal ? 0 : planned);
}
const local = (n) => Number(n).toLocaleString('en-US');

/**
 * Apply a plan and wait for its batch to finish (batch events, with a listBatches poll as a fallback).
 * Resolves {batchId, state, done, total, failed}. Rejects with the engine's SiftError.
 */
export async function applyAndTrack(ctx, plan, onProgress) {
  const { engine, store } = ctx;
  const seen = new Map();
  let want = null;
  let finish;
  const finished = new Promise((r) => { finish = r; });
  const handle = (b) => {
    if (onProgress) { try { onProgress(b); } catch (e) { console.error(e); } }
    if (FINAL.includes(b.state)) finish(b);
  };
  const off = store.on('batch', (b) => {
    if (!b || !b.batchId) return;
    seen.set(b.batchId, b);
    if (want && b.batchId === want) handle(b);
  });
  let poll = null;
  try {
    const { batchId } = await engine.applyPlan(plan.planId, plan.planHash);
    want = batchId;
    lastBatch = { batchId, op: plan.op };
    if (seen.has(batchId)) handle(seen.get(batchId));
    let lastEvent = Date.now();
    const offTick = store.on('batch', () => { lastEvent = Date.now(); });
    poll = setInterval(async () => {
      if (Date.now() - lastEvent < 3000) return;
      try {
        const list = await engine.listBatches({ limit: 10 });
        const b = (list || []).find((x) => x.id === batchId);
        if (b && FINAL.includes(b.state)) finish({ batchId, state: b.state, done: b.counts.done, total: b.counts.total, failed: b.counts.failed });
      } catch { /* keep waiting for events */ }
    }, 1500);
    const b = await finished;
    offTick();
    return { ...b, batchId };
  } finally {
    off();
    if (poll) clearInterval(poll);
  }
}

/** Plan the undo of a batch and open it in the preview (one click to apply). */
export async function previewUndo(ctx, batchId) {
  try {
    const req = { op: 'undo', batchId };
    const plan = await ctx.engine.planOrganize(req);
    ctx.store.set({ popover: null, sheet: 'organize', sheetArgs: { plan, req } });
  } catch (e) {
    if (!quiet(e)) pushToast(ctx.store, errorText(e));
  }
}

/** Ids a finished batch moved to the Trash (all of its trash items when every one was applied), else []. */
export function trashedIds(plan, b) {
  if (!plan || !b || b.state !== 'done' || (b.failed || 0) > 0) return [];
  return (plan.items || []).filter((i) => i.status !== 'skip' && i.kind === 'trash' && i.id != null).map((i) => i.id);
}

/**
 * After a batch: clear the selection and say what happened, with Undo (Redo after an undo). The toast's button acts at
 * once (ui/actions.js undoBatch), without another preview.
 */
export function reportDone(ctx, plan, b, { redo = false } = {}) {
  const caps = ctx.engine.capabilities || {};
  // trashed files leave the result and the preview now, not at the next live refresh (which also drops them)
  const gone = trashedIds(plan, b);
  if (gone.length) { try { controller(ctx).removeIds(gone); } catch (e) { console.error(e); } }
  ctx.store.set({ selection: new Set() });
  const again = plan.op === 'undo' && !redo;
  const canUndo = caps.organize && b.state !== 'failed' && (b.done || 0) > 0;
  const action = canUndo ? { label: again ? 'Redo' : 'Undo', run: () => ctx.actions.undoBatch(b.batchId, { redo: again }) } : undefined;
  pushToast(ctx.store, doneMessage(plan, b, caps, { redo }), action, 10000);
}

// ------------------------------------------------------------------------------------------------ sheet parts
/** The badge and the note under a row: skipped (why), a number added, "tags move to the kept file". */
function rowMeta(h, item) {
  const badge = item.status === 'skip' ? h('span', { class: 'badge badge-skip', title: item.reason || '' }, item.reason ? `Skipped: ${item.reason}` : 'Skipped')
    : item.status === 'renamed' ? h('span', { class: 'badge', title: 'A file with that name exists, so Sift adds a number' }, `Name taken: ${suffixOf(item.dst)}`) : null;
  return badge || item.note ? h('div', { class: 'plan-meta' }, badge, item.note ? h('span', { class: 'plan-note' }, item.note) : null) : null;
}
/** A row of a move, Trash, dedupe or undo plan: what, and where it goes. */
function itemRow(h, icon, item, plan, caps, hit, ruleName) {
  if (item.kind === 'newFolder' || item.kind === 'removeFolder') {
    return h('li', { class: ['plan-row', item.status === 'skip' && 'is-skip'], 'data-seq': String(item.seq) }, h('span', { class: 'plan-folder', 'aria-hidden': 'true' }, icon(item.kind === 'newFolder' ? 'folder-plus' : 'folder')),
      h('div', { class: 'plan-text' }, h('bdi', { class: 'plan-src' }, shownPath(item.displayDst || item.displaySrc || item.src)),
        h('span', { class: 'plan-dst' }, item.kind === 'newFolder' ? 'New folder' : 'Empty folder, goes away again'), rowMeta(h, item)));
  }
  const trashy = item.kind === 'trash' || plan.op === 'trash' || plan.op === 'dedupe';
  const to = trashy ? trashWord(caps) : item.displayDst && shownPath(item.displayDst);
  return h('li', { class: ['plan-row', item.status === 'skip' && 'is-skip', item.status === 'renamed' && 'is-renamed'], 'data-seq': String(item.seq) },
    kindTile(hit || fileOfName(item.src), 28),
    h('div', { class: 'plan-text' },
      h('bdi', { class: 'plan-src', title: shownPath(item.src) }, shownPath(item.displaySrc || item.src)),
      to && item.status !== 'skip' ? h('span', { class: ['plan-dst', trashy && 'is-trash'] }, icon(trashy ? 'trash' : 'arrow-right'), h('span', { class: 'sr-only' }, 'to '), h('bdi', null, to)) : null,
      item.rule && item.status !== 'skip' && ruleName ? h('span', { class: 'plan-note plan-rule' }, ruleName(item.rule)) : null,
      rowMeta(h, item)));
}
function suffixOf(dst) { const m = / \((\d+)\)(\.[^./]*)?$/.exec(base(dst)); return m ? `(${m[1]}) added` : 'number added'; }

function warningsBlock(h, icon, plan) {
  const w = (plan.warnings || []).filter((x) => x && x.message);
  if (!w.length) return null;
  return h('ul', { class: 'plan-warnings', 'aria-label': 'Warnings' }, w.map((x) =>
    h('li', { class: ['plan-warning', `w-${x.code}`] }, icon('warning'),
      h('span', null, x.message, x.count > 1 ? h('span', { class: 'plan-note' }, ` (${local(x.count)})`) : null))));
}

function totalsLine(h, plan, F) {
  const t = plan.totals || { count: 0, bytes: 0, skipped: 0 };
  const parts = [plural(t.count, 'file')];
  if (t.bytes) parts.push(F.bytes(t.bytes));
  if (t.skipped) parts.push(`${local(t.skipped)} skipped`);
  return h('p', { class: 'plan-totals' }, parts.join(' · '));
}

export function mount(ctx) {
  bind(ctx);
  const { dom, keys, store, engine } = ctx;
  const h = dom.h;
  const root = dom.slot('organize');
  if (!root) return () => {};
  dom.clear(root);
  const sheetHost = h('div', { class: 'p12-host' });
  const dialogHost = h('div', { class: 'p12-host' });
  put(root, sheetHost, dialogHost);
  const F = fx(ctx.fmt);
  const caps = () => engine.capabilities || {};

  // ---------------------------------------------------------------- the sheet
  const offSheet = bindSheet(ctx, 'organize', sheetHost, (args) => {
    let plan = args.plan || null;
    let req = args.req || null;
    let busy = false;
    let roster = null;                     // rename plans: every file of the first plan, ticked or not (renderRename)
    let template = req && req.op === 'move' ? (req.template || null) : null;
    const frame = sheetFrame(ctx, { name: 'organize', title: 'Preview', size: 'lg', className: 'organize-sheet' });
    const status = h('p', { class: 'sheet-status', role: 'status', 'aria-live': 'polite' });
    let alive = true;

    const setStatus = (text, kind) => { status.textContent = text || ''; status.className = ['sheet-status', kind && `is-${kind}`].filter(Boolean).join(' '); };

    let asked = 0;                         // only the newest request may change the preview
    /** Plan again and show it. Resolves true when that plan is the one on screen now. */
    const replan = async (nextReq, why) => {
      const mine = ++asked;
      busy = true; render();
      setStatus(why || 'Updating the preview…');
      let ok = false;
      try {
        const p = await engine.planOrganize(nextReq);
        if (!alive || mine !== asked) return false;
        plan = p; req = nextReq; ok = true;
        setStatus('');
      } catch (e) {
        if (!alive || mine !== asked) return false;
        setStatus(errorText(e), 'error');
      }
      busy = false; render();
      return ok;
    };

    const footer = (primaryText, onPrimary, { disabled = false, danger = false, note } = {}) => {
      dom.clear(frame.foot);
      put(frame.foot,
        h('p', { class: 'sheet-footnote' }, note || ''),
        h('div', { class: 'sheet-actions' },
          h('button', { type: 'button', class: 'btn', onclick: () => store.set({ sheet: null }) }, 'Cancel'),
          h('button', { type: 'button', class: ['btn', danger ? 'danger' : 'primary'], disabled: disabled || busy, 'data-primary': '', onclick: onPrimary }, primaryText)));
    };

    // -- step: where to move the files (suggestions, folder tree, new folder; the Mac's own dialog for anywhere else)
    let picker = null;
    const renderMove = async () => {
      const ids = args.move.ids;
      frame.setTitle(`Move ${plural(ids.length, 'file')}`);
      dom.clear(frame.body);
      const known = new Map((((store.get('result') || {}).hits) || []).map((x) => [x.id, x]));
      const native = Boolean(caps().nativeFolderDialog);
      let places = ids.map((id) => known.get(id)).filter(Boolean);
      if (!places.length) {
        try { places = [await engine.getFile(ids[0])]; } catch (e) { put(frame.body, status); setStatus(errorText(e), 'error'); return; }
      }
      if (!alive || !args.move) return;
      places = [...new Map(places.map((x) => [`${x.rootId}:${dirOf(x.relPath)}`, { rootId: x.rootId, rel: dirOf(x.relPath) }])).values()];
      const rootIds = [...new Set(places.map((x) => x.rootId))];
      if (!native && rootIds.length > 1) {
        put(frame.body, h('p', { class: 'empty-note' }, 'In the browser, files can only move inside one folder you added. Select files from one folder.'));
        footer('Choose a folder', null, { disabled: true });
        return;
      }
      const pathEl = h('p', { class: 'move-dest' });
      const dated = h('input', { type: 'checkbox', id: uid('dated') });
      const plan_ = (dest) => {
        const nextReq = { op: 'move', ids, dest, template: dated.checked ? '{yyyy}/{mm}' : null };
        template = nextReq.template;
        args.move = null;
        replan(nextReq, 'Planning the move…').then((ok) => { if (ok) focusPrimary(); });
      };
      const show = (p) => {
        pathEl.textContent = p ? `To: ${placeWords(p, store.get('roots')) || 'folder'}` : 'Choose where the files go.';
        const b = frame.foot.querySelector('[data-primary]');
        if (b) b.disabled = !p;
      };
      if (picker) picker.destroy();
      picker = folderPicker(ctx, { ids, places, rootIds: native ? null : rootIds, onChange: show });
      const other = native ? h('button', { type: 'button', class: 'btn sm move-other' }, 'Other folder…') : null;
      if (other) other.addEventListener('click', async () => {
        try { const d = await engine.pickDestination(); if (d && d.path && alive && args.move) plan_({ path: d.path }); } catch (e) { if (alive && !quiet(e)) setStatus(errorText(e), 'error'); }
      });
      const foot = picker.el.querySelector('.fp-foot');
      if (other) { if (foot) foot.append(other); else picker.el.append(other); }
      put(frame.body, picker.el, h('div', { class: 'move-options' }, pathEl,
        h('label', { class: 'check-row', for: dated.id }, dated, h('span', null, 'Put into subfolders by date ', h('code', null, '{yyyy}/{mm}')))), status);
      footer('Preview move', () => { const p = picker.value(); if (p) plan_({ rootId: p.rootId, rel: p.rel }); }, { disabled: true });
      show(null);
    };

    // -- step: dedupe strategy ("Keep one of each…")
    const renderDedupe = () => {
      frame.setTitle('Keep one of each…');
      dom.clear(frame.body);
      const name = uid('strategy');
      const opt = (value, label, hint, checked) => {
        const id = uid('st');
        return h('label', { class: 'choice', for: id }, h('input', { type: 'radio', name, id, value, checked }), h('span', { class: 'choice-text' }, h('span', { class: 'choice-label' }, label), h('span', { class: 'choice-hint' }, hint)));
      };
      const group = h('div', { class: 'choices', role: 'radiogroup', 'aria-label': 'Which copy to keep' },
        opt('oldest', 'Keep the oldest', 'The first copy usually has the original name and date.', true),
        opt('newest', 'Keep the newest', 'Useful when later copies were edited.', false),
        opt('notDownloads', 'Keep the one not in Downloads', 'Copies in Downloads go first.', false));
      put(frame.body, h('p', { class: 'sheet-lede' }, `Sift keeps one file of each group of identical files and moves the others to ${trashWord(caps())}. Tags and stars move onto the file that stays.`), group, status);
      // The choice is planned right away, so the button can say how much it frees; Preview then shows that very plan.
      const plans = new Map();                 // strategy -> plan
      const chosen = () => (group.querySelector('input:checked') || {}).value || 'oldest';
      const primary = (text, disabled) => {
        const b = frame.foot.querySelector('[data-primary]');
        if (b) { b.textContent = text; b.disabled = disabled; }
      };
      const show = () => {
        const p = plans.get(chosen());
        if (!p) { primary('Finding copies…', true); return; }
        const n = p.totals ? p.totals.count : 0;
        primary(n ? `Preview · frees ${F.bytes(p.totals.bytes)}` : 'Nothing to remove', !n);
        setStatus(n ? `${plural(n, 'copy', 'copies')} can go to ${trashWord(caps())}.` : 'There are no identical files to clean up.');
      };
      const measure = async () => {
        const strategy = chosen();
        show();
        if (plans.has(strategy)) return;
        setStatus('');
        try {
          const p = await engine.planOrganize({ op: 'dedupe', strategy });
          plans.set(strategy, p);
        } catch (e) {
          if (alive && args.dedupe && strategy === chosen()) { setStatus(errorText(e), 'error'); primary('Preview', false); }
          return;
        }
        if (alive && args.dedupe && strategy === chosen()) show();
      };
      footer('Finding copies…', () => {
        const strategy = chosen();
        const nextReq = { op: 'dedupe', strategy };
        const p = plans.get(strategy);
        args.dedupe = null;
        setStatus('');
        if (!p) { replan(nextReq, 'Finding the copies to remove…'); return; }
        plan = p; req = nextReq;
        render();
        focusPrimary();
      }, { disabled: true });
      group.addEventListener('change', measure);
      show();
      queueMicrotask(() => { if (alive) measure(); });        // the sheet renders once per store key: plan for the last one
    };

    // -- step: the plan preview
    const hits = new Map(((store.get('result') && store.get('result').hits) || []).map((x) => [x.id, x]));
    const isRename = () => Boolean(plan && plan.op === 'rename' && req && req.op === 'rename' && Array.isArray(req.items));

    // Renames are edited in place: the rows are built once from the first plan and updated after each re-plan, so an
    // unticked file stays in the list, and the field being typed in keeps its focus and text.
    // e.on and e.name are what the row shows; e.at is what the current plan does with it.
    const planned = (item) => ({ item, name: item.dst ? base(item.dst) : base(item.src) });
    const edited = (e) => e.on !== e.at.on || (e.on && e.name !== e.at.name);
    const renameRow = (e, i) => {
      const old = base(e.item.src);
      e.cb = h('input', { type: 'checkbox', class: 'row-check', 'aria-label': `Rename ${old}` });
      e.input = h('input', { type: 'text', class: 'name-input', 'aria-label': `New name for ${old}`, spellcheck: 'false', autocomplete: 'off' });
      e.meta = h('div', { class: 'plan-metaslot' });
      e.cb.addEventListener('change', () => { e.on = e.cb.checked; e.touched = true; paint(e); dirty(); });
      e.input.addEventListener('input', () => {
        e.name = e.input.value;
        if (!e.on) { e.on = true; e.touched = true; e.cb.checked = true; e.el.classList.remove('is-off'); dirty(); }     // typing a name ticks its file
      });
      // not `change`: it does not fire when the text is back to what it was before the edit, though Enter planned another
      e.input.addEventListener('blur', () => { e.name = e.input.value; if (edited(e)) dirty(); });
      e.input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); e.name = e.input.value; dirty(true); } });
      e.el = h('li', { class: 'plan-row is-edit', 'data-seq': String(e.item.seq) },
        e.cb, kindTile(hits.get(e.item.id) || fileOfName(e.item.src), 28),
        h('div', { class: 'plan-names' },
          h('bdi', { class: 'plan-old', title: shownPath(e.item.src) }, old),
          h('span', { class: 'plan-new' }, dom.icon('arrow-right'), e.input), e.meta));
      e.el.style.setProperty('--i', String(Math.min(i, 12)));
      paint(e);
      return e.el;
    };
    function paint(e) {
      e.cb.checked = e.on;
      if (document.activeElement !== e.input && e.input.value !== e.name) e.input.value = e.name;
      const skip = e.on || !e.touched ? e.item.status === 'skip' : false;
      e.el.classList.toggle('is-off', !e.on);
      e.el.classList.toggle('is-skip', skip);
      dom.clear(e.meta);
      if (e.on || skip) put(e.meta, rowMeta(h, e.item));
    }
    const renderRename = () => {
      if (roster) {
        const now = new Map(plan.items.map((i) => [i.id, i]));
        const sent = new Map(req.items.map((i) => [i.id, i.newName]));
        for (const e of roster.rows) {
          const item = now.get(e.item.id);
          if (!sent.has(e.item.id)) e.at = { on: false, name: '' };
          else {
            // The plan may have added a number to the name; one that is refused stays as typed, with the reason. A name
            // typed since the plan was asked for stays too, and counts as edited.
            const same = e.name.trim() === sent.get(e.item.id);
            const name = item && item.dst ? base(item.dst) : same ? e.name : sent.get(e.item.id);
            if (item) e.item = item;
            if (same) e.name = name;
            e.at = { on: true, name };
          }
          if (e.el) paint(e);
        }
      } else {
        const rows = plan.items.filter((i) => i.id != null).map((i) => ({ ...planned(i), on: false, touched: false }));
        for (const e of rows) e.at = { on: false, name: '' };
        noneTicked();                                                          // the names are suggestions: each is the user's to tick
        const list = h('ol', { class: 'plan-list is-editable is-intro', 'aria-label': 'Changes' }, rows.slice(0, MAX_ROWS).map(renameRow));
        roster = { rows, top: h('div', { class: 'plan-top' }), list };
        dom.clear(frame.body);
        put(frame.body, roster.top, list, rows.length > MAX_ROWS ? h('p', { class: 'plan-more' }, `+ ${local(rows.length - MAX_ROWS)} more`) : null, status);
      }
      dom.clear(roster.top);
      const shown = roster.rows.filter((e) => e.el);
      const all = shown.every((e) => e.on);
      const tick = h('button', { type: 'button', class: 'link plan-tick', onclick: () => { for (const e of shown) { e.on = !all; e.touched = true; paint(e); } dirty(true); } }, all ? 'Untick all' : 'Tick all');
      put(roster.top, plan.totals.count || plan.totals.skipped ? totalsLine(h, plan, F) : h('p', { class: 'plan-pick' }, 'These are only suggestions. Tick the ones you like, or type your own.'),
        shown.length > 1 ? tick : null, warningsBlock(h, dom.icon, plan));
    };
    const noneTicked = () => {
      req = { op: 'rename', items: [] };
      plan = { ...plan, items: [], totals: { ...plan.totals, count: 0, bytes: 0, skipped: 0 }, warnings: [] };
    };
    let dirtyTimer = null;
    /** Ask for a new plan with the ticked files and the names as they are now. */
    const replanNames = async () => {
      clearTimeout(dirtyTimer); dirtyTimer = null;
      if (!alive || !roster || !isRename()) return false;
      const items = roster.rows.filter((e) => e.on).map((e) => ({ id: e.item.id, newName: e.name.trim() }));
      if (!items.length) {
        asked += 1; busy = false; noneTicked();
        setStatus(''); render();
        return true;
      }
      return replan({ op: 'rename', items }, 'Updating the preview…');
    };
    const dirty = (now) => {
      clearTimeout(dirtyTimer);
      if (now) replanNames(); else dirtyTimer = setTimeout(replanNames, 250);
    };

    /** An item of a sort carries the id of its rule. */
    const ruleName = (id) => {
      const r = ((req && req.rules) || (store.get('settings') || {})['organize.rules'] || []).find((x) => x.id === id);
      return r ? r.name || matchWords(r.match) : null;
    };
    const renderPlan = () => {
      const c = caps();
      if (isRename()) renderRename();
      else {
        dom.clear(frame.body);
        const items = plan.items || [];
        const list = items.length ? h('ol', { class: 'plan-list', 'aria-label': 'Changes' },
          items.slice(0, MAX_ROWS).map((it) => itemRow(h, dom.icon, it, plan, c, hits.get(it.id) || null, ruleName))) : null;
        const more = items.length > MAX_ROWS ? h('p', { class: 'plan-more' }, `+ ${local(items.length - MAX_ROWS)} more`) : null;
        let dated = null;
        if (plan.op === 'move' && req && req.op === 'move') {
          const cb = h('input', { type: 'checkbox', id: uid('dated') });
          cb.checked = Boolean(template);
          cb.addEventListener('change', () => { template = cb.checked ? '{yyyy}/{mm}' : null; replan({ ...req, template }); });
          const destText = req.dest && (req.dest.path ? shownPath(req.dest.path) : placeWords(req.dest, store.get('roots')));
          dated = h('div', { class: 'move-options' },
            destText ? h('p', { class: 'move-dest' }, 'To: ', h('bdi', null, destText)) : null,
            h('label', { class: 'check-row', for: cb.id }, cb, h('span', null, 'Put into subfolders by date ', h('code', null, '{yyyy}/{mm}'))));
        }
        put(frame.body, totalsLine(h, plan, F), warningsBlock(h, dom.icon, plan), dated, list, more, status);
      }
      frame.setTitle(isRename() ? (plan.totals.count ? primaryLabel(plan, c) : 'Rename files') : plan.title || primaryLabel(plan, c));
      const danger = plan.op === 'trash' || plan.op === 'dedupe';
      const note = plan.op === 'undo' ? 'Files changed since Sift moved them are left alone.'
        : danger ? `The space is free once ${trashWord(c)} is emptied. You can undo this from History.` : 'You can undo this from History.';
      const freed = plan.op === 'dedupe' && plan.totals && plan.totals.count && plan.totals.bytes ? ` · frees ${F.bytes(plan.totals.bytes)}` : '';
      footer((isRename() && !plan.totals.count ? 'Rename' : primaryLabel(plan, c)) + freed, apply, { disabled: !(plan.totals && plan.totals.count > 0), danger, note });
    };
    const focusPrimary = () => queueMicrotask(() => { const pb = frame.foot.querySelector('[data-primary]'); if (alive && pb && !pb.disabled) pb.focus(); });

    const apply = async () => {
      if (!plan || busy) return;
      if (isRename() && roster && (dirtyTimer || roster.rows.some(edited))) {
        // a name was edited or a file unticked since the last plan: plan that first, and apply it only when it still
        // renames the files the button spoke of
        const files = () => plan.items.filter((i) => i.status !== 'skip').map((i) => i.id).sort((a, b) => a - b).join();
        const before = files();
        if (!await replanNames() || !alive) return;            // a failure says why in the sheet
        if (files() !== before || roster.rows.some(edited)) {
          setStatus('The preview changed. Check it and press the button again.', 'warn');
          focusPrimary();
          return;
        }
      }
      busy = true;
      roster = null;
      const p = plan;
      const bar = progressBar(h, 'Organize progress');
      bar.set(0);
      const label = h('p', { class: 'apply-label' }, `${progressWord(p.op, caps())}…`);
      dom.clear(frame.body);
      put(frame.body, h('div', { class: 'apply-progress' }, label, bar), status);
      footer(primaryLabel(p, caps()), null, { disabled: true, note: 'Sift is changing the files now. You can keep working.' });
      try {
        const b = await applyAndTrack(ctx, p, (ev) => {
          if (!ev.total) { bar.set(null); return; }
          bar.set(ev.done / ev.total);
          label.textContent = `${progressWord(p.op, caps())} · ${local(ev.done)} of ${local(ev.total)}`;
        });
        if (store.get('sheet') === 'organize') store.set({ sheet: null });
        reportDone(ctx, p, b);
      } catch (e) {
        busy = false;
        if (!alive) { if (!quiet(e)) pushToast(store, errorText(e)); return; }
        if (e && e.code === 'E_PLAN_STALE' && req) { await replan(req, 'The files changed since this preview. Making a new one…'); setStatus(errorText(e), 'warn'); return; }
        render();
        setStatus(errorText(e), 'error');
      }
    };

    const render = () => {
      if (!alive) return;
      if (args.move && !plan) { renderMove(); return; }
      if (args.dedupe && !plan) { renderDedupe(); return; }
      if (!plan) { frame.setTitle('Preview'); dom.clear(frame.body); put(frame.body, status); footer('Apply', null, { disabled: true }); return; }
      renderPlan();
      const prim = frame.foot.querySelector('[data-primary]');
      if (prim && busy) prim.disabled = true;
    };
    render();
    if (!plan) {
      // nothing else to do; the steps call replan()
    } else {
      if (!frame.body.querySelector('.name-input')) focusPrimary();
    }
    return { frame, cleanup: () => { alive = false; clearTimeout(dirtyTimer); if (picker) picker.destroy(); } };
  });

  // ---------------------------------------------------------------- recovery dialog (§3.7, §11.8)
  const handled = new Set();
  let dialog = null;
  const showRecovery = () => {
    const n = (store.get('notices') || []).find((x) => x && x.code === 'organize_interrupted' && !handled.has(x.id));
    if (!n) { if (dialog) { dialog(); dialog = null; } return; }
    if (dialog) return;
    const d = n.data || {};
    const done = Number(d.done || 0), total = Number(d.total || 0);
    const acts = (n.actions && n.actions.length ? n.actions : [
      { label: `Undo the ${local(done)}`, method: 'recoverBatch', args: [d.batchId, 'undo'] },
      { label: `Finish the remaining ${local(Math.max(0, total - done))}`, method: 'recoverBatch', args: [d.batchId, 'finish'] },
      { label: 'Leave as is', method: 'recoverBatch', args: [d.batchId, 'leave'] }]);
    const close = () => { handled.add(n.id); if (dialog) { dialog(); dialog = null; } showRecovery(); };
    const frame = sheetFrame(ctx, { name: 'recovery', title: 'Organizing was interrupted', size: 'sm', dismissable: false, className: 'recovery-dialog' });
    const status = h('p', { class: 'sheet-status', role: 'status' });
    put(frame.body,
      h('p', { class: 'sheet-lede' }, total ? `Sift stopped after ${local(done)} of ${local(total)} files. Nothing was lost.` : (n.message || 'Nothing was lost.')),
      h('p', { class: 'sheet-footnote' }, 'Choose what to do with the rest. Undo and Finish show a preview first.'), status);
    const run = async (a, btn) => {
      for (const b of frame.foot.querySelectorAll('button')) b.disabled = true;
      btn.classList.add('is-busy');
      try {
        const action = a.args && a.args[1];
        const plan = await engine.recoverBatch(...(a.args || []));
        if (action === 'leave' || !plan) {
          try { await engine.dismissNotice(n.id); } catch { /* the engine may already have dropped it */ }
          close();
          if (action === 'leave') pushToast(store, 'Left as is. You can still undo the finished part from History.');
          return;
        }
        close();
        store.set({ popover: null, sheet: 'organize', sheetArgs: { plan, req: action === 'undo' ? { op: 'undo', batchId: a.args[0] } : null } });
      } catch (e) {
        status.textContent = errorText(e);
        status.className = 'sheet-status is-error';
        for (const b of frame.foot.querySelectorAll('button')) b.disabled = false;
        btn.classList.remove('is-busy');
      }
    };
    put(frame.foot, h('div', { class: 'sheet-actions is-stacked' }, acts.map((a, i) => {
      const btn = h('button', { type: 'button', class: ['btn', i === 0 ? 'primary' : ''], 'data-autofocus': i === 0 ? '' : null }, a.label);
      btn.addEventListener('click', () => run(a, btn));
      return btn;
    })));
    dialog = showLayer(dialogHost, frame);
  };
  const offNotices = store.on('notices', showRecovery);
  showRecovery();

  // ⌘Z inside a text field stays the field's own undo (returning false leaves the event alone).
  const offKey = keys.register('Mod+Z', (ev) => {
    if (typingIn(ev && ev.target) || store.get('sheet') || store.get('popover')) return false;
    ctx.actions.undoLast();
    return true;
  }, { scope: 'global', label: 'Undo last organize', owner: 'W3-ACTIONS' });
  return () => { offSheet(); offNotices(); offKey(); if (dialog) dialog(); dom.clear(root); };
}

/** The last batch applied in this session (tests and History use it). */
export function lastAppliedBatch() { return lastBatch; }
