// Organize planning in the browser: request → Plan (docs/SPEC.md §11.4–§11.6, §11.8). Owner: P10.
//
// Planning never writes to user files. It reads index rows, looks at the root on disk (getFile() for the live
// (size, lastModified) of each source, directory listings for name conflicts) and decides every destination with
// conflict suffixes. One plan = one root (§1.2: Rename/Move/Trash inside one root): items in other roots are skipped
// with a reason, and the root with the most runnable items wins. Paths in plans and in the journal are relative to
// the root; the UI gets `displaySrc`/`displayDst` as '<root name>/<rel>'.
//
// planHash (§11.6 step 5) = hex SHA-256 of JSON.stringify(sortKeys({op, items:[{seq, id, kind, src, dst, pre}]}))
// over the items that will run. `pre` = {size, mtime (s), quickHash} at plan time; undo/finish items carry the
// journal's post_json / pre_json instead.
import { ERR, SiftError } from '../../contract.js';
import { nameKey, sanitize, resolveConflict, expandTemplate, shortenName, windowsName, windowsPath, windowsProblems } from '../../core/naming.js';
import { cleanFolderName, freeFolderName, joinBase, pickMoves, planRule, ruleProblem, ruleSource, validRules } from '../../core/folders.js';
import { sha256Hex } from '../../core/sha256.js';
import { WIN_MAX_PATH } from '../platform.js';
import { RootFilter, feedFolders } from '../scan.js';
import { splitRel, joinRel, statAt, listKeysAt, maybeDir, sameIdentity, movedIdentity, isInTrash, isEmptyDir, TRASH_DIR, FOLDER_SPARE } from './fsa-ops.js';

export const OPS = Object.freeze(['rename', 'move', 'trash', 'dedupe', 'undo', 'newFolder', 'sort']);
/** Ops on an empty folder (no file, no index row): made for the user, and removed again by the undo. */
export const FOLDER_KINDS = Object.freeze(['newFolder', 'removeFolder']);
export const TEMPLATES = Object.freeze(['{yyyy}/{mm}', '{yyyy}']);
export const STRATEGIES = Object.freeze(['oldest', 'newest', 'notDownloads']);
export const R_CHANGED = 'changed since, will not be undone';
export const R_OTHER_ROOT = 'in another folder: organize one folder at a time';
export const R_UNREADABLE = 'could not be read';
export const R_TOO_LONG = 'the path would be too long for Windows';
/** Files a browser never lets a page create, whatever the folder (Chromium, measured on Windows). */
const BLOCKED_EXT = /\.(lnk|url|scf)$/i;

/** post_json the executor could not capture (stat failed right after the move; old journals stored lastModified
 *  null): undo verifies such a file by name + size instead (executor.postStat). */
export function postUnknown(pre) {
  return Boolean(pre) && (pre.unknown === true || (pre.lastModified === null && pre.mtime == null));
}
export const MSG = Object.freeze({
  outside_root: "These files will leave Sift's search until you add that folder; their tags are kept and come back when you do.",
  large: 'This changes more than 1,000 files.',
  names_only: 'Some of these files are private (Sift keeps only their names).',
  sort_more: 'More files match than Sift can move at once. Run the rules again after this.',
  sort_next_folder: 'These files are in another added folder. The browser changes one folder at a time: run the rules again after this.',
  sort_other_folder: 'Some rules were left out: in the browser, files can\u2019t move from one added folder to another.',
  sort_folder_gone: 'Some rules were left out: one of their folders is not there.',
  sort_not_ready: 'Some rules were left out: Sift has not finished looking through their folders.',
  windows_names: 'Some names were changed because Windows does not allow them. Each one says why.',
  windows_dates: 'On Windows the browser gives every file it moves or renames today\u2019s modified date and marks it as downloaded from the internet. Undo does not bring the old date back.',
});

const nfc = (s) => String(s).normalize('NFC');
const isInt = (v) => Number.isInteger(v) && v > 0;
const bad = (msg, details) => new SiftError(ERR.BAD_REQUEST, msg, details);

function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])]));
  return v;
}

/** Canonical JSON: sorted keys, no spaces (JSON.stringify writes integral numbers without '.0', like the Mac). */
export function canonicalJson(v) { return JSON.stringify(sortKeys(v)); }

export function planHash(op, ops) {
  const items = ops.filter((o) => o.status !== 'skip').map((o) => ({ seq: o.seq, id: o.fileId ?? null, kind: o.kind, src: o.src, dst: o.dst ?? null, pre: o.pre }));
  return sha256Hex(new TextEncoder().encode(canonicalJson({ op, items })));
}

