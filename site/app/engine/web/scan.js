// Folder walks of the browser engine (docs/progress/CODEFOLDERS-WEB.md; rules: core/exclusions.js ScanFilter).
//   walkHandle(dirHandle, o)     Chromium folders: lists several directories at a time, reads their ignore files, never
//                                opens a skipped folder, reads size + date of the kept files through a bounded pool
//   walkFiles(files, paths, o)   Safari/Firefox snapshots (webkitdirectory / drops): the same rules over a File list
//   RootFilter                   core ScanFilter + what only the browser needs
//   feedFolders(root, filter, d) lets a filter judge paths in one folder without a walk (organize: destinations)
//   ScanTally                    what was kept and skipped, by folder, reason and project -> SkipSummary / ScanPreview
//   SkipCounter                  counts the files inside the skipped folders later, in slices, when the UI asks
import { HARD_REASONS, ScanFilter, classify, globMatch, isBundle } from '../core/exclusions.js';
import { casefold } from '../core/identifiers.js';
import { languageMix } from '../core/projects.js';
import { childHandle } from './names.js';

const LIST_DIRS = 12;             // directories listed at the same time
const STAT_FILES = 32;            // getFile() calls at the same time
const STAT_BACKLOG = 2000;        // file handles waiting for getFile(): the listing pauses above this
const COUNT_DIRS = 16;
const RULE_FILE_MAX = 1 << 20;    // a larger ignore file is not read
const TOP = 100;                  // entries of the review lists
const TOP_DOUBT = 50;             // of them kept for folders skipped by an ambiguous name (build-ambiguous)
const TOP_OWN = 20;               // ... and for folders the user excluded (never counted, so never "big")
const SLICE_MS = 50;              // a walk that never waits for the disk (snapshots) lets the engine answer this often
const MACHINE = new Set(['lockfile', 'minified', 'generated']);
const IGNORE_FILE_REASONS = new Set(['gitignore', 'git-exclude', 'ignorefile', 'siftignore']);
/** Never opened, not even to count (so not "uncounted" either): system folders and what the user told Sift to leave alone. */
const NEVER_COUNTED = new Set(['system', 'excluded']);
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

/** files.sensitivity of a classify() answer: 0 | 1 private or by a names-only rule | 2 machine-written (lockfile ...): names-only
 * as well, but neither is:private nor counted as "kept private". */
const sensOf = (verdict, reason) => (verdict !== 'names_only' ? 0 : MACHINE.has(reason) ? 2 : 1);

/** Can this folder be listed right now (permission granted, still there)? */
export async function readable(h) {
  if (!h) return false;
  try {
    if (typeof h.queryPermission === 'function' && (await h.queryPermission({ mode: 'read' })) !== 'granted') return false;
    const it = h.keys();
    await it.next();
    if (it.return) await it.return();
    return true;
  } catch { return false; }
}

/** The core strips white space, then slashes, off both ends of a glob: slashes around it keep the spaces of a folder name
 * that starts or ends with one (' lead/*.txt'). Not for `include`: the core strips those twice. Globs a person types are
 * trimmed by the settings page. */
const coreGlobs = (list) => (Array.isArray(list) ? list : []).map((g) => `/${g}/`);

/** Does a names-only pattern mean every file of a folder ('*'; x + '/**' + '/*' once a larger folder took it in)? */
const allFiles = (g) => /(^|\/)\*+$/.test(String(g));

/** ScanFilter plus:
 *  - `exclude` patterns that name one place ('a/b', 'docs/**': all the review lists offer) are looked up, not matched, so
 *    unticking a thousand folders costs nothing per file, and 'docs/**' skips the folder docs itself unopened;
 *  - `gitignoreOff` (internal): folders that were roots with "Respect .gitignore" off before this root absorbed them. In
 *    them only .siftignore files hide anything; the rest of the root keeps its own setting;
 *  - `noReads` (option): no ignore file is read in a folder whose files are all names-only. On Windows that is how a folder
 *    of online storage starts, and reading a file that is only online downloads it. */
