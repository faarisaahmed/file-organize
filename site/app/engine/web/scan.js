// Folder walks of the browser engine (docs/progress/CODEFOLDERS-WEB.md; rules: core/exclusions.js ScanFilter).
//   walkHandle(dirHandle, o)     Chromium folders: lists several directories at a time, reads their ignore files, never
//                                opens a skipped folder, reads size + date of the kept files through a bounded pool
//   walkFiles(files, paths, o)   Safari/Firefox snapshots (webkitdirectory / drops): the same rules over a File list
//   ScanTally                    what was kept and skipped, by folder, reason and project -> SkipSummary / ScanPreview
//   SkipCounter                  counts the files inside the skipped folders later, in slices, when the UI asks
import { HARD_REASONS, ScanFilter, isBundle } from '../core/exclusions.js';
import { languageMix } from '../core/projects.js';
import { childHandle } from './names.js';

const LIST_DIRS = 12;             // directories listed at the same time
const STAT_FILES = 32;            // getFile() calls at the same time
const STAT_BACKLOG = 2000;        // file handles waiting for getFile(): the listing pauses above this
const COUNT_DIRS = 16;
const RULE_FILE_MAX = 1 << 20;    // a larger ignore file is not read
const TOP = 100;                  // entries of the review lists
const PROGRESS_EVERY = 250;

const nfc = (s) => String(s).normalize('NFC');
const sec = (ms) => Math.round(Number(ms) || 0) / 1000;
const parentOf = (rel) => { const i = rel.lastIndexOf('/'); return i >= 0 ? rel.slice(0, i) : ''; };
const baseOf = (rel) => rel.slice(rel.lastIndexOf('/') + 1);
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** Relative path of a File from an input/drop: explicit path, else webkitRelativePath minus its first component. */
export function relPathOf(file, explicit) {
  if (explicit) return nfc(String(explicit).replace(/^\/+/, ''));
  const w = file && file.webkitRelativePath;
  if (w && w.includes('/')) return nfc(w.slice(w.indexOf('/') + 1));
  return nfc((file && file.name) || 'file');
}

/** The exclude glob for exactly this folder (a glob without '/' would name every folder of that name). */
export const excludeGlob = (rel) => (rel.includes('/') ? rel : `${rel}/**`);

// ------------------------------------------------------------------ what a scan kept and skipped
export class ScanTally {
  /** @param {{langOf?:(name:string)=>string|null}} [o] */
  constructor({ langOf = null } = {}) {
    this.langOf = langOf;
    this.files = 0;
    this.namesOnly = 0;
    this.direct = new Map();      // folder -> kept files directly in it
    this.folders = new Map();     // skipped folder -> {reason, files: number|null}
    this.loose = new Map();       // 'folder\0reason' -> {rel, reason, files}: single skipped files
    this.reasons = new Map();     // reason -> {files, folders, uncounted}
    this.projects = new Map();    // project root -> {files, langs}
  }

  reason(r) {
    let x = this.reasons.get(r);
    if (!x) { x = { files: 0, folders: 0, uncounted: 0 }; this.reasons.set(r, x); }
    return x;
  }

  keep(dir, name, sens, project) {
    this.files++;
    if (sens) this.namesOnly++;
    this.direct.set(dir, (this.direct.get(dir) || 0) + 1);
    if (!project) return;
    let p = this.projects.get(project.root);
    if (!p) { p = { files: 0, langs: {} }; this.projects.set(project.root, p); }
    p.files++;
    const l = this.langOf ? this.langOf(name) : null;
    if (l) p.langs[l] = (p.langs[l] || 0) + 1;
  }

  /** files: how many are inside (null: not known, the folder was not opened). */
  skipDir(rel, reason, files = null) {
    if (this.folders.has(rel)) return;
    this.folders.set(rel, { reason, files });
    const r = this.reason(reason);
    r.folders++;
    if (files === null) r.uncounted++;
    else r.files += files;
  }