export function makeTitle(op, n, undoTitle = null) {
  const files = `${n.toLocaleString('en-US')} file${n === 1 ? '' : 's'}`;
  if (op === 'rename') return `Rename ${files}`;
  if (op === 'move') return `Move ${files}`;
  if (op === 'trash') return `Move ${files} to Sift Trash`;
  if (op === 'dedupe') return `Move ${n.toLocaleString('en-US')} duplicate${n === 1 ? '' : 's'} to Sift Trash`;
  if (op === 'undo') return `Undo \u201c${undoTitle || 'the last change'}\u201d`;
  return `${op[0].toUpperCase()}${op.slice(1)} ${files}`;
}

const list = (a) => (a.length < 2 ? a.join('') : `${a.slice(0, -1).join(', ')} or ${a[a.length - 1]}`);

/** Why Sift changed a name for Windows, in one sentence ('' when it did not have to). */
export function windowsNote(typed) {
  const p = windowsProblems(typed);
  const cant = [];
  const signs = [...p.chars].filter((c) => c >= ' ');
  if (signs.length) cant.push(`contain ${list(signs)}`);
  if (signs.length < p.chars.length) cant.push('contain tabs or line breaks');
  if (p.ends) cant.push('start with a space or end with a dot or space');
  if (p.tilde) cant.push('have a ~ where browsers on Windows hide the file');
  const out = [];
  if (cant.length) out.push(`names can\u2019t ${cant.join(' or ')}`);
  if (p.reserved) out.push(`\u201c${windowsName(typed).replace(/_(?=\.|$)/, '')}\u201d is a name Windows keeps for itself`);
  return out.length ? `Changed for Windows: ${out.join('; ')}.` : '';
}

/** Clean a destination folder from the UI: NFC, '/' separated, no '.', '..' or empty components. */
export function cleanRel(rel) {
  const parts = nfc(String(rel ?? '')).split('/').filter((p) => p !== '' && p !== '.');
  if (parts.some((p) => p === '..' || /[\0]/.test(p))) throw bad('invalid destination folder');
  return parts.join('/');
}

const ids = (v, what = 'ids') => {
  if (!Array.isArray(v) || !v.every(isInt)) throw bad(`${what} must be an array of file ids`);
  return [...new Set(v)];
};

/** Validate a planOrganize request (§11.6). Throws E_BAD_REQUEST. */
export function validateRequest(req) {
  if (!req || typeof req !== 'object' || !OPS.includes(req.op)) throw bad('unknown organize op', { op: req && req.op });
  if (req.op === 'rename') {
    if (!Array.isArray(req.items) || !req.items.every((i) => i && isInt(i.id) && typeof i.newName === 'string')) {
      throw bad('rename needs items [{id, newName}]');
    }
  } else if (req.op === 'move') {
    ids(req.ids);
    const d = req.dest;
    if (!d || typeof d !== 'object' || !((isInt(d.rootId) && (d.rel == null || typeof d.rel === 'string')) || typeof d.path === 'string')) {
      throw bad('move needs dest {rootId, rel} or {path}');
    }
    if (req.template != null && req.template !== '' && !TEMPLATES.includes(req.template)) throw bad('unknown template', { template: req.template });
  } else if (req.op === 'trash') {
    ids(req.ids);
  } else if (req.op === 'dedupe') {
    if (!(isInt(req.keepId) || STRATEGIES.includes(req.strategy))) throw bad('dedupe needs keepId or strategy');
  } else if (req.op === 'newFolder') {
    if (!req.dest || !isInt(req.dest.rootId) || (req.dest.rel != null && typeof req.dest.rel !== 'string')) throw bad('newFolder needs dest: {rootId, rel}');
    if (typeof req.name !== 'string') throw bad('Please give the folder a name.');
  } else if (req.op === 'sort') {
    if (req.ruleIds != null && !(Array.isArray(req.ruleIds) && req.ruleIds.every((i) => typeof i === 'string'))) throw bad('ruleIds must be a list of rule ids');
  } else if (req.op === 'undo') {
    if (typeof req.batchId !== 'string' || !req.batchId) throw bad('undo needs batchId');
  }
  return req;
}

function requestCount(req) {
  if (req.op === 'rename') return req.items.length;
  if (req.op === 'move' || req.op === 'trash') return req.ids.length;
  return 0;
}

function rootSettings(root) {
  let s = {};
  try { s = JSON.parse(root.settings || '{}') || {}; } catch { s = {}; }
  return { exclude: Array.isArray(s.exclude) ? s.exclude : [], namesOnly: Array.isArray(s.namesOnly) ? s.namesOnly : [],
    include: Array.isArray(s.include) ? s.include : [], respectGitignore: s.respectGitignore !== false };
}

async function pool(list, n, fn) {
  let i = 0;
  const run = async () => { while (i < list.length) { const k = i++; await fn(list[k], k); } };
  await Promise.all(Array.from({ length: Math.min(n, list.length) }, run));
}

