// Cross-view actions (docs/SPEC.md §3.14, §3.7; docs/V2-PLAN.md §4.3). Owner: W3-ACTIONS (was P12).
// Results, preview, Home, the toolbar and the menus call these; every function returns a Promise and handles its own errors with
// a toast (it never rejects). Exact exports: tag, rename, move, trash, dedupe, undoBatch, undoLast, saveSearch, toast,
// openSheet. The selection, tagging and organize views render the popovers and sheets; this module decides what to
// open and computes plans. Only undoBatch (the toast's Undo and Redo) changes files by itself.
import { getCtx, whenCtx, pushToast, dropToast, errorText, quiet, plural } from './views/toasts.js';
import { applyAndTrack, keptFolder, reportDone } from './views/organize.js';

const SHEETS = ['welcome', 'activity', 'settings', 'shortcuts', 'organize', 'helpers', 'skips', 'rules'];
const TOAST_MS = 10000;          // constants.json ui.toastMs
const SLOW_MS = 500;             // an undo that takes longer than this says what it is doing

async function ctxOrWait() { return getCtx() || whenCtx(); }

function ids(list) {
  const out = [];
  for (const v of list instanceof Set ? [...list] : [].concat(list ?? [])) {
    const n = Number(v);
    if (Number.isInteger(n) && n > 0 && !out.includes(n)) out.push(n);
  }
  return out;
}

function rectOf(anchorEl) {
  if (!anchorEl) return null;
  if (typeof anchorEl.getBoundingClientRect === 'function') {
    const r = anchorEl.getBoundingClientRect();
    // a button of the capsule: centred on the button, but clear of the whole capsule
    // (measured on its strip, which stays put while the capsule springs in)
    const strip = anchorEl.closest && anchorEl.closest('.selbar') && anchorEl.closest('.capsule-anchor');
    if (!strip) return r;
    const b = strip.getBoundingClientRect();
    return { left: r.left, right: r.right, width: r.width, top: b.top, bottom: b.bottom, height: b.height };
  }
  if (Number.isFinite(anchorEl.left)) return anchorEl;
  return null;
}

/** Run fn; on failure show the error as a toast and resolve undefined. */
async function guarded(fn) {
  let ctx;
  try {
    ctx = await ctxOrWait();
    return await fn(ctx);
  } catch (e) {
    if (!quiet(e)) {
      if (!(e && typeof e.code === 'string')) console.error(e);   // engine errors are expected; bugs are not
      if (ctx) pushToast(ctx.store, errorText(e));
    }
    return undefined;
  }
}

/**
 * Open a plan in the Organize preview sheet. `req` (exactly the §11.6 request) lets the sheet re-plan (edited names,
 * template, strategy); `extra` holds UI-only data kept next to it in sheetArgs (rename suggestions), never sent.
 */
function openPlan(ctx, plan, req, extra = {}) {
  ctx.store.set({ popover: null, sheet: 'organize', sheetArgs: { ...extra, plan, req } });
  return plan;
}

/**
 * Show a toast. action = {label, run}. Resolves with the toast id.
 * @param {string} message @param {{label:string, run:Function}} [action]
 */
export async function toast(message, action) {
  return guarded(async (ctx) => pushToast(ctx.store, message, action, TOAST_MS));
}

/** Open a sheet by name with its args (§3.14 sheetArgs shapes). */
export async function openSheet(name, args) {
  return guarded(async (ctx) => {
    if (name == null) { ctx.store.set({ sheet: null, sheetArgs: null }); return null; }   // openSheet(null) closes
    if (!SHEETS.includes(name)) throw Object.assign(new Error(`unknown sheet ${name}`), { code: 'E_BAD_REQUEST' });
    ctx.store.set({ popover: null });
    ctx.store.set({ sheet: name, sheetArgs: args || {} });
    return name;
  });
}

/** Tag popover for the given files, anchored at anchorEl (or centred). */
export async function tag(fileIds, anchorEl) {
  return guarded(async (ctx) => {
    const list = ids(fileIds);
    if (!list.length) return;
    ctx.store.set({ popover: { kind: 'tag', anchor: rectOf(anchorEl), args: { ids: list } } });
  });
}

/**
 * Rename: one file → the rename popover (one field with the present name; a suggestion only when asked for);
 * several → suggestNames → planOrganize → Organize preview sheet with editable rows, none of them ticked.
 */
export async function rename(fileIds, anchorEl) {
  return guarded(async (ctx) => {
    const list = ids(fileIds);
    if (!list.length) return;
    if (!ctx.engine.capabilities || !ctx.engine.capabilities.renameFiles) throw Object.assign(new Error('rename'), { code: 'E_UNSUPPORTED' });
    if (list.length === 1) {
      ctx.store.set({ popover: { kind: 'rename', anchor: rectOf(anchorEl), args: { ids: list } } });
      return;
    }
    const sugg = await ctx.engine.suggestNames(list);
    const items = sugg.map((s) => ({ id: s.id, newName: s.suggested || s.current }));
    const req = { op: 'rename', items };
    const plan = await ctx.engine.planOrganize(req);
    return openPlan(ctx, plan, req, { suggestions: sugg });
  });
}