  skipFile(dir, reason) {
    this.reason(reason).files++;
    const k = `${dir}\0${reason}`;
    const x = this.loose.get(k);
    if (x) x.files++;
    else this.loose.set(k, { rel: dir, reason, files: 1 });
  }

  setCount(rel, files) {
    const f = this.folders.get(rel);
    if (!f || f.files !== null) return;
    f.files = files;
    const r = this.reason(f.reason);
    r.files += files;
    r.uncounted--;
  }

  /** Counts of an earlier scan of the same folder stay good enough for the review. */
  adoptCounts(prev) {
    for (const [rel, f] of this.folders) {
      if (f.files !== null) continue;
      const p = prev.folders.get(rel);
      if (p && p.files !== null) this.setCount(rel, p.files);
    }
  }

  skipped() {
    const out = { files: 0, folders: 0, uncounted: 0 };
    for (const r of this.reasons.values()) { out.files += r.files; out.folders += r.folders; out.uncounted += r.uncounted; }
    return out;
  }

  byReason() {
    return [...this.reasons].map(([reason, r]) => ({ reason, ...r }))
      .sort((a, b) => b.files - a.files || b.folders - a.folders || byText(a.reason, b.reason));
  }

  /** folder -> kept files in it and below. */
  totals() {
    const sum = new Map();
    for (const [dir, n] of this.direct) for (let d = dir; d; d = parentOf(d)) sum.set(d, (sum.get(d) || 0) + n);
    return sum;
  }

  /** Biggest kept folders; a folder whose files nearly all sit in one sub-folder gives way to that sub-folder. */
  topIncluded(sum = this.totals()) {
    const most = new Map();
    for (const [d, n] of sum) { const p = parentOf(d); if (p && n > (most.get(p) || 0)) most.set(p, n); }
    return [...sum].filter(([d, n]) => (most.get(d) || 0) < 0.8 * n)
      .sort((a, b) => b[1] - a[1] || byText(a[0], b[0])).slice(0, TOP)
      .map(([rel, files]) => ({ rel, files, exclude: excludeGlob(rel) }));
  }

  topSkipped(filter) {
    const all = [...this.folders].map(([rel, f]) => ({ rel, reason: f.reason, files: f.files, direct: false }));
    for (const x of this.loose.values()) if (x.reason !== 'junk' && x.reason !== 'vcs') all.push({ ...x, direct: true });
    // not counted yet: after the counted ones, folders that are usually big first
    const rank = (x) => { const i = COUNT_ORDER.indexOf(x.reason); return i < 0 ? COUNT_ORDER.length : i; };
    all.sort((a, b) => (b.files ?? -1) - (a.files ?? -1) || rank(a) - rank(b) || byText(a.rel, b.rel));
    return all.slice(0, TOP).map((x) => {
      const hard = HARD_REASONS.has(x.reason);
      const out = { ...x, project: null, include: hard || (x.direct && !x.rel) ? null : x.direct ? `${x.rel}/*` : x.rel };
      if (!filter) return out;
      const why = x.direct ? { project: (filter.projectOf(`${x.rel ? `${x.rel}/` : ''}x`) || {}).root ?? null } : filter.explain(x.rel, true);
      out.project = why.project ?? null;
      for (const k of ['source', 'line', 'pattern']) if (why[k] != null) out[k] = why[k];
      return out;
    });
  }

  projectList(filter) {
    if (!filter) return [];
    return filter.projects().map((p) => {
      const n = this.projects.get(p.root) || { files: 0, langs: {} };
      return { root: p.root, name: p.name, kind: p.kind, kinds: p.kinds, branch: p.branch || p.detached || null, parent: p.parent,
        files: n.files, langs: languageMix(n.langs) };
    });
  }

  /** The SkipSummary / ScanPreview parts this tally knows (contract.js). */
  summary(filter) {
    return { included: { files: this.files, namesOnly: this.namesOnly }, skipped: this.skipped(), byReason: this.byReason(),
      topSkipped: this.topSkipped(filter), topIncluded: this.topIncluded(), projects: this.projectList(filter) };
  }