/**
 * @param {object} env {db, journal, now, tz, maxOps, ttlSec, sensitive:boolean, roots:{row(id), handle(id)},
 *   isApplying(batchId), rules() -> SortRule[], projects(rootId) -> CodeProject[]|null, shared, windows:boolean, pathLimit(rootId, {measure, guess})}
 * @param {object} req validated request
 * @param {object} [extra] {finishOf: batchRow} for recovery 'finish' plans
 * @returns {Promise<object>} PlanRec (internal; toJSON() gives the §6.1 Plan)
 */
export async function buildPlan(env, req, extra = {}) {
  const { db } = env;
  const fileRow = (id) => db.get('SELECT f.*, r.kind AS root_kind, r.name AS root_name, r.state AS root_state FROM files f JOIN roots r ON r.id = f.root_id WHERE f.id = ?', [id]) || null;
  let op = req.op;
  let ops = [];
  let rootId = null;
  let undoOf = null;
  let continueBatch = null;
  let undoTitle = null;
  let keepSeqs = false;
  const notes = [];                                   // more warnings: [code, count]
  const purge = [];                                   // trashed rows whose Sift Trash item is gone

  if (requestCount(req) > env.maxOps) {
    throw new SiftError(ERR.PLAN_TOO_BIG, `Sift can change at most ${env.maxOps.toLocaleString('en-US')} files at once`, { count: requestCount(req), max: env.maxOps });
  }

  const fromRow = (row, kind, id) => {
    if (!row) return { kind, fileId: id, rootId: null, src: '', status: 'skip', reason: 'missing', size: 0 };
    const o = { kind, fileId: row.id, rootId: row.root_id, src: row.rel_path, size: row.size || 0, row, status: 'ok',
      namesOnly: Boolean(row.sensitivity) };
    if (row.status === 'trashed') { o.status = 'skip'; o.reason = 'already in Sift Trash'; }
    else if (row.status !== 'ok') { o.status = 'skip'; o.reason = row.status === 'offline' ? 'offline' : 'missing'; }
    else if (row.root_kind !== 'handle') { o.status = 'skip'; o.reason = 'read-only folder (drop snapshot)'; }
    return o;
  };

  const moveOp = (row, id, destRoot, destRel, template) => {
    const o = fromRow(row, 'move', id);
    if (row) {
      o.folder = joinRel(destRel, template ? expandTemplate(template, row, env.tz, env.windows) : '');
      o.want = row.name;
      if (o.status === 'ok' && row.root_id !== destRoot) { o.status = 'skip'; o.reason = R_OTHER_ROOT; }
    }
    return o;
  };

  if (op === 'newFolder') {
    rootId = req.dest.rootId;
    env.roots.row(rootId);
    const parent = cleanRel(req.dest.rel || '');
    if (isInTrash(parent)) throw bad("Folders can't be made in _Sift Trash.");
    const want = cleanFolderName(req.name, env.windows);
    if (!want) throw bad('Please give the folder a name.');
    ops.push({ kind: 'newFolder', fileId: null, rootId, src: joinRel(parent, want), folder: parent, want, pre: {}, status: 'ok', size: 0,
      winNote: env.windows && want !== cleanFolderName(req.name) ? windowsNote(req.name.trim()) : '' });
  } else if (op === 'sort') {
    const s = sortMoves(env, req);
    rootId = s.rootId;
    notes.push(...s.notes);
    for (const m of s.moves) ops.push({ ...moveOp(fileRow(m.id), m.id, m.rootId, m.rel, m.template), rule: m.rule });
  } else if (op === 'rename') {
    for (const it of req.items) {
      const row = fileRow(it.id);
      const o = fromRow(row, 'rename', it.id);
      if (row) {
        o.folder = splitRel(row.rel_path)[0];
        o.want = sanitize(it.newName, env.windows);
        if (o.status === 'ok' && !o.want) { o.status = 'skip'; o.reason = 'empty name'; }
        else if (o.status === 'ok' && BLOCKED_EXT.test(o.want)) { o.status = 'skip'; o.reason = `browsers can\u2019t make ${/\.[^.]+$/.exec(o.want)[0].toLowerCase()} files`; }
        else if (env.windows && o.want !== sanitize(it.newName)) o.winNote = windowsNote(it.newName.trim());
      }
      ops.push(o);
    }
  } else if (op === 'move') {
    let destRoot = null;
    let destRel = '';
    if (req.dest.path != null) {
      const p = nfc(req.dest.path).replace(/^\/+/, '');
      const i = p.indexOf('/');
      const rootName = i < 0 ? p : p.slice(0, i);
      destRoot = rootByName(db, rootName, req.ids, req.dest.path);
      destRel = cleanRel(i < 0 ? '' : p.slice(i + 1));
    } else {
      destRoot = req.dest.rootId;
      destRel = cleanRel(req.dest.rel || '');
    }
    env.roots.row(destRoot);                          // E_NOT_FOUND for an unknown root
    if (isInTrash(destRel)) throw bad("Files can't be moved into _Sift Trash; use Trash instead.");
    rootId = destRoot;
    for (const id of req.ids) ops.push(moveOp(fileRow(id), id, destRoot, destRel, req.template));
  } else if (op === 'trash') {
    for (const id of req.ids) ops.push(fromRow(fileRow(id), 'trash', id));
  } else if (op === 'dedupe') {
    ops = dedupeOps(env, req, fileRow, fromRow);
  } else if (op === 'undo' || extra.finishOf) {
    const b = env.journal.batchRow(extra.finishOf ? extra.finishOf.id : req.batchId);
    if (!b) throw new SiftError(ERR.NOT_FOUND, 'no such batch', { batchId: req.batchId });
    if (env.isApplying(b.id)) throw new SiftError(ERR.CONFLICT, 'Sift is still changing these files', { reason: 'batch_running' });
    rootId = b.root_id;
    const jops = env.journal.ops(b.id);
    const rowAt = (rel) => (rel ? db.get("SELECT f.*, r.kind AS root_kind, r.name AS root_name FROM files f JOIN roots r ON r.id = f.root_id WHERE f.root_id = ? AND f.rel_path = ?", [b.root_id, rel]) : null) || null;
    const rowFor = (jo, rel) => {
      const r = jo.fileId != null ? fileRow(jo.fileId) : null;
      if (r && r.root_id === b.root_id && r.rel_path === rel) return r;
      return rowAt(rel);
    };
    if (extra.finishOf) {
      op = b.op;
      continueBatch = b.id;
      keepSeqs = true;
      undoTitle = b.title;
      for (const jo of jops) {
        const atTemp = jo.state === 'intent' && jo.error === 'at_temp' && jo.tempPath;
        if (jo.state !== 'pending' && !atTemp) continue;
        const src = atTemp ? jo.tempPath : jo.src;
        const row = rowFor(jo, jo.src);
        const [folder, want] = jo.kind === 'trash' || jo.kind === 'removeFolder' ? [null, null] : splitRel(atTemp ? jo.resultPath : jo.dst);
        ops.push({ seq: jo.seq, kind: jo.kind, fileId: row ? row.id : jo.fileId, rootId: b.root_id, src, folder, want, pre: jo.pre,
          status: 'ok', size: Number(jo.pre && jo.pre.size) || 0, row, namesOnly: Boolean(row && row.sensitivity), journalSeq: jo.seq,
          fromTemp: Boolean(atTemp), origSrc: jo.src, checkIdentity: true, movedSince: atTemp ? Number(b.created_at) * 1000 : null });
      }
    } else {
      if (b.state === 'undone' || env.journal.undoneBy(b.id)) throw new SiftError(ERR.CONFLICT, 'This change was already undone', { reason: 'already_undone' });
      undoOf = b.id;
      undoTitle = b.title;
      const INV = { rename: 'rename', move: 'move', trash: 'restore', restore: 'trash', newFolder: 'removeFolder', removeFolder: 'newFolder' };
      for (const jo of [...jops].reverse()) {
        const atTemp = jo.state === 'intent' && jo.error === 'at_temp' && jo.tempPath;
        if (jo.state !== 'done' && !atTemp) continue;
        const src = atTemp ? jo.tempPath : jo.resultPath;
        if (!src) continue;
        const row = rowFor(jo, atTemp ? jo.src : jo.resultPath);
        const kind = INV[jo.kind];
        const [folder, want] = kind === 'trash' || kind === 'removeFolder' ? [null, null] : splitRel(jo.src);
        ops.push({ kind, fileId: row ? row.id : null, rootId: b.root_id, src, folder, want, pre: atTemp ? jo.pre : (jo.post || {}), status: 'ok',
          size: Number((jo.post || jo.pre || {}).size) || 0, row, namesOnly: Boolean(row && row.sensitivity),
          origSeq: jo.seq, checkIdentity: true, movedSince: atTemp ? Number(b.created_at) * 1000 : null, trashedRow: jo.kind === 'trash' && row && row.status === 'trashed' ? row.id : null });
      }
    }
  }

  // §11.6 step 1 / §6.4: the BUILT plan must stay within the limit too (dedupe groups, undo and finish plans have
  // no request size to check up front; the Mac planner counts its built ops the same way)
  if (ops.length > env.maxOps) {
    throw new SiftError(ERR.PLAN_TOO_BIG, `Sift can change at most ${env.maxOps.toLocaleString('en-US')} files at once`, { count: ops.length, max: env.maxOps });
  }

  // one root per plan: the root with the most runnable items (ties: lowest id)
  if (rootId == null) {
    const count = new Map();
    for (const o of ops) if (o.status !== 'skip' && o.rootId != null) count.set(o.rootId, (count.get(o.rootId) || 0) + 1);
    const best = [...count.entries()].sort((a, b) => (b[1] - a[1]) || (a[0] - b[0]))[0];
    rootId = best ? best[0] : (ops.find((o) => o.rootId != null) || {}).rootId ?? null;
  }
  for (const o of ops) if (o.status !== 'skip' && o.rootId !== rootId) { o.status = 'skip'; o.reason = R_OTHER_ROOT; }
  if (!keepSeqs) ops.forEach((o, i) => { o.seq = i + 1; });

  const root = rootId != null ? env.roots.row(rootId) : null;
  const rootName = root ? root.name : '';
  const runnable = () => ops.filter((o) => o.status !== 'skip');
  if (root && runnable().length) {
    if (root.kind !== 'handle') throw new SiftError(ERR.UNSUPPORTED, 'Files in a dropped snapshot are read-only.', { rootId });
    const handle = await env.roots.handle(rootId);
    if (!handle) throw new SiftError(ERR.PERMISSION, 'Reconnect the folder first.', { reason: 'needs_permission', rootId });
    // live (size, lastModified) of every source (§11.6: pre); undo/finish items must still be the file Sift left
    await pool(runnable().filter((o) => !FOLDER_KINDS.includes(o.kind)), 16, async (o) => {
      let st;
      try { st = await statAt(handle, o.src); } catch (e) {
        if (e && e.code === ERR.PERMISSION) throw new SiftError(ERR.PERMISSION, 'Reconnect the folder first.', { reason: 'needs_permission', rootId });
        // one unreadable file (locked, I/O error) skips that item only, never the whole plan
        o.status = 'skip'; o.reason = R_UNREADABLE;
        return;
      }
      if (o.keep) {
        // §11.4 / Mac parity: the file to keep must be there when planning (the executor re-hashes both later)
        let kst = null;
        try {
          const kh = o.keep.rootId === rootId ? handle : await env.roots.handle(o.keep.rootId);
          kst = kh ? await statAt(kh, o.keep.rel) : null;
        } catch { kst = null; }
        if (!kst) { o.status = 'skip'; o.reason = 'the file to keep is missing'; return; }
      }
      if (o.checkIdentity) {
        if (postUnknown(o.pre) && st && Number(st.size) === Number(o.pre.size)) {
          // the executor could not stat the file right after moving it (post_json unknown): the file Sift left at
          // that name with the size it had is accepted, and its live identity becomes the undo's pre
          o.pre = { size: st.size, lastModified: st.lastModified };
          return;
        }
        if (st && o.movedSince != null && movedIdentity(st, o.pre, { windows: env.windows, since: o.movedSince })) {
          // Sift's own temp name: what lies there now is what the executor checks again
          o.pre = { ...o.pre, size: st.size, mtime: st.lastModified / 1000, lastModified: st.lastModified };
          return;
        }
        if (!sameIdentity(st, o.pre)) {
          o.status = 'skip';
          o.reason = op === 'undo' ? R_CHANGED : 'changed since planning';
          if (op === 'undo') o.note = R_CHANGED;
          if (!st && o.trashedRow) purge.push(o.trashedRow);
        }
        return;
      }
      if (!st) { o.status = 'skip'; o.reason = 'missing'; return; }
      o.size = st.size;
      o.pre = { size: st.size, mtime: st.lastModified / 1000, quickHash: (o.row && o.row.quick_hash) || null };
      // dedupe: the kept file and the union travel in pre_json, so a finish after a crash (ops rebuilt from the
      // journal) still re-hashes against the kept file and writes the union (same place as the Mac's pre.keep)
      if (o.keep) o.pre.keep = { ...o.keep, sameRoot: o.keep.rootId === rootId };
    });
    const limit = await env.pathLimit(rootId, { guess: undoOf == null && continueBatch == null });
    for (const o of runnable()) if (FOLDER_KINDS.includes(o.kind)) await resolveFolder(handle, o, limit, rootId);
    if (op === 'newFolder' && ops[0].dst == null) throw folderRefused(ops[0], rootId);
    await resolveDestinations(handle, ops, op, env.windows ? { limit } : null);
    await markOutside(handle, ops, new RootFilter({ ...rootSettings(root), windows: Boolean(env.windows) }, env.sensitive, { rootName }));
  }

  // display paths and warnings
  for (const o of ops) {
    const show = (rel) => (rel == null ? null : isInTrash(rel) ? `Sift Trash/${rel.split('/').slice(rel.split('/').length > 2 ? 2 : 1).join('/')}` : joinRel(rootName || '', rel));
    o.displaySrc = o.src ? show(o.src) : '(unknown file)';
    if (o.kind === 'trash' || o.kind === 'removeFolder') o.displayDst = null;
    else o.displayDst = show(o.dst || (o.folder != null && o.want ? joinRel(o.folder, o.want) : null));
  }
  const run = runnable();
  const warnings = [];
  const warn = (code, count) => { if (count) warnings.push({ code, message: MSG[code], count }); };
  warn('outside_root', run.filter((o) => o.outsideRoot).length);
  warn('large', run.length > 1000 ? run.length : 0);
  warn('names_only', run.filter((o) => o.namesOnly).length);
  warn('windows_dates', env.windows ? run.filter((o) => !FOLDER_KINDS.includes(o.kind)).length : 0);
  warn('windows_names', run.filter((o) => o.winNote).length);
  for (const [code, count] of notes) warn(code, count);

  const now = env.now();
  const title = extra.finishOf ? `Finish \u201c${undoTitle}\u201d` : op === 'newFolder' ? `New folder \u201c${splitRel(ops[0].dst)[1]}\u201d`
    : makeTitle(op, run.length, undoTitle);
  return {
    planId: null, planHash: planHash(op, ops), op, title, ops, warnings, rootId, undoOf, continueBatch, purge,
    createdAt: now, expiresAt: now + env.ttlSec,
    toJSON() {
      const r = this.ops.filter((o) => o.status !== 'skip');
      return { planId: this.planId, planHash: this.planHash, op: this.op, title: this.title, items: this.ops.map(item),
        totals: { count: r.length, bytes: r.reduce((s, o) => s + (Number(o.size) || 0), 0), skipped: this.ops.length - r.length },
        warnings: this.warnings.map((w) => ({ ...w })), expiresAt: this.expiresAt,
        // SPEC-GAP (P10): not in the §6.1 Plan shape. The plan's single root, so the page can ask for readwrite on
        // it inside the Apply click even when no item has a file id (restores after browser eviction).
        rootId: this.rootId };
    },
  };
}