export class RootFilter extends ScanFilter {
  constructor(settings = null, sensitive = true, opts = {}) {
    const at = new Set();
    const whole = new Set();
    const rest = [];
    for (const raw of (settings && settings.exclude) || []) {
      const g = nfc(raw).replace(/^\/+|\/+$/g, '');
      const all = g.endsWith('/**');
      const p = all ? g.slice(0, -3) : g;
      if (!p || /[*?]/.test(p) || (!all && !p.includes('/'))) rest.push(raw);
      else (all ? whole : at).add(casefold(p));
    }
    super({ ...(settings || {}), exclude: coreGlobs(rest), namesOnly: coreGlobs(settings && settings.namesOnly) }, sensitive, opts);
    this.at = at;
    this.whole = whole;
    this.noReads = Boolean(opts.noReads);
    this.namesAllGlobs = ((settings && settings.namesOnly) || []).filter(allFiles);
    this.off = new Set(this.respect ? ((settings && settings.gitignoreOff) || []).map(nfc) : []);
  }

  /** The user (or the start setting of online storage) made every file beside this one names-only. */
  namesAll(rel) { return this.namesAllGlobs.some((g) => globMatch(g, rel)); }

  wanted(relDir, names) {
    if (this.noReads && this.namesAllGlobs.length && this.namesAll(`${relDir ? `${relDir}/` : ''}.gitignore`)) return [];
    return super.wanted(relDir, names);
  }

  obeys(p, kind) {
    if (!super.obeys(p, kind)) return false;
    if (kind !== 'siftignore' && this.off.size) for (let a = p; a; a = parentOf(a)) if (this.off.has(a)) return false;
    return true;
  }

  /** An exclude pattern names exactly p. */
  named(p, isDir) {
    if (!this.at.size && !this.whole.size) return false;
    const k = casefold(p);
    return this.at.has(k) || (isDir && this.whole.has(k));
  }

  level(p, isDir) { return this.named(p, isDir) ? ['skip', 'excluded'] : super.level(p, isDir); }
  alwaysClosed(d) { return this.named(d, true) || super.alwaysClosed(d); }

  /** Is this path skipped? Exact where the folders above it were listed; elsewhere by the rules that need no listing. */
  skips(rel, isDir) { return this.skipReason(rel, isDir) !== null; }

  /** ... and why: null = not skipped; 'rule' where only the rules that need no listing are known. */
  skipReason(rel, isDir) {
    if (!this.missingAncestors(parentOf(rel)).length) {
      const [verdict, reason] = this.classify(rel, isDir);
      return verdict === 'skip' ? reason : null;
    }
    for (let a = parentOf(rel); a; a = parentOf(a)) if (this.named(a, true)) return 'excluded';
    return this.named(rel, isDir) || classify(rel, isDir, this.rs, this.sd) === 'skip' ? 'rule' : null;
  }
}