  preview(filter) {
    const sum = this.totals();
    const skippedIn = new Map();
    for (const rel of this.folders.keys()) { const i = rel.indexOf('/'); if (i > 0) { const t = rel.slice(0, i); skippedIn.set(t, (skippedIn.get(t) || 0) + 1); } }
    const kinds = new Map(filter ? filter.projects().filter((p) => !p.root.includes('/')).map((p) => [p.root, p]) : []);
    const folders = [...sum].filter(([d]) => !d.includes('/')).sort((a, b) => b[1] - a[1] || byText(a[0], b[0]))
      .map(([rel, files]) => ({ rel, name: rel, files, skippedFolders: skippedIn.get(rel) || 0, exclude: excludeGlob(rel),
        project: kinds.has(rel) ? kinds.get(rel).name : null, kind: kinds.has(rel) ? kinds.get(rel).kind : null }));
    return { files: this.files, looseFiles: this.direct.get('') || 0, skipped: this.skipped(), folders };
  }
}

// ------------------------------------------------------------------ the walk
/** getFile() for the kept files, a few at a time, so no more than STAT_BACKLOG handles are ever held. */
class StatPool {
  constructor() { this.queue = []; this.running = 0; this.waiters = []; }

  push(rec, h) { this.queue.push([rec, h]); if (this.running < STAT_FILES) this.run(); }

  async run() {
    this.running++;
    while (this.queue.length) {
      const [rec, h] = this.queue.pop();
      try { const f = await h.getFile(); rec.size = f.size; rec.mtime = sec(f.lastModified); } catch (e) { rec.error = (e && e.name) || 'Error'; }
      if (this.queue.length < STAT_BACKLOG / 2) this.release();
    }
    this.running--;
    this.release();
  }

  release() { const w = this.waiters; this.waiters = []; for (const fn of w) fn(); }
  async wait(until) { while (!until()) await new Promise((r) => { this.waiters.push(r); }); }
  room() { return this.queue.length < STAT_BACKLOG ? null : this.wait(() => this.queue.length < STAT_BACKLOG); }
  done() { return this.wait(() => !this.queue.length && !this.running); }
  cancel() { this.queue.length = 0; }
}

/**
 * @typedef {{filter?:ScanFilter, settings?:object, sensitive?:boolean, rootName?:string, maxFiles:number,
 *   confirmOver?:number, langOf?:Function, onProgress?:(found:number, tally:ScanTally)=>void, signal?:AbortSignal}} WalkOptions
 *  maxFiles: the walk stops at one file more (truncated). confirmOver: with more files than this nothing is collected any
 *  more, but the walk goes on counting to the end: {confirm: true, files: []}, tally.files = all of them.
 */