function item(o) {
  const d = { seq: o.seq, id: o.fileId ?? null, kind: o.kind, src: o.src, dst: o.dst ?? null, displaySrc: o.displaySrc,
    displayDst: o.displayDst ?? null, status: o.status };
  if (o.reason) d.reason = o.reason;
  const note = [o.note, o.status === 'skip' ? null : o.winNote].filter(Boolean).join(' ');
  if (note) d.note = note;
  if (o.winNote && o.status !== 'skip') d.changedForWindows = true;
  if (o.rule) d.rule = o.rule;
  return d;
}

/**
 * The auto-sort rules (core/folders.js) -> {rootId, moves, notes}. A browser plan changes one added folder: the one with the
 * most files to move; `sort_next_folder` counts the files of the others.
 */
function sortMoves(env, req) {
  let rules = req.rules;
  if (rules == null) {
    rules = env.rules().filter((r) => (req.ruleIds == null ? r.enabled : req.ruleIds.includes(r.id)));
  } else if (!validRules(rules)) {
    const why = Array.isArray(rules) ? rules.map((r) => ruleProblem(r)).find(Boolean) : null;
    throw bad(why || 'rules must be a list of at most 50 rules with different ids');
  }
  const roots = new Map(env.db.all("SELECT id, name FROM roots WHERE kind = 'handle' AND state <> 'removed'").map((r) => [r.id, `/${r.name}`]));
  const use = [], found = [], projects = {};
  let gone = 0, unread = 0, across = 0;
  for (const r of rules) {
    const src = ruleSource(r);
    if (!roots.has(src.rootId) || !roots.has(r.dest.rootId)) { gone++; continue; }
    if (src.rootId !== r.dest.rootId) { across++; continue; }
    const list = env.projects(src.rootId);
    if (!list) { unread++; continue; }                 // not scanned yet: Sift does not know which folders are code projects
    projects[src.rootId] = list;
    use.push(r);
    found.push(env.db.all(...planRule(r, joinBase(roots.get(src.rootId), src.rel), env.now(), env.shared)));
  }
  const got = pickMoves(use, found, Object.fromEntries(roots), projects, env.maxOps);
  const by = new Map();
  for (const m of got.moves) by.set(m.rootId, (by.get(m.rootId) || 0) + 1);
  const best = [...by].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0];
  const moves = best ? got.moves.filter((m) => m.rootId === best[0]) : [];
  return { rootId: best ? best[0] : null, moves, notes: [['sort_more', got.more], ['sort_next_folder', got.moves.length - moves.length],
    ['sort_other_folder', across], ['sort_folder_gone', gone], ['sort_not_ready', unread]] };
}

