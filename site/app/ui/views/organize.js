// View 'organize' (docs/SPEC.md §3.7, §11.6, §11.8): the Organize preview sheet (plan → preview → apply), batch
// progress, the Undo toast, ⌘Z and the recovery dialog after an interrupted batch. Owner: P12.
//
// sheetArgs (§3.14 organize {plan}, extended): {plan, req?} — req is the planOrganize request the plan came from,
// so the sheet can re-plan (edited names, the date-subfolder checkbox, PLAN_STALE). Two pre-plan steps use
// plan:null: {move:{ids}} (browser folder tree, listFolders) and {dedupe:{}} ("Keep one of each…").
import { put, bind, sheetFrame, showLayer, bindSheet, fx, plural, pushToast, errorText, quiet, progressBar, uid, typingIn } from './toasts.js';
import { controller } from './preview/_search.js';

export const KEYS = [{ combo: 'Mod+Z', scope: 'global', label: 'Undo last organize' }];

const FINAL = ['done', 'partial', 'failed', 'undone', 'abandoned'];
const MAX_ROWS = 800;
let lastBatch = null;            // {batchId, op} of the last batch applied in this session

const base = (p) => String(p || '').split('/').filter(Boolean).pop() || '';
const parent = (p) => { const s = String(p || '').split('/').filter(Boolean); s.pop(); return s.pop() || ''; };

function trashWord(caps) { return caps && caps.siftTrash && !caps.systemTrash ? 'the Sift Trash folder' : 'Trash'; }

/** Primary button label for a plan (§3.7: "naming the action and count"). */
export function primaryLabel(plan, caps) {
  const n = plan.totals ? plan.totals.count : 0;
  if (!n) return 'Nothing to change';
  switch (plan.op) {
    case 'rename': return `Rename ${plural(n, 'file')}`;
    case 'move': return `Move ${plural(n, 'file')}`;
    case 'trash': return `Move ${plural(n, 'file')} to ${trashWord(caps)}`;
    case 'dedupe': return `Move ${plural(n, 'duplicate')} to ${trashWord(caps)}`;
    case 'undo': return `Undo ${plural(n, 'change')}`;
    default: return `Apply ${plural(n, 'change')}`;
  }
}

function progressWord(op) {
  return { rename: 'Renaming', move: 'Moving', trash: 'Moving to Trash', dedupe: 'Moving duplicates to Trash', undo: 'Putting back' }[op] || 'Applying';
}

/** Toast text after a batch finished. */
export function doneMessage(plan, b, caps) {
  const n = b.done != null ? b.done : (plan.totals ? plan.totals.count : 0);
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
    case 'trash': case 'dedupe': msg = `Moved ${plural(n, 'file')} to ${trashWord(caps)}`; break;
    case 'undo': msg = `Put back ${plural(n, 'file')}`; break;
    default: msg = `Done: ${plural(n, 'file')}`;
  }
  const skipped = (b.total != null && b.done != null ? Math.max(0, b.total - b.done - (b.failed || 0)) : 0) + ((plan.totals && plan.totals.skipped) || 0);
  if (b.failed) msg += ` · ${local(b.failed)} failed`;
  else if (b.state === 'partial' && skipped) msg += ` · ${local(skipped)} left alone`;
  return msg;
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

/** After a batch: clear the selection, toast with Undo (Redo for an undo). */
/** Ids a finished batch moved to the Trash (all of its trash items when every one was applied), else []. */
export function trashedIds(plan, b) {
  if (!plan || !b || b.state !== 'done' || (b.failed || 0) > 0) return [];
  if (plan.op !== 'trash' && plan.op !== 'dedupe') return [];
  return (plan.items || []).filter((i) => i.status !== 'skip' && i.kind === 'trash' && i.id != null).map((i) => i.id);
}

export function reportDone(ctx, plan, b) {
  const caps = ctx.engine.capabilities || {};
  // trashed files leave the result and the preview now, not at the next live refresh (which also drops them)
  const gone = trashedIds(plan, b);
  if (gone.length) { try { controller(ctx).removeIds(gone); } catch (e) { console.error(e); } }
  ctx.store.set({ selection: new Set() });
  const canUndo = caps.organize && b.state !== 'failed' && (b.done || 0) > 0;
  const action = canUndo ? { label: plan.op === 'undo' ? 'Redo' : 'Undo', run: () => previewUndo(ctx, b.batchId) } : undefined;
  pushToast(ctx.store, doneMessage(plan, b, caps), action, 10000);
}