/** The exclude glob for exactly this folder (a glob without '/' would name every folder of that name). */
export const excludeGlob = (rel) => (rel.includes('/') ? rel : `${rel}/**`);
/** The include glob for exactly this path. */
export const includeGlob = (rel) => (rel.includes('/') ? rel : `/${rel}`);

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
    if (NEVER_COUNTED.has(reason)) {
      this.folders.set(rel, { reason, files: null });
      this.reason(reason).folders++;
      return;
    }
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
    if (!f || f.files !== null || NEVER_COUNTED.has(f.reason)) return;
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
    // a committed vendor/ or target/ is the one thing the rules can get wrong: those stay in the list however small
    const doubt = new Set(all.filter((x) => x.reason === 'build-ambiguous').slice(0, TOP_DOUBT));
    for (const x of all.filter((y) => y.reason === 'excluded' && !y.direct).slice(0, TOP_OWN)) doubt.add(x);
    let room = TOP - doubt.size;
    return all.filter((x) => doubt.has(x) || room-- > 0).map((x) => {
      // loose files: 'rel/*' lifts ignore rules only, and at the top it would name files everywhere
      const no = HARD_REASONS.has(x.reason) || (x.direct && (!x.rel || !IGNORE_FILE_REASONS.has(x.reason)));
      const out = { ...x, project: null, include: no ? null : x.direct ? `${x.rel}/*` : includeGlob(x.rel) };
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

// ------------------------------------------------------------------ links (Windows)
const LOOP_CHECKS = 4;

/** What a folder lists, to compare it with another: the names now, size and date of a few files when the names agree. */
function lookOf(kids) {
  const some = kids.filter((k) => !k.dir).sort((a, b) => byText(a.name, b.name)).slice(0, 3);
  let dates = null;
  return { names: new Set(kids.map((k) => (k.dir ? `${k.name}/` : k.name))),
    dates: () => (dates ||= Promise.all(some.map((k) => k.h.getFile().then((f) => `${f.size}|${f.lastModified}`, () => ''))).then((x) => x.join('/'))) };
}
async function sameLook(a, b) {
  if (a.names.size !== b.names.size) return false;
  for (const n of a.names) if (!b.names.has(n)) return false;
  return (await a.dates()) === (await b.dates());
}

/**
 * Windows: is this folder a link (junction) back to a folder above it? The browser follows links and does not tell, so a
 * folder linked to its own parent goes on for as long as a path may be, and its files would be found again each time.
 * It is a link when it lists the same as an ancestor and so does every further step along the same way down: a real copy
 * of a folder inside itself ends after one or two.
 * @param {{h:FileSystemDirectoryHandle, name:string, look:object, up:object|null}} node up: the folder above, the same shape
 */
async function linksUp(node) {
  if (!node.look.names.size) return false;
  const way = [node.name];
  for (let a = node.up; a; way.unshift(a.name), a = a.up) {
    if (!(await sameLook(a.look, node.look))) continue;
    let at = node.h;
    let n = 0;
    for (let same = true; same && n < LOOP_CHECKS; n += same ? 1 : 0) {
      for (const part of way) {
        const next = await childHandle(at, part, 'directory').catch(() => null);
        if (next) { at = next; continue; }
        // listed but not to be opened: the path got too long for Windows, which only a loop does this regularly
        const kids = await listHandle(at).catch(() => null);
        if (kids === null || kids.some((k) => k.dir && k.name === part)) return true;
        same = false;
        break;
      }
      if (same) { const kids = await listHandle(at).catch(() => null); same = !kids || await sameLook(lookOf(kids), a.look); }
    }
    if (n === LOOP_CHECKS) return true;
  }
  return false;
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

/** breathe() -> null, or a promise to wait for when the walk has kept the thread for SLICE_MS. */
function breather() {
  let last = performance.now();
  let pause = null;
  return () => {
    if (pause || performance.now() - last < SLICE_MS) return pause;
    pause = new Promise((r) => { setTimeout(r, 0); }).then(() => { last = performance.now(); pause = null; });
    return pause;
  };
}

/**
 * @typedef {{filter?:ScanFilter, settings?:object, sensitive?:boolean, rootName?:string, maxFiles:number,
 *   followsLinks?:boolean, confirmOver?:number, known?:Set<string>, langOf?:Function, onProgress?:(found:number, tally:ScanTally)=>void, signal?:AbortSignal}} WalkOptions
 *  followsLinks: the browser follows links (Windows): one that leads back to a folder above it is left out (`links`).
 *  maxFiles: the walk stops at one file more (truncated). confirmOver: with more files than this that are not in `known`
 *  (the paths the index has: rows the walk does not meet again never count) nothing is collected any more, but the walk goes on counting to the end: {confirm: true, files: []}, tally.files = all of them.
 */
async function walkTree(src, o) {
  const filter = o.filter || new RootFilter(o.settings || {}, o.sensitive !== false, { rootName: o.rootName || '' });
  const tally = new ScanTally({ langOf: o.langOf });
  const confirmOver = Number(o.confirmOver ?? Infinity);
  let files = [];
  const failedDirs = [];
  const links = [];
  const breathe = breather();
  let fresh = 0;                                         // kept files the index does not have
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
    if (!(o.known && o.known.has(rel))) fresh++;
    if (fresh > confirmOver) { confirm = true; files = []; src.dropStats(); return; }
    if (truncated) return;
    const rec = { rel, size: 0, mtime: 0, sens };
    if (bundle) rec.bundle = true;
    files.push(rec);
    if (!bundle) src.stat(rec, kid);
  }

  async function runDir(node) {
    await breathe();
    let kids;
    try { kids = await src.list(node, stop); } catch (e) {
      if (!node.rel) throw e;                            // the root itself: the caller decides (needs_permission)
      failedDirs.push(node.rel);                         // §7.6: rows under an unlistable folder keep their state
      return;
    }
    if (!kids || stop()) return;
    const { rel } = node;
    if (o.followsLinks && src.links) {
      node.look = lookOf(kids);
      if (await linksUp(node)) { links.push(rel); return; }
    }
    const skip = await enterFolder(filter, rel, kids, (p) => src.read(node, kids, p));
    if (skip) { tally.skipDir(rel, skip, src.count(node)); return; }
    const prefix = rel ? `${rel}/` : '';
    const project = filter.projectOf(`${prefix}x`);
    let n = 0;
    for (const k of kids) {
      if (stop()) return;
      if (++n % 256 === 0) { const w = breathe(); if (w) await w; }
      const r = prefix + k.name;
      const [verdict, reason] = filter.classify(r, k.dir);
      if (verdict === 'skip') {
        if (k.dir) tally.skipDir(r, reason, src.count({ rel: r }));
        else tally.skipFile(rel, reason);
      } else if (!k.dir) add(rel, project, k.name, r, sensOf(verdict, reason), k, false);
      else if (!isBundle(k.name)) stack.push(src.child(k, r, node));
      else if (src.bundles) add(rel, project, k.name, r, sensOf(verdict, reason), k, true);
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
  return { files: files.filter((f) => !f.error), failedDirs, links, truncated: truncated && !confirm, confirm,
    unreadable: files.filter((f) => f.error).map((f) => f.rel), total: tally.files, tally, filter };
}

async function textOf(getFile) {
  try {
    const f = await getFile();
    return f.size > RULE_FILE_MAX ? null : await f.text();
  } catch { return null; }                               // missing (.git/info/exclude) or unreadable: no rules from it
}

/** Tell the filter what a listed folder holds, its ignore files included. -> why the folder is skipped, or null */
async function enterFolder(filter, rel, kids, read) {
  const names = kids.map((k) => (k.dir ? `${k.name}/` : k.name));
  const texts = {};
  for (const p of filter.wanted(rel, names)) {
    const t = await read(p);
    if (t !== null) texts[p] = t;
  }
  return filter.enter(rel, names, texts).skip;
}

/** The entries of a folder handle, or null when told to stop. */
async function listHandle(h, stop = () => false) {
  const kids = [];
  for await (const [raw, k] of h.entries()) {
    if (stop()) return null;
    kids.push({ name: nfc(raw), dir: k.kind === 'directory', h: k });
  }
  return kids;
}

/** The text of an ignore file ('.gitignore', '.git/info/exclude') of a listed folder, or null. */
async function readRules(kids, path) {
  const [first, ...rest] = path.split('/');
  const kid = kids.find((k) => k.name === first);
  if (!kid) return null;
  return textOf(async () => {
    let h = kid.h;
    for (let i = 0; i < rest.length; i++) h = i < rest.length - 1 ? await h.getDirectoryHandle(rest[i]) : await h.getFileHandle(rest[i]);
    return h.getFile();
  });
}

/** List the folders from the root down to relDir that the filter has not seen, so that its classify() is exact for paths
 * in relDir. Ends at a skipped folder, and at one that is not there (yet) or cannot be listed: nothing below it has rules. */
export async function feedFolders(root, filter, relDir) {
  for (const d of filter.missingAncestors(relDir)) {
    try {
      let h = root;
      for (const p of d.split('/').filter(Boolean)) h = await childHandle(h, p, 'directory');
      const kids = await listHandle(h);
      if (await enterFolder(filter, d, kids, (p) => readRules(kids, p))) return;
    } catch { return; }
  }
}

/**
 * Walk a directory handle. Returns {files:[{rel, size, mtime, sens, bundle?}], failedDirs:[rel], links:[rel], truncated, confirm,
 * unreadable:[rel], total, tally, filter}. Throws when the root itself cannot be listed.
 * @param {FileSystemDirectoryHandle} root @param {WalkOptions} o
 */
export async function walkHandle(root, o) {
  const pool = new StatPool();
  return walkTree({
    root: { rel: '', h: root, name: '', up: null },
    bundles: true,
    links: true,
    list: (node, stop) => listHandle(node.h, stop),
    read: (node, kids, path) => readRules(kids, path),
    child: (k, rel, up) => ({ rel, h: k.h, ...(o.followsLinks ? { name: k.name, up } : {}) }),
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
  const breathe = breather();
  for (let i = 0; i < files.length; i++) {
    if (i % 1024 === 0) { const w = breathe(); if (w) await w; }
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
  /** @param {FileSystemDirectoryHandle} root @param {ScanTally} tally @param {{followsLinks?:boolean}} [o] as in WalkOptions */
  constructor(root, tally, { followsLinks = false } = {}) {
    this.root = root;
    this.followsLinks = followsLinks;
    this.tally = tally;
    const rank = (r) => { const i = COUNT_ORDER.indexOf(r); return i < 0 ? COUNT_ORDER.length : i; };
    this.jobs = [...tally.folders].filter(([, f]) => f.files === null && !NEVER_COUNTED.has(f.reason)).sort((a, b) => rank(b[1].reason) - rank(a[1].reason)).map(([rel]) => rel);
    this.stack = [];              // {job:{rel, n, open}, h}: folders still to list
    this.open = new Set();        // jobs begun and not finished
    this.busy = 0;
    this.lost = false;
  }

  /** Is there anything left that run() could count? (Folders that cannot be read stay uncounted.) */
  get more() { return this.jobs.length > 0 || this.open.size > 0; }

  /** Count for up to `ms` ms (one folder listing is never cut short); the next call goes on where this one stopped.
   * -> false when the root itself cannot be read (any more): nothing is counted then, and begun folders start over. */
  async run(ms) {
    if (!(await readable(this.root))) return false;
    if (this.lost) { this.lost = false; this.stack = []; }
    const end = performance.now() + ms;
    const worker = async () => {
      while (!this.lost && performance.now() < end) {
        let x = this.stack.pop();
        if (!x) {
          const rel = this.jobs.pop();
          if (rel === undefined) {
            if (!this.busy) return;
            await new Promise((r) => { setTimeout(r, 1); });   // the others may still find sub-folders
            continue;
          }
          x = { job: { rel, n: 0, open: 1, failed: false }, h: null };
          this.open.add(x.job);
        }
        this.busy++;
        try { await this.list(x); } finally { this.busy--; }
      }
    };
    await Promise.all(Array.from({ length: COUNT_DIRS }, worker));
    return !this.lost;
  }

  async list({ job, h, name = '', up = null }) {
    try {
      if (!h) { h = this.root; for (const p of job.rel.split('/')) h = await childHandle(h, p, 'directory'); }
      if (this.followsLinks) {                           // (the packages of a workspace link to each other)
        const kids = await listHandle(h);
        const node = { h, name, look: lookOf(kids), up };
        if (!(await linksUp(node))) {
          for (const k of kids) if (k.dir) { job.open++; this.stack.push({ job, h: k.h, name: k.name, up: node }); } else job.n++;
        }
      } else for await (const [, kid] of h.entries()) {
        if (kid.kind === 'directory') { job.open++; this.stack.push({ job, h: kid }); } else job.n++;
      }
    } catch (e) {
      if (!(await readable(this.root))) {                 // not this folder: access to all of it is gone
        this.lost = true;
        for (const j of this.open) this.jobs.push(j.rel);
        this.open.clear();
        this.stack = [];
        return;
      }
      if (!e || e.name !== 'NotFoundError') job.failed = true;
    }
    if (--job.open > 0 || !this.open.delete(job)) return;
    if (job.n || !job.failed) this.tally.setCount(job.rel, job.n);   // partly readable: what was seen counts
  }
}