/** A new folder's free name, or whether the folder an undo would remove is still there and empty. */
async function resolveFolder(handle, o, limit, rootId) {
  try {
    if (o.kind === 'removeFolder') {
      const dir = await maybeDir(handle, o.src);
      if (!dir) { o.status = 'skip'; o.reason = 'missing'; } else if (!(await isEmptyDir(dir))) { o.status = 'skip'; o.reason = 'not empty'; }
      return;
    }
    if (!(await maybeDir(handle, o.folder))) { o.status = 'skip'; o.reason = 'the folder it was in is gone'; return; }
    const name = freeFolderName(o.want, await listKeysAt(handle, o.folder));
    const dst = joinRel(o.folder, name);
    if (dst.length > limit - FOLDER_SPARE) { o.status = 'skip'; o.reason = R_TOO_LONG; return; }
    o.dst = dst;
    if (name !== o.want) o.status = 'renamed';
  } catch (e) {
    if (e && e.code === ERR.PERMISSION) throw new SiftError(ERR.PERMISSION, 'Reconnect the folder first.', { reason: 'needs_permission', rootId });
    o.status = 'skip'; o.reason = R_UNREADABLE;
  }
}

const folderRefused = (o, rootId) => (o.reason === R_TOO_LONG ? bad('The path of this folder would be too long for Windows.', { reason: 'path_too_long' })
  : new SiftError(ERR.NOT_FOUND, 'That folder isn\u2019t there now.', { rootId }));