// ------------------------------------------------------------------------------------------------ sheet parts
function itemRow(h, item, plan, caps, edit) {
  const skip = item.status === 'skip';
  const cls = ['plan-row', skip && 'is-skip', item.status === 'renamed' && 'is-renamed'];
  const badge = skip ? h('span', { class: 'badge badge-skip', title: item.reason || '' }, item.reason ? `Skipped: ${item.reason}` : 'Skipped')
    : item.status === 'renamed' ? h('span', { class: 'badge', title: 'A file with that name exists, so Sift adds a number' }, `Name taken: ${suffixOf(item.dst)}`) : null;
  const note = item.note ? h('div', { class: 'plan-note' }, item.note) : null;
  if (edit) return edit(item, cls, badge, note);
  const trashy = item.kind === 'trash' || plan.op === 'trash' || plan.op === 'dedupe';
  const dst = trashy ? h('span', { class: 'plan-dst is-trash' }, `→ ${trashWord(caps)}`)
    : item.displayDst ? h('span', { class: 'plan-dst' }, '→ ', h('bdi', null, item.displayDst)) : null;
  return h('li', { class: cls, 'data-seq': String(item.seq) },
    h('div', { class: 'plan-main' }, h('bdi', { class: 'plan-src', title: item.src || '' }, item.displaySrc || item.src), dst),
    badge || note ? h('div', { class: 'plan-meta' }, badge, note) : null);
}
function suffixOf(dst) { const m = / \((\d+)\)(\.[^./]*)?$/.exec(base(dst)); return m ? `(${m[1]}) added` : 'number added'; }

function warningsBlock(h, plan) {
  const w = (plan.warnings || []).filter((x) => x && x.message);
  if (!w.length) return null;
  return h('ul', { class: 'plan-warnings', 'aria-label': 'Warnings' }, w.map((x) =>
    h('li', { class: ['plan-warning', `w-${x.code}`] }, h('span', { class: 'warn-glyph', 'aria-hidden': 'true' }, '!'),
      h('span', null, x.message, x.count > 1 ? h('span', { class: 'muted' }, ` (${local(x.count)})`) : null))));
}

