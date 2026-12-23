// The browser organizer: one instance per leader context (docs/SPEC.md §6.2 organize methods, §11). Owner: P10.
//
// Plans live in leader memory for planTtlSec (30 min); at most one batch applies at a time (E_CONFLICT
// batch_running). Background work (started by start()):
//   - journal pruning (history.keepDays) and the purge of index rows of files trashed by pruned batches;
//   - interrupted batches: notice 'organize_interrupted' {batchId, done, total} with recoverBatch actions, and the
//     identity resolution of their 'intent' ops once the root can be read;
//   - every root that becomes readable is checked once per session for `_Sift Trash/journal/*.json` batches this
//     journal does not know (browser eviction): they are imported and a 'sift_trash_found' notice offers
//     "Restore from _Sift Trash" (recoverBatch(id, 'undo')).
import { ERR, SiftError, toSiftError } from '../../contract.js';
import { suggestName } from '../../core/naming.js';
import { mediaTitle, clean as cleanTitle } from '../../core/smarttitle.js';
import { createJournal, ulid } from './journal.js';
import { buildPlan, validateRequest, MSG } from './planner.js';
import { startBatch } from './executor.js';
import { resolveBatch, leaveBatch, importRootJournals, fixIndex } from './recovery.js';
import { isWindows, WIN_MAX_PATH, WIN_ROOT_GUESS } from '../platform.js';
import { probeMoveOverwrites, probePathLimit, trashFolders, removeTrashFolders, removeJournalFile, writeJson, journalRel, journalFileIds,
  TRASH_DIR } from './fsa-ops.js';

const ACTIONS = ['undo', 'finish', 'leave'];
const POLL_MS = 3000;

function localTz() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || null; } catch { return null; }
}

async function granted(handle, mode) {
  if (!handle) return false;
  if (typeof handle.queryPermission !== 'function') return true;
  try { return (await handle.queryPermission({ mode })) === 'granted'; } catch { return false; }
}

const likeEscape = (s) => String(s).replace(/[\\%_]/g, (c) => '\\' + c);

/**
 * @param {object} ctx leader context (§6.7): db, journal, writer, repo, fs, shared, settings, emit, notices, now,
 *   scheduler, readonly
 * @param {{fault?:Function, pollMs?:number, windows?:boolean}} [opts]
 */