/**
 * The destination root of a move with dest {path:'/<root name>/<rel>'}. Root names are unique in the browser (§5.1),
 * but removed roots or older indexes can repeat one: removed roots are ignored, then the root that holds the files
 * being moved wins; a name that still matches several roots is refused instead of picking one at random.
 */
function rootByName(db, rootName, fileIds, path) {
  let cands = db.all('SELECT id, state FROM roots WHERE name = ? ORDER BY id', [rootName]);
  if (cands.length > 1) cands = cands.filter((r) => r.state !== 'removed');
  if (!cands.length) throw bad('the destination is not inside a folder Sift knows', { path });
  if (cands.length === 1) return cands[0].id;
  const want = new Set(cands.map((r) => r.id));
  const count = new Map();
  for (const id of fileIds) {
    const f = db.get('SELECT root_id FROM files WHERE id = ?', [id]);
    if (f && want.has(f.root_id)) count.set(f.root_id, (count.get(f.root_id) || 0) + 1);
  }
  const ranked = [...count.entries()].sort((a, b) => b[1] - a[1]);
  if (ranked.length && (ranked.length === 1 || ranked[0][1] > ranked[1][1])) return ranked[0][0];
  throw bad(`More than one folder is called \u201c${rootName}\u201d; choose the destination folder from the list.`, { path, reason: 'ambiguous_root' });
}