async function walkTree(src, o) {
  const filter = o.filter || new ScanFilter(o.settings || {}, o.sensitive !== false, { rootName: o.rootName || '' });
  const tally = new ScanTally({ langOf: o.langOf });
  const confirmOver = Number(o.confirmOver ?? Infinity);
  let files = [];
  const failedDirs = [];
  let confirm = false;
  let truncated = false;
  const stop = () => (truncated && !(confirmOver < Infinity)) || Boolean(o.signal && o.signal.aborted);

  function add(dir, project, name, rel, sens, kid, bundle) {
    if (!confirm && files.length >= o.maxFiles) {
      truncated = true;                                  // no slot left (web.maxFiles, minus the files other roots hold)
      if (stop()) return;
    }
    tally.keep(dir, name, sens, project);
    if (o.onProgress && tally.files % PROGRESS_EVERY === 0) o.onProgress(tally.files, tally);
    if (confirm) return;
    if (tally.files > confirmOver) { confirm = true; files = []; src.dropStats(); return; }
    if (truncated) return;
    const rec = { rel, size: 0, mtime: 0, sens };
    if (bundle) rec.bundle = true;
    files.push(rec);
    if (!bundle) src.stat(rec, kid);
  }

  async function runDir(node) {
    let kids;
    try { kids = await src.list(node, stop); } catch (e) {
      if (!node.rel) throw e;                            // the root itself: the caller decides (needs_permission)
      failedDirs.push(node.rel);                         // §7.6: rows under an unlistable folder keep their state
      return;
    }
    if (!kids || stop()) return;
    const { rel } = node;
    const names = kids.map((k) => (k.dir ? `${k.name}/` : k.name));
    const texts = {};
    for (const p of filter.wanted(rel, names)) {
      const t = await src.read(node, kids, p);
      if (t !== null) texts[p] = t;
    }
    const { skip } = filter.enter(rel, names, texts);
    if (skip) { tally.skipDir(rel, skip, src.count(node)); return; }
    const prefix = rel ? `${rel}/` : '';
    const project = filter.projectOf(`${prefix}x`);
    for (const k of kids) {
      if (stop()) return;
      const r = prefix + k.name;
      const [verdict, reason] = filter.classify(r, k.dir);
      if (verdict === 'skip') {
        if (k.dir) tally.skipDir(r, reason, src.count({ rel: r }));
        else tally.skipFile(rel, reason);
      } else if (!k.dir) add(rel, project, k.name, r, verdict === 'names_only' ? 1 : 0, k, false);
      else if (!isBundle(k.name)) stack.push(src.child(k, r));
      else if (src.bundles) add(rel, project, k.name, r, verdict === 'names_only' ? 1 : 0, k, true);
    }
    const room = src.room();
    if (room) await room;
  }

  const stack = [src.root];
  let active = 0;
  let fatal = null;
  await new Promise((resolve) => {
    const next = () => {
      while (active < LIST_DIRS && stack.length && !fatal && !stop()) {
        active++;
        runDir(stack.pop()).catch((e) => { fatal = fatal || e || new Error('scan failed'); }).then(() => { active--; next(); });
      }
      if (!active) resolve();
    };
    next();
  });
  if (fatal) { src.dropStats(); throw fatal; }
  await src.done();
  return { files: files.filter((f) => !f.error), failedDirs, truncated: truncated && !confirm, confirm,
    unreadable: files.filter((f) => f.error).map((f) => f.rel), total: tally.files, tally, filter };
}

async function textOf(getFile) {
  try {
    const f = await getFile();
    return f.size > RULE_FILE_MAX ? null : await f.text();
  } catch { return null; }                               // missing (.git/info/exclude) or unreadable: no rules from it
}

/**
 * Walk a directory handle. Returns {files:[{rel, size, mtime, sens, bundle?}], failedDirs:[rel], truncated, confirm,
 * unreadable:[rel], total, tally, filter}. Throws when the root itself cannot be listed.
 * @param {FileSystemDirectoryHandle} root @param {WalkOptions} o
 */
export async function walkHandle(root, o) {
  const pool = new StatPool();
  return walkTree({
    root: { rel: '', h: root },
    bundles: true,
    async list(node, stop) {
      const kids = [];
      for await (const [raw, h] of node.h.entries()) {
        if (stop()) return null;
        kids.push({ name: nfc(raw), dir: h.kind === 'directory', h });
      }
      return kids;
    },
    async read(node, kids, path) {
      const [first, ...rest] = path.split('/');
      const kid = kids.find((k) => k.name === first);
      if (!kid) return null;
      return textOf(async () => {
        let h = kid.h;
        for (let i = 0; i < rest.length; i++) h = i < rest.length - 1 ? await h.getDirectoryHandle(rest[i]) : await h.getFileHandle(rest[i]);
        return h.getFile();
      });
    },
    child: (k, rel) => ({ rel, h: k.h }),
    count: () => null,
    stat: (rec, k) => pool.push(rec, k.h),
    room: () => pool.room(),
    dropStats: () => pool.cancel(),
    done: () => pool.done(),
  }, o);
}