/**
 * Move: the Organize sheet opens on its folder step (suggestions, folder tree, "New folder"; on the Mac also the system's
 * folder dialog); the plan follows from there. An engine without folder browsing on the Mac goes straight to the dialog.
 */
export async function move(fileIds) {
  return guarded(async (ctx) => {
    const list = ids(fileIds);
    if (!list.length) return;
    const caps = ctx.engine.capabilities || {};
    if (!caps.moveFiles) throw Object.assign(new Error('move'), { code: 'E_UNSUPPORTED' });
    if (caps.nativeFolderDialog && typeof ctx.engine.browseFolder !== 'function') {
      const dest = await ctx.engine.pickDestination();
      if (!dest || !dest.path) return;
      const req = { op: 'move', ids: list, dest: { path: dest.path }, template: null };
      const plan = await ctx.engine.planOrganize(req);
      return openPlan(ctx, plan, req);
    }
    ctx.store.set({ popover: null, sheet: 'organize', sheetArgs: { plan: null, move: { ids: list } } });
  });
}

/** Trash confirmation popover; its plan is computed when it opens (skipped items listed with reasons). */
export async function trash(fileIds, anchorEl) {
  return guarded(async (ctx) => {
    const list = ids(fileIds);
    if (!list.length) return;
    if (!ctx.engine.capabilities || !ctx.engine.capabilities.organize) throw Object.assign(new Error('trash'), { code: 'E_UNSUPPORTED' });
    ctx.store.set({ popover: { kind: 'trash', anchor: rectOf(anchorEl), args: { ids: list } } });
  });
}

/**
 * Duplicates: {keepId} ("Keep this one, trash the others") or {strategy:'oldest'|'newest'|'notDownloads'}
 * ("Keep one of each…") → one plan → preview. Without either, the sheet opens on the "Keep one of each…" choice.
 */
export async function dedupe(req = {}) {
  return guarded(async (ctx) => {
    if (!ctx.engine.capabilities || !ctx.engine.capabilities.organize) throw Object.assign(new Error('dedupe'), { code: 'E_UNSUPPORTED' });
    const r = req || {};
    if (r.keepId == null && !r.strategy) {
      ctx.store.set({ popover: null, sheet: 'organize', sheetArgs: { plan: null, dedupe: {} } });
      return;
    }
    const want = r.keepId != null ? { op: 'dedupe', keepId: Number(r.keepId) } : { op: 'dedupe', strategy: r.strategy };
    const plan = await ctx.engine.planOrganize(want);
    return openPlan(ctx, plan, want);
  });
}

/**
 * Undo in a toast (and Redo, the undo of an undo): plans the undo of that batch and applies it at once, without the
 * preview sheet. Files that changed since stay as they are; the toast says how many. History and ⌘Z keep the preview.
 */
export async function undoBatch(batchId, { redo = false } = {}) {
  return guarded(async (ctx) => {
    if (!ctx.engine.capabilities || !ctx.engine.capabilities.organize) throw Object.assign(new Error('undo'), { code: 'E_UNSUPPORTED' });
    let busy = null;
    let timer = null;
    const settle = () => { clearTimeout(timer); if (busy) dropToast(ctx.store, busy); busy = null; };
    try {
      for (let attempt = 0; ; attempt++) {
        const plan = await ctx.engine.planOrganize({ op: 'undo', batchId });
        const n = plan.totals ? plan.totals.count : 0;
        if (!n) {
          settle();
          pushToast(ctx.store, keptFolder(plan) || 'Nothing was put back: the files changed since then.');
          return undefined;
        }
        if (!timer) timer = setTimeout(() => { busy = pushToast(ctx.store, `${redo ? 'Changing' : 'Putting back'} ${plural(n, 'file')}…`, undefined, 600000); }, SLOW_MS);
        try {
          const b = await applyAndTrack(ctx, plan);
          settle();
          reportDone(ctx, plan, b, { redo });
          return b;
        } catch (e) {
          if (attempt > 0 || !e || e.code !== 'E_PLAN_STALE') throw e;       // a file moved in between: one new plan
        }
      }
    } finally { settle(); }
  });
}

/** ⌘Z: preview the undo of the most recent undoable batch (one click to apply). */
export async function undoLast() {
  return guarded(async (ctx) => {
    if (!ctx.engine.capabilities || !ctx.engine.capabilities.organize) return;
    const batches = await ctx.engine.listBatches({ limit: 20 });
    const last = (batches || []).find((b) => b.canUndo);
    if (!last) { pushToast(ctx.store, 'Nothing to undo.'); return; }
    const req = { op: 'undo', batchId: last.id };
    const plan = await ctx.engine.planOrganize(req);
    return openPlan(ctx, plan, req);
  });
}

/** ☆ Save search: the save popover for the current query (named after it). */
export async function saveSearch(anchorEl) {
  return guarded(async (ctx) => {
    const q = String(ctx.store.get('q') || '').trim();
    if (!q) { pushToast(ctx.store, 'Type a search first, then save it.'); return; }
    ctx.store.set({ popover: { kind: 'save', anchor: rectOf(anchorEl), args: { query: q } } });
  });
}