/**
 * §11.6 step 3: destination name keys from disk + names claimed by earlier items → ' (2)', ' (3)' suffixes.
 * `windows` {limit}: names and new folders are made valid for Windows first (a folder that is there keeps its name), and
 * a path of more than `limit` characters gets a shorter file name, or the item is skipped when that is not enough.
 */
async function resolveDestinations(handle, ops, op, windows = null) {
  const cache = new Map();
  const claimed = new Map();
  const keysOf = async (folder) => {
    const k = nameKey(folder);
    if (!cache.has(k)) cache.set(k, await listKeysAt(handle, folder));
    if (!claimed.has(k)) claimed.set(k, new Set());
    return [cache.get(k), claimed.get(k)];
  };
  const folders = new Map();
  const folderFor = async (folder) => {
    if (!folders.has(folder)) {
      let out = folder;
      const deep = folder.length > windows.limit - FOLDER_SPARE;
      if (deep || windowsPath(folder) !== folder) {
        const there = await maybeDir(handle, folder).catch(() => null);
        if (!there) out = deep ? null : windowsPath(folder);
      }
      folders.set(folder, out);
    }
    return folders.get(folder);
  };
  for (const o of [...ops].sort((a, b) => a.seq - b.seq)) {
    if (o.status === 'skip' || o.kind === 'trash' || FOLDER_KINDS.includes(o.kind)) continue;
    const [srcFolder, srcName] = splitRel(o.fromTemp ? o.origSrc : o.src);
    if (windows) {
      const folder = await folderFor(o.folder);
      if (folder === null) { o.status = 'skip'; o.reason = R_TOO_LONG; continue; }
      if (folder !== o.folder) { o.winNote = windowsNote(o.folder.split('/').find((p) => windowsName(p) !== p)); o.folder = folder; }
      const want = windowsName(o.want);
      if (want !== o.want && !(o.folder === srcFolder && o.want === srcName)) { o.winNote = windowsNote(o.want); o.want = want; }
    }
    const [taken, mine] = await keysOf(o.folder);
    if (!o.fromTemp && nameKey(o.folder) === nameKey(srcFolder) && nameKey(o.want) === nameKey(srcName)) {
      if (o.want === srcName) {
        o.status = 'skip';
        o.reason = op === 'rename' ? 'already named that' : op === 'move' ? 'already in that folder' : 'already there';
        continue;
      }
      o.caseOnly = true;
      o.dst = joinRel(o.folder, o.want);
      mine.add(nameKey(o.want));
      continue;
    }
    const all = new Set([...taken, ...mine]);
    let name = resolveConflict(o.want, all);
    if (windows) {
      let room = windows.limit - (o.folder ? o.folder.length + 1 : 0);
      // a folder that is there has at least this much room, whatever was guessed about its place on the disk
      if (name.length > room && room < FOLDER_SPARE - 1 && (await maybeDir(handle, o.folder).catch(() => null))) room = FOLDER_SPARE - 1;
      if (name.length > room) {
        // (5: room for a " (2)" behind a name that is taken)
        const short = shortenName(o.want, room - 5);
        if (short) { o.want = short; name = resolveConflict(short, all); o.winNote = `Shortened: a whole path can have ${WIN_MAX_PATH} characters on Windows.`; }
      }
      if (name.length > room) { o.status = 'skip'; o.reason = R_TOO_LONG; continue; }
    }
    o.dst = joinRel(o.folder, name);
    if (name !== o.want) o.status = 'renamed';
    mine.add(nameKey(name));
  }
}