/** Snapshot entries from File objects (reads only ignore files); records carry `file`. @param {WalkOptions} o */
export async function walkFiles(files, paths, o) {
  const dirs = new Map([['', { files: [], subs: [] }]]); // folder -> its files (indexes) and sub-folder names
  const dirOf = (rel) => {
    let d = dirs.get(rel);
    if (!d) {
      d = { files: [], subs: [] };
      dirs.set(rel, d);
      dirOf(parentOf(rel)).subs.push(baseOf(rel));
    }
    return d;
  };
  const rels = new Array(files.length);
  for (let i = 0; i < files.length; i++) {
    const rel = relPathOf(files[i], paths && paths[i]);
    if (!rel) continue;
    rels[i] = rel;
    dirOf(parentOf(rel)).files.push(i);
  }
  return walkTree({
    root: { rel: '' },
    bundles: false,                                      // the snapshot has the files of a bundle, not the bundle
    list(node) {
      const d = dirs.get(node.rel);
      const kids = d.subs.map((name) => ({ name, dir: true }));
      const seen = new Set();
      for (const i of d.files) {
        const name = baseOf(rels[i]);
        if (!seen.has(name)) { seen.add(name); kids.push({ name, dir: false, file: files[i] }); }
      }
      return kids;
    },
    async read(node, kids, path) {
      const rel = (node.rel ? `${node.rel}/` : '') + path;
      const d = dirs.get(parentOf(rel));
      const i = d ? d.files.find((x) => rels[x] === rel) : undefined;
      return i === undefined ? null : textOf(async () => files[i]);
    },
    child: (k, rel) => ({ rel }),
    count(node) {
      let n = 0;
      const todo = [node.rel];
      while (todo.length) {
        const rel = todo.pop();
        const d = dirs.get(rel);
        n += d.files.length;
        for (const s of d.subs) todo.push(rel ? `${rel}/${s}` : s);
      }
      return n;
    },
    stat: (rec, k) => { rec.size = k.file.size; rec.mtime = sec(k.file.lastModified); rec.file = k.file; },
    room: () => null,
    dropStats: () => {},
    done: async () => {},
  }, o);
}

// ------------------------------------------------------------------ counting skipped folders
/** Reasons in the order their folders are counted (and listed before they are): usually the biggest first. */
const COUNT_ORDER = ['deps', 'build-ambiguous', 'gitignore', 'venv', 'build', 'ignorefile', 'siftignore', 'git-exclude', 'excluded', 'cache', 'vcs', 'system'];

export class SkipCounter {
  /** @param {FileSystemDirectoryHandle} root @param {ScanTally} tally */
  constructor(root, tally) {
    this.root = root;
    this.tally = tally;
    const rank = (r) => { const i = COUNT_ORDER.indexOf(r); return i < 0 ? COUNT_ORDER.length : i; };
    this.jobs = [...tally.folders].filter(([, f]) => f.files === null).sort((a, b) => rank(b[1].reason) - rank(a[1].reason)).map(([rel]) => rel);
    this.stack = [];              // {job:{rel, n, open}, h}: folders still to list
    this.busy = 0;
  }

  /** Count for up to `ms` ms (one folder listing is never cut short); the next call goes on where this one stopped. */
  async run(ms) {
    const end = performance.now() + ms;
    const worker = async () => {
      while (performance.now() < end) {
        let x = this.stack.pop();
        if (!x) {
          const rel = this.jobs.pop();
          if (rel === undefined) {
            if (!this.busy) return;
            await new Promise((r) => { setTimeout(r, 1); });   // the others may still find sub-folders
            continue;
          }
          x = { job: { rel, n: 0, open: 1 }, h: null };
        }
        this.busy++;
        try {
          if (!x.h) { x.h = this.root; for (const p of x.job.rel.split('/')) x.h = await childHandle(x.h, p, 'directory'); }
          for await (const [, h] of x.h.entries()) {
            if (h.kind === 'directory') { x.job.open++; this.stack.push({ job: x.job, h }); } else x.job.n++;
          }
        } catch { /* gone or not readable: what was seen counts */ } finally { this.busy--; }
        if (--x.job.open === 0) this.tally.setCount(x.job.rel, x.job.n);
      }
    };
    await Promise.all(Array.from({ length: COUNT_DIRS }, worker));
  }
}