function totalsLine(h, plan, F) {
  const t = plan.totals || { count: 0, bytes: 0, skipped: 0 };
  const parts = [plural(t.count, 'file')];
  if (t.bytes) parts.push(F.bytes(t.bytes));
  if (t.skipped) parts.push(`${local(t.skipped)} skipped`);
  return h('p', { class: ['plan-totals', (plan.op === 'trash' || plan.op === 'dedupe') && 'is-danger'] }, parts.join(' · '));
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
    let edits = new Map();                 // id -> {on, name} for rename plans
    let template = req && req.op === 'move' ? (req.template || null) : null;
    const frame = sheetFrame(ctx, { name: 'organize', title: 'Preview', size: 'lg', className: 'organize-sheet' });
    const status = h('p', { class: 'sheet-status', role: 'status', 'aria-live': 'polite' });
    let alive = true;

    const setStatus = (text, kind) => { status.textContent = text || ''; status.className = ['sheet-status', kind && `is-${kind}`].filter(Boolean).join(' '); };

    const replan = async (nextReq, why) => {
      busy = true; render();
      setStatus(why || 'Updating the preview…');
      try {
        const p = await engine.planOrganize(nextReq);
        if (!alive) return;
        plan = p; req = nextReq; edits = new Map();
        setStatus('');
      } catch (e) {
        if (!alive) return;
        setStatus(errorText(e), 'error');
      } finally { busy = false; if (alive) render(); }
    };

    const footer = (primaryText, onPrimary, { disabled = false, danger = false, note } = {}) => {
      dom.clear(frame.foot);
      put(frame.foot, 
        h('p', { class: 'sheet-footnote' }, note || ''),
        h('div', { class: 'sheet-actions' },
          h('button', { type: 'button', class: 'btn', onclick: () => store.set({ sheet: null }) }, 'Cancel'),
          h('button', { type: 'button', class: ['btn', danger ? 'danger' : 'primary'], disabled: disabled || busy, 'data-primary': '', onclick: onPrimary }, primaryText)));
    };

    // -- step: browser move destination (folder tree of the files' root)
    const renderMove = async () => {
      frame.setTitle(`Move ${plural(args.move.ids.length, 'file')}`);
      dom.clear(frame.body);
      const hits = ((store.get('result') && store.get('result').hits) || []);
      const roots = new Set();
      for (const id of args.move.ids) { const hit = hits.find((x) => x.id === id); if (hit) roots.add(hit.rootId); }
      let rootId = roots.size === 1 ? [...roots][0] : null;
      if (roots.size > 1) {
        put(frame.body, h('p', { class: 'empty-note' }, 'In the browser, files can only move inside one folder you added. Select files from one folder.'));
        footer('Choose a folder', null, { disabled: true });
        return;
      }
      if (rootId == null) {
        try { rootId = (await engine.getFile(args.move.ids[0])).rootId; } catch (e) { setStatus(errorText(e), 'error'); return; }
      }
      const rootInfo = (store.get('roots') || []).find((r) => r.id === rootId);
      let chosen = '';
      const pathEl = h('p', { class: 'move-dest' });
      const showDest = () => { pathEl.textContent = `To: ${rootInfo ? rootInfo.name : 'folder'}${chosen ? ' / ' + chosen.split('/').join(' / ') : ''}`; };
      const tree = h('ul', { class: 'folder-tree', role: 'tree', 'aria-label': 'Folders' });
      const select = (rel, btn) => {
        chosen = rel;
        for (const b of tree.querySelectorAll('.folder-btn[aria-selected="true"]')) b.setAttribute('aria-selected', 'false');
        if (btn) btn.setAttribute('aria-selected', 'true');
        showDest();
      };
      const branch = async (rel, ul, depth) => {
        let list = [];
        try { list = await engine.listFolders(rootId, rel); } catch (e) { setStatus(errorText(e), 'error'); }
        if (!alive) return;
        if (!list.length && depth > 0) return;
        for (const f of list) {
          const kids = h('ul', { role: 'group', class: 'folder-kids', hidden: true });
          let loaded = false;
          const tw = h('button', { type: 'button', class: 'twisty', 'aria-label': `Show folders in ${f.name}`, 'aria-expanded': 'false' }, '›');
          tw.addEventListener('click', async () => {
            const open = tw.getAttribute('aria-expanded') !== 'true';
            tw.setAttribute('aria-expanded', String(open));
            kids.hidden = !open;
            if (open && !loaded) { loaded = true; await branch(f.rel, kids, depth + 1); if (!kids.children.length) tw.classList.add('is-leaf'); }
          });
          const btn = h('button', { type: 'button', class: 'folder-btn', role: 'treeitem', 'aria-selected': 'false' }, dom.icon('folder'), h('span', null, f.name));
          btn.addEventListener('click', () => select(f.rel, btn));
          put(ul, h('li', null, h('div', { class: 'folder-line' }, tw, btn), kids));
        }
      };
      const topBtn = h('button', { type: 'button', class: 'folder-btn', role: 'treeitem', 'aria-selected': 'true' }, dom.icon('folder'), h('span', null, rootInfo ? rootInfo.name : 'Top folder'));
      topBtn.addEventListener('click', () => select('', topBtn));
      put(tree, h('li', null, h('div', { class: 'folder-line' }, h('span', { class: 'twisty is-leaf' }), topBtn)));
      const sub = h('ul', { role: 'group', class: 'folder-kids' });
      put(tree, sub);
      const dated = h('input', { type: 'checkbox', id: uid('dated') });
      put(frame.body, 
        h('p', { class: 'sheet-lede' }, 'Pick a folder inside the same folder you added.'),
        h('div', { class: 'tree-box' }, tree), pathEl,
        h('label', { class: 'check-row', for: dated.id }, dated, h('span', null, 'Put into subfolders by date ', h('code', null, '{yyyy}/{mm}'))), status);
      showDest();
      footer('Preview move', () => {
        const nextReq = { op: 'move', ids: args.move.ids, dest: { rootId, rel: chosen }, template: dated.checked ? '{yyyy}/{mm}' : null };
        template = nextReq.template;
        args.move = null;
        replan(nextReq, 'Planning the move…');
      });
      await branch('', sub, 0);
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
        opt('notDownloads', 'Keep the one not in Downloads', 'Copies in Downloads go to the Trash first.', false));
      put(frame.body, h('p', { class: 'sheet-lede' }, 'Sift keeps one file of each group of identical files and moves the others to the Trash. Tags and stars move onto the file that stays.'), group, status);
      footer('Preview', () => {
        const v = (group.querySelector('input:checked') || {}).value || 'oldest';
        args.dedupe = null;
        replan({ op: 'dedupe', strategy: v }, 'Finding the copies to remove…');
      });
    };

    // -- step: the plan preview
    const renameEditor = (item, cls, badge, note) => {
      const e = edits.get(item.id) || { on: item.status !== 'skip', name: item.dst ? base(item.dst) : '' };
      edits.set(item.id, e);
      const cb = h('input', { type: 'checkbox', class: 'row-check', 'aria-label': `Rename ${base(item.src)}`, checked: e.on });
      cb.checked = e.on;
      const input = h('input', { type: 'text', class: 'name-input', value: e.name, 'aria-label': `New name for ${base(item.src)}`, spellcheck: 'false', disabled: !e.on });
      input.value = e.name;
      cb.addEventListener('change', () => { e.on = cb.checked; input.disabled = !cb.checked; dirty(); });
      input.addEventListener('change', () => { e.name = input.value; dirty(); });
      input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); e.name = input.value; dirty(true); } });
      return h('li', { class: cls.concat('is-edit'), 'data-seq': String(item.seq) },
        h('div', { class: 'plan-main' }, cb, h('bdi', { class: 'plan-src', title: item.src || '' }, base(item.src)), h('span', { class: 'arrow', 'aria-hidden': 'true' }, '→'), input),
        badge || note ? h('div', { class: 'plan-meta' }, badge, note) : null);
    };
    let dirtyTimer = null;
    const dirty = (now) => {
      clearTimeout(dirtyTimer);
      const go = () => {
        if (!plan || !req || req.op !== 'rename') return;
        const items = plan.items.filter((i) => i.id != null).map((i) => ({ id: i.id, e: edits.get(i.id) })).filter((x) => x.e && x.e.on).map((x) => ({ id: x.id, newName: x.e.name.trim() }));
        if (!items.length) { plan = { ...plan, totals: { ...plan.totals, count: 0 } }; render(); return; }
        replan({ ...req, items }, 'Updating the preview…');
      };
      if (now) go(); else dirtyTimer = setTimeout(go, 250);
    };

    const renderPlan = () => {
      const c = caps();
      frame.setTitle(plan.title || primaryLabel(plan, c));
      dom.clear(frame.body);
      const editable = plan.op === 'rename' && req && req.op === 'rename' && Array.isArray(req.items);
      const items = plan.items || [];
      const list = h('ol', { class: ['plan-list', editable && 'is-editable'], 'aria-label': 'Changes' },
        items.slice(0, MAX_ROWS).map((it) => itemRow(h, it, plan, c, editable && it.id != null ? renameEditor : null)));
      const more = items.length > MAX_ROWS ? h('p', { class: 'muted plan-more' }, `+ ${local(items.length - MAX_ROWS)} more`) : null;
      let dated = null;
      if (plan.op === 'move' && req && req.op === 'move') {
        const cb = h('input', { type: 'checkbox', id: uid('dated'), checked: Boolean(template) });
        cb.checked = Boolean(template);
        cb.addEventListener('change', () => { template = cb.checked ? '{yyyy}/{mm}' : null; replan({ ...req, template }); });
        const destText = req.dest && req.dest.path ? req.dest.path : null;
        dated = h('div', { class: 'move-options' },
          destText ? h('p', { class: 'move-dest' }, 'To: ', h('bdi', null, destText)) : null,
          h('label', { class: 'check-row', for: cb.id }, cb, h('span', null, 'Put into subfolders by date ', h('code', null, '{yyyy}/{mm}'))));
      }
      put(frame.body, totalsLine(h, plan, F), warningsBlock(h, plan), dated, list, more, status);
      const note = plan.op === 'undo' ? 'Files changed since Sift moved them are left alone.' : 'You can undo this from History.';
      const danger = plan.op === 'trash' || plan.op === 'dedupe';
      footer(primaryLabel(plan, c), apply, { disabled: !(plan.totals && plan.totals.count > 0), danger, note });
    };

    const apply = async () => {
      if (!plan || busy) return;
      busy = true;
      const p = plan;
      const bar = progressBar(h, 'Organize progress');
      bar.set(0);
      const label = h('p', { class: 'apply-label' }, `${progressWord(p.op)}…`);
      dom.clear(frame.body);
      put(frame.body, h('div', { class: 'apply-progress' }, label, bar), status);
      footer(primaryLabel(p, caps()), null, { disabled: true, note: 'Sift is changing the files now. You can keep working.' });
      try {
        const b = await applyAndTrack(ctx, p, (ev) => {
          if (!ev.total) { bar.set(null); return; }
          bar.set(ev.done / ev.total);
          label.textContent = `${progressWord(p.op)} · ${local(ev.done)} of ${local(ev.total)}`;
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
      queueMicrotask(() => { const pb = frame.foot.querySelector('[data-primary]'); if (pb && !pb.disabled && !frame.body.querySelector('.name-input')) pb.focus(); });
    }
    return { frame, cleanup: () => { alive = false; clearTimeout(dirtyTimer); } };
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
      h('p', { class: 'muted' }, 'Choose what to do with the rest. Undo and Finish show a preview first.'), status);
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
  }, { scope: 'global', label: 'Undo last organize', owner: 'P12' });
  return () => { offSheet(); offNotices(); offKey(); if (dialog) dialog(); dom.clear(root); };
}

/** The last batch applied in this session (tests and History use it). */
export function lastAppliedBatch() { return lastBatch; }