/** outsideRoot: the next scan would skip the destination (an exclude, an ignore file, a build folder, a virtualenv). The
 * rules are read from the disk as they are now, only for the folders down to each destination. */
async function markOutside(handle, ops, filter) {
  const fed = new Set();
  for (const o of ops) {
    if (o.status === 'skip' || o.kind === 'trash' || FOLDER_KINDS.includes(o.kind) || !o.dst) continue;
    const [folder] = splitRel(o.dst);
    if (!fed.has(folder)) { fed.add(folder); await feedFolders(handle, filter, folder); }
    o.outsideRoot = filter.classify(o.dst, false)[0] === 'skip';
  }
}

/** §11.4: groups of content_hash shared by ≥ 2 rows with status 'ok' (browser rows > 256 MB have no hash). */
function dedupeOps(env, req, fileRow, fromRow) {
  const { db } = env;
  const rows = db.all(
    "SELECT f.id, f.root_id, f.rel_path, f.name, f.size, f.best_date, f.content_hash, f.favorite, f.status, f.sensitivity, f.quick_hash, " +
    "r.kind AS root_kind, r.name AS root_name FROM files f JOIN roots r ON r.id = f.root_id " +
    "WHERE f.status = 'ok' AND f.content_hash IS NOT NULL AND f.content_hash IN (SELECT content_hash FROM files WHERE status = 'ok' " +
    'AND content_hash IS NOT NULL GROUP BY content_hash HAVING count(*) >= 2) ORDER BY f.content_hash, f.best_date, f.id');
  const groups = new Map();
  for (const r of rows) { if (!groups.has(r.content_hash)) groups.set(r.content_hash, []); groups.get(r.content_hash).push(r); }
  const tagsOf = (id) => db.all('SELECT t.name FROM file_tags ft JOIN tags t ON t.id = ft.tag_id WHERE ft.file_id = ? ORDER BY t.name COLLATE NOCASE', [id]).map((t) => t.name);
  const inDownloads = (r) => r.rel_path.split('/').slice(0, -1).some((p) => nameKey(p) === 'downloads');
  let list = [...groups.values()];
  const keepOf = new Map();
  if (req.keepId != null) {
    const g = list.find((x) => x.some((r) => r.id === req.keepId));
    if (!g) {
      const row = fileRow(req.keepId);
      if (!row) throw new SiftError(ERR.NOT_FOUND, 'no such file', { id: req.keepId });
      return [];
    }
    list = [g];
    keepOf.set(g, g.find((r) => r.id === req.keepId));
  } else {
    for (const g of list) {
      let keep;
      if (req.strategy === 'newest') keep = [...g].sort((a, b) => (b.best_date - a.best_date) || (a.id - b.id))[0];
      else if (req.strategy === 'notDownloads') keep = g.find((r) => !inDownloads(r)) || g[0];
      else keep = g[0];
      keepOf.set(g, keep);
    }
  }
  const out = [];
  for (const g of list) {
    const keep = keepOf.get(g);
    const keepTags = new Set(tagsOf(keep.id).map(nameKey));
    const copies = g.filter((r) => r.id !== keep.id);
    const unionTags = [];
    let star = false;
    for (const c of copies) {
      for (const t of tagsOf(c.id)) if (!keepTags.has(nameKey(t)) && !unionTags.some((u) => nameKey(u) === nameKey(t))) unionTags.push(t);
      if (c.favorite && !keep.favorite) star = true;
    }
    for (const c of copies) {
      const o = fromRow(fileRow(c.id), 'trash', c.id);
      o.keep = { id: keep.id, rootId: keep.root_id, rel: keep.rel_path, contentHash: keep.content_hash,
        union: { tags: unionTags, favorite: star } };
      const own = tagsOf(c.id).filter((t) => !keepTags.has(nameKey(t)));
      const parts = [];
      if (own.length) parts.push(`tag${own.length === 1 ? '' : 's'} ${own.join(', ')}`);
      if (c.favorite && !keep.favorite) parts.push('\u2606');
      o.note = parts.length ? `${parts.join(' and ')} move${parts.length === 1 && own.length <= 1 ? 's' : ''} to the kept file`
        : `same as ${joinRel(keep.root_name, keep.rel_path)}`;
      out.push(o);
    }
  }
  return out;
}

export { TRASH_DIR };