export function createOrganizer(ctx, opts = {}) {
  const now = ctx.now || (() => Date.now() / 1000);
  const journal = createJournal(ctx.journal, { now });
  const plans = new Map();
  const overwrites = new Map();                 // rootId -> Promise<boolean|null> (R2 probe, once per session)
  const checked = new Set();                    // roots checked for _Sift Trash/journal this session
  const tz = opts.tz || localTz();
  const windows = opts.windows ?? isWindows();
  const limits = new Map();                     // rootId -> longest relative path the browser can use (Windows, measured)
  let applying = null;                          // batch id (or 'starting') while a batch runs
  const STARTING = 'starting';
  // batch-level work (resolve, undo/finish plans, recover) must leave a batch alone while it runs, and EVERY batch
  // alone while one is starting (its id is not known yet: a new batch's journal row appears before startBatch returns)
  const busyWith = (id) => applying != null && (applying === id || applying === STARTING);
  // A finished batch is announced a moment before it is wrapped up (journal files, a rescan). Undo clicked in that moment waits
  // for it instead of being refused; a batch that still changes files is refused at once.
  let tail = null;                              // settles when the running batch is wrapped up
  const WRAP_UP_MS = 10000;
  async function wrappedUp() {
    const b = applying && applying !== STARTING ? journal.batchRow(applying) : null;
    if (!b || b.state === 'applying' || !tail) return;
    let t;
    await Promise.race([tail.catch(() => {}), new Promise((r) => { t = setTimeout(r, WRAP_UP_MS); })]);
    clearTimeout(t);
  }
  /** Take the busy marker, or refuse. Synchronous: callers that waited together must not all pass. */
  function claim(message, id = null) {
    if (applying) throw new SiftError(ERR.CONFLICT, message, { reason: 'batch_running', ...(applying === STARTING ? {} : { batchId: applying }) });
    applying = id || STARTING;
  }
  let timer = null;
  let closed = false;
  let ticking = null;

  const C = (path, dflt) => {
    let cur = ctx.shared && ctx.shared.constants;
    for (const p of path.split('.')) { if (cur == null || !(p in cur)) return dflt; cur = cur[p]; }
    return cur;
  };
  const settings = () => (typeof ctx.settings === 'function' ? ctx.settings() : ctx.settings) || {};
  const keepDays = () => Number(settings()['history.keepDays'] ?? 90) || 90;
  const fault = () => opts.fault || globalThis.__SIFT_ORGANIZE_FAULT__ || null;

  const roots = {
    row: (id) => {
      if (ctx.fs && typeof ctx.fs.rootRow === 'function') return ctx.fs.rootRow(id);
      const r = ctx.db.get('SELECT * FROM roots WHERE id = ?', [Number(id)]);
      if (!r) throw new SiftError(ERR.NOT_FOUND, 'no such folder', { rootId: id });
      return r;
    },
    handle: async (id) => (ctx.fs && ctx.fs.getRootHandle ? ctx.fs.getRootHandle(Number(id)) : null),
  };

  function rootOverwrites(rootId) {
    if (!overwrites.has(rootId)) {
      overwrites.set(rootId, (async () => {
        const h = await roots.handle(rootId);
        if (!h || !(await granted(h, 'readwrite'))) return null;
        return probeMoveOverwrites(h);
      })().catch(() => null));
    }
    return overwrites.get(rootId).then((v) => {
      if (v == null) overwrites.delete(rootId);     // could not probe: measure again next time, assume it overwrites
      return v;
    });
  }

  /**
   * Windows: the longest path inside a folder, in characters. Measured once per session when Sift may write there
   * (`measure`, while a batch is applied); a plan made before that goes by a careful guess, or by the longest path that is
   * known to work because a file is there.
   */
  async function pathLimit(rootId, { measure = false, guess = !measure } = {}) {
    if (!windows) return Infinity;
    if (!limits.has(rootId) && measure) {
      const h = await roots.handle(rootId).catch(() => null);
      const v = h && (await granted(h, 'readwrite')) ? await probePathLimit(h) : null;
      if (v != null) limits.set(rootId, v);
    }
    if (limits.has(rootId)) return limits.get(rootId);
    // while a batch runs, and for paths that were there before (undo, finish), a wrong guess must not refuse a file:
    // the move itself will tell
    if (!guess) return Infinity;
    const known = Number(ctx.db.value("SELECT max(length(rel_path)) FROM files WHERE root_id = ? AND status = 'ok'", [rootId])) || 0;
    return Math.max(WIN_MAX_PATH - WIN_ROOT_GUESS, known);
  }

  const env = () => ({
    windows, pathLimit,
    db: ctx.db, writer: ctx.writer, repo: ctx.repo, journal, roots, emit: (t, d) => ctx.emit(t, d), now, tz,
    fault: fault(), overwrites: rootOverwrites,
    rescan: (rootId) => (ctx.fs && ctx.fs.rescan ? ctx.fs.rescan(rootId) : undefined),
    cancelFiles: (ids) => { try { if (ctx.scheduler && ctx.scheduler.cancelFiles) ctx.scheduler.cancelFiles(ids); } catch { /* best effort */ } },
    maxOps: Number(C('limits.organizeMaxOps', 5000)), ttlSec: Number(C('limits.planTtlSec', 1800)),
    sensitive: settings()['privacy.sensitiveDefaults'] !== false,
    isApplying: (id) => busyWith(id),
    shared: ctx.shared, rules: () => settings()['organize.rules'] || [],
    projects: (id) => (ctx.fs && ctx.fs.projects ? ctx.fs.projects(id) : null),
  });

  function writable() {
    if (ctx.readonly) throw new SiftError(ERR.READONLY_INDEX, 'This index was made by a newer version of Sift.');
  }

  function prunePlans() {
    const t = now();
    for (const [id, p] of plans) if (p.expiresAt < t) plans.delete(id);
  }

  async function store(p) {
    p.planId = ulid(now() * 1000);
    prunePlans();
    plans.set(p.planId, p);
    if (p.purge && p.purge.length) {
      // trashed rows whose Sift Trash item is gone (found while planning an undo, §11.6)
      await ctx.writer.submit((d) => ctx.repo.deleteFiles(d, p.purge), { urgent: true }).catch(() => {});
    }
    return p.toJSON();
  }

  // ------------------------------------------------------------------ notices
  function interruptedNotice(b, done, total) {
    if (!ctx.notices) return;
    ctx.notices.raise({
      id: `organize_interrupted:${b.id}`, code: 'organize_interrupted', level: 'warn',
      message: `Organizing was interrupted after ${done.toLocaleString('en-US')} of ${total.toLocaleString('en-US')} files. Nothing was lost.`,
      data: { batchId: b.id, done, total },
      actions: [
        { label: `Undo the ${done.toLocaleString('en-US')}`, method: 'recoverBatch', args: [b.id, 'undo'] },
        { label: `Finish the remaining ${Math.max(0, total - done).toLocaleString('en-US')}`, method: 'recoverBatch', args: [b.id, 'finish'] },
        { label: 'Leave as is', method: 'recoverBatch', args: [b.id, 'leave'] },
      ],
    });
  }

  function clearNotice(id) { if (ctx.notices) { try { ctx.notices.clear(id); } catch { /* gone */ } } }

  function foundNotice(rootId, ids) {
    if (!ctx.notices || !ids.length) return;
    const batches = ids.map((id) => journal.batchRow(id)).filter(Boolean).map(journal.toBatch).filter((b) => b.canUndo);
    if (!batches.length) return;
    let name = 'this folder';
    try { name = roots.row(rootId).name; } catch { /* removed */ }
    const n = batches.length;
    const latest = [...batches].sort((a, b) => b.createdAt - a.createdAt).slice(0, 3);
    ctx.notices.raise({
      id: `sift_trash_found:${rootId}`, code: 'sift_trash_found', level: 'warn',
      message: `Found ${n} earlier Sift change${n === 1 ? '' : 's'} in the _Sift Trash folder of ${name}. You can undo ${n === 1 ? 'it' : 'them'} from History.`,
      data: { rootId, batches: batches.map((b) => b.id) },
      actions: latest.map((b) => ({ label: `Restore from _Sift Trash: \u201c${b.title}\u201d`, method: 'recoverBatch', args: [b.id, 'undo'] })),
    });
  }

  // ------------------------------------------------------------------ background
  async function resolveInterrupted(b) {
    const r = await resolveBatch(env(), b.id);
    const c = journal.toBatch(journal.batchRow(b.id)).counts;
    interruptedNotice(b, c.done, c.total);
    return r;
  }

  async function tick() {
    if (closed) return;
    if (ticking) return ticking;
    ticking = (async () => {
      let rows;
      try { rows = ctx.db.all("SELECT id, kind, state FROM roots ORDER BY id"); } catch { close(); return; }
      for (const r of rows) {
        if (r.kind !== 'handle' || r.state === 'needs_permission' || r.state === 'removed') { checked.delete(r.id); continue; }
        if (checked.has(r.id)) continue;
        const h = await roots.handle(r.id).catch(() => null);
        if (!(await granted(h, 'read'))) continue;
        checked.add(r.id);
        const imported = await importRootJournals(env(), r.id, { keepDays: keepDays() }).catch(() => null);
        if (imported && imported.length) foundNotice(r.id, imported);
        for (const b of journal.applying()) {
          if (b.root_id === r.id && !busyWith(b.id)) await resolveInterrupted(b).catch(() => {});
        }
      }
    })();
    try { await ticking; } finally { ticking = null; }
  }

  function close() {
    closed = true;
    if (timer) clearInterval(timer);
    timer = null;
  }

  async function prune() {
    const pruned = journal.prune(now() - keepDays() * 86400);
    if (!pruned.length) return;
    await ctx.writer.submit((d) => {
      for (const p of pruned) {
        if (p.rootId == null) continue;
        const ids = d.all("SELECT id FROM files WHERE root_id = ? AND status = 'trashed' AND rel_path LIKE ? ESCAPE '\\'",
          [p.rootId, `${likeEscape(TRASH_DIR)}/${likeEscape(p.id)}/%`]).map((r) => r.id);
        if (ids.length) ctx.repo.deleteFiles(d, ids);
      }
    }).catch(() => {});
  }

  // ------------------------------------------------------------------ public
  return {
    journal,
    get applying() { return applying; },

    /** Leader start (§7.8 step 1): prune, raise interrupted notices, then poll roots in the background. */
    async start() {
      if (ctx.readonly) return;
      try { await prune(); } catch { /* next start */ }
      for (const b of journal.applying()) {
        journal.recount(b.id);
        const c = journal.toBatch(journal.batchRow(b.id)).counts;
        interruptedNotice(b, c.done, c.total);
        // index rows of ops recorded done before the crash
        fixIndex(env(), b).catch(() => {});
      }
      const ms = opts.pollMs ?? POLL_MS;
      if (ms > 0 && !timer) timer = setInterval(() => { tick().catch(() => {}); }, ms);
      tick().catch(() => {});
    },

    tick,
    close,

    async suggestNames(list) {
      if (!Array.isArray(list) || !list.every((v) => Number.isInteger(v) && v > 0)) throw new SiftError(ERR.BAD_REQUEST, 'suggestNames needs file ids');
      const note = windows ? { note: MSG.windows_dates } : {};
      return list.map((id) => {
        const row = ctx.db.get('SELECT * FROM files WHERE id = ?', [id]);
        if (!row) throw new SiftError(ERR.NOT_FOUND, 'no such file', { id });
        if (!row.junk_name) return { id, current: row.name, suggested: null, reason: 'The name already describes the file', ...note };
        if (!row.smart_title) return { id, current: row.name, suggested: null, reason: "Sift hasn't read enough of this file to name it yet", ...note };
        const suggested = suggestName(row, row.smart_title, tz, windows);
        return { id, current: row.name, suggested, reason: suggested ? titleReason(row, tz) : 'No better name found', ...note };
      });
    },

    async plan(req) {
      writable();
      validateRequest(req);
      if (req.op === 'undo') {
        await wrappedUp();
        // an interrupted batch: its 'intent' ops are resolved by identity first, so a file that was moved but not yet
        // marked done is undone too (the same path as recoverBatch(id, 'undo'))
        const b = journal.batchRow(req.batchId);
        if (b && busyWith(b.id)) throw new SiftError(ERR.CONFLICT, 'Sift is still changing these files', { reason: 'batch_running' });
        if (b && b.state === 'applying') {
          const r = await resolveBatch(env(), b.id);
          if (!r.resolved) throw new SiftError(ERR.PERMISSION, 'Reconnect the folder first.', { reason: 'needs_permission', rootId: b.root_id });
        }
      }
      return store(await buildPlan(env(), req));
    },

    async apply(planId, hash) {
      writable();
      if (typeof planId !== 'string' || typeof hash !== 'string') throw new SiftError(ERR.BAD_REQUEST, 'applyPlan needs planId and planHash');
      prunePlans();
      const p = plans.get(planId);
      if (!p || p.expiresAt < now() || p.planHash !== hash) throw new SiftError(ERR.PLAN_STALE, 'The preview is out of date. Please review it again.', { planId });
      if (!p.ops.some((o) => o.status !== 'skip')) throw new SiftError(ERR.BAD_REQUEST, 'Nothing to change in this preview.');
      await wrappedUp();
      // claimed with no await after the check: two calls at once (a double click) never both start. The marker is the
      // batch id from the start when it is known (a finish continues its batch); a new batch's id exists only once
      // startBatch has journaled it, so until then every batch counts as busy (busyWith)
      claim('Sift is still changing other files. Try again when it is done.', p.continueBatch);
      let release = () => {};
      try {
        if (plans.get(planId) !== p) throw new SiftError(ERR.PLAN_STALE, 'The preview is out of date. Please review it again.', { planId });
        const h = await roots.handle(p.rootId);
        if (!(await granted(h, 'readwrite'))) {
          throw new SiftError(ERR.PERMISSION, 'Sift needs permission to change files in this folder.', { reason: 'readwrite_denied', rootId: p.rootId });
        }
        // scans of this root wait while the batch runs (a mid-batch walk would mark moved files missing); one rescan
        // runs after it (fs.hold)
        if (ctx.fs && typeof ctx.fs.hold === 'function') release = ctx.fs.hold(p.rootId);
        if (ctx.fs && ctx.fs.idle) await Promise.race([ctx.fs.idle(), new Promise((r) => setTimeout(r, 5000))]);
        const { batchId, done } = await startBatch(env(), p);
        plans.delete(planId);
        applying = batchId;
        if (p.continueBatch || p.undoOf) clearNotice(`organize_interrupted:${p.continueBatch || p.undoOf}`);
        const tracked = done.then((res) => {
          // a file was left at its temp name (S1): the batch stays interrupted and the recovery dialog offers
          // finish / undo / leave for it
          const b = res && res.interrupted ? journal.batchRow(batchId) : null;
          if (b && b.state === 'applying') {
            const c = journal.toBatch(b).counts;
            interruptedNotice(b, c.done, c.total);
          }
          return res;
        }).finally(() => { release(); if (applying === batchId) applying = null; });
        tracked.catch(() => {});
        tail = tracked;
        return { batchId, _done: tracked };
      } catch (e) {
        release();
        applying = null;
        throw toSiftError(e);
      }
    },

    /** createFolder: plan and apply one new, empty folder (there is nothing to look over). -> {batchId, rootId, rel, name} */
    async createFolder(rootId, rel, name) {
      const p = await this.plan({ op: 'newFolder', dest: { rootId, rel }, name });
      const { batchId, _done } = await this.apply(p.planId, p.planHash);
      await _done;
      const op = journal.ops(batchId)[0];
      if (op.state !== 'done') throw new SiftError(op.error || ERR.IO, 'The folder could not be made.', { batchId });
      return { batchId, rootId, rel: op.resultPath, name: op.resultPath.slice(op.resultPath.lastIndexOf('/') + 1) };
    },

    async listBatches(o) {
      if (o != null && (typeof o !== 'object' || Array.isArray(o))) throw new SiftError(ERR.BAD_REQUEST, 'opts must be an object');
      const limit = o && o.limit != null ? o.limit : 50;
      if (!Number.isInteger(limit) || limit < 1) throw new SiftError(ERR.BAD_REQUEST, 'limit must be a positive integer');
      tick().catch(() => {});
      return journal.list({ limit: Math.min(limit, 1000), since: now() - keepDays() * 86400 });
    },

    async recover(batchId, action) {
      writable();
      if (typeof batchId !== 'string' || !batchId) throw new SiftError(ERR.BAD_REQUEST, 'recoverBatch needs a batch id');
      if (!ACTIONS.includes(action)) throw new SiftError(ERR.BAD_REQUEST, "action must be 'undo', 'finish' or 'leave'", { action });
      let b = journal.batchRow(batchId);
      if (!b) { await tick().catch(() => {}); b = journal.batchRow(batchId); }
      if (!b) throw new SiftError(ERR.NOT_FOUND, 'no such batch', { batchId });
      await wrappedUp();
      if (busyWith(batchId)) throw new SiftError(ERR.CONFLICT, 'Sift is still changing these files', { reason: 'batch_running' });
      if (b.state === 'applying') {
        const r = await resolveBatch(env(), batchId);
        if (!r.resolved) throw new SiftError(ERR.PERMISSION, 'Reconnect the folder first.', { reason: 'needs_permission', rootId: b.root_id });
        b = journal.batchRow(batchId);
      }
      if (action === 'leave') {
        if (b.state !== 'applying') return null;
        await leaveBatch(env(), batchId);
        clearNotice(`organize_interrupted:${batchId}`);
        return null;
      }
      if (action === 'finish') {
        if (b.state !== 'applying') throw new SiftError(ERR.BAD_REQUEST, 'Nothing is left to finish.', { batchId });
        const p = await buildPlan(env(), { op: 'undo', batchId }, { finishOf: b });
        if (!p.ops.length) throw new SiftError(ERR.BAD_REQUEST, 'Nothing is left to finish.', { batchId });
        return store(p);
      }
      const p = await buildPlan(env(), { op: 'undo', batchId });
      return store(p);
    },

    async emptySiftTrash(rootId) {
      writable();
      if (!Number.isInteger(rootId) || rootId < 1) throw new SiftError(ERR.BAD_REQUEST, 'emptySiftTrash needs a folder id');
      const root = roots.row(rootId);
      if (root.kind !== 'handle') throw new SiftError(ERR.UNSUPPORTED, 'Dropped snapshots have no Sift Trash.');
      await wrappedUp();
      claim('Sift is still changing files. Try again when it is done.');          // no undo may start while its files are deleted
      try {
        const h = await roots.handle(rootId);
        if (!(await granted(h, 'readwrite'))) {
          throw new SiftError(ERR.PERMISSION, 'Sift needs permission to change files in this folder.', { reason: 'readwrite_denied', rootId });
        }
        // §11.7: only `_Sift Trash/<batch>` folders Sift made: a batch-id name AND a batch this journal or the root's
        // journal files know. A folder the user made or dropped in there is left alone.
        const onDisk = await journalFileIds(h).catch(() => new Set());
        const folders = await trashFolders(h, { known: (id) => Boolean(journal.batchRow(id)) || onDisk.has(id) });
        const removed = await removeTrashFolders(h, [...folders.keys()]);
        let files = 0;
        let bytes = 0;
        for (const id of removed) {
          const s = folders.get(id);
          files += s.files; bytes += s.bytes;
          const b = journal.batchRow(id);
          if (b) {
            journal.setCountsFlag(id, 'purged', true);
            const keep = journal.ops(id).some((o) => o.state === 'done' && o.kind !== 'trash');
            if (keep) { try { await writeJson(h, journalRel(id), journal.exportDoc(id, root.name)); } catch { /* best effort */ } }
            else await removeJournalFile(h, id).catch(() => {});
          } else await removeJournalFile(h, id).catch(() => {});
        }
        if (removed.length) {
          await ctx.writer.submit((d) => {
            for (const id of removed) {
              const ids = d.all("SELECT id FROM files WHERE root_id = ? AND status = 'trashed' AND rel_path LIKE ? ESCAPE '\\'",
                [rootId, `${likeEscape(TRASH_DIR)}/${likeEscape(id)}/%`]).map((r) => r.id);
              if (ids.length) ctx.repo.deleteFiles(d, ids);
            }
          }, { urgent: true });
        }
        return { removed: files, bytes };
      } finally { applying = null; }
    },
  };
}

/** Plain-language source of a smart title (suggestNames `reason`). */
export function titleReason(row, tz) {
  const t = row.smart_title;
  if (row.embedded_title && cleanTitle(String(row.embedded_title)) === t) return 'From the title stored in the file';
  if (row.kind === 'code') return 'From the main function in the code';
  let media = null;
  try { media = mediaTitle(row, tz); } catch { media = null; }
  if (media && media === t) return row.kind === 'image' ? 'From the date and camera' : 'From the date and length';
  if (row.kind === 'image' && row.has_ocr) return 'From the text in the image';
  if ((row.kind === 'audio' || row.kind === 'video') && row.has_speech) return 'From what was said';
  if (row.has_text) return 'From the file contents';
  return 'From what is in the picture';
}
