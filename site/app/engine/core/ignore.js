// Gitignore-style ignore files: .gitignore, .git/info/exclude, .ignore and .siftignore (docs/SPEC.md §7.7,
// docs/progress/CODEFOLDERS-CORE.md). Port of mac/sift/core/ignore.py (vectors: tests/vectors/ignore.json); the
// Python module's docstring is the specification (git's gitignore + wildmatch, combined the way ripgrep does).

export const IGNORE_FILES = ['.siftignore', '.ignore', '.gitignore'];
export const KIND_OF_FILE = { '.siftignore': 'siftignore', '.ignore': 'ignorefile', '.gitignore': 'gitignore',
  '.git/info/exclude': 'git-exclude' };
export const PRIORITY = ['siftignore', 'ignorefile', 'gitignore', 'git-exclude'];
const GIT_KINDS = new Set(['gitignore', 'git-exclude']);

const POSIX = {
  alnum: [[48, 57], [65, 90], [97, 122]], alpha: [[65, 90], [97, 122]], blank: [[32, 32], [9, 9]],
  cntrl: [[0, 31], [127, 127]], digit: [[48, 57]], graph: [[33, 126]], lower: [[97, 122]],
  print: [[32, 126]], punct: [[33, 47], [58, 64], [91, 96], [123, 126]],
  space: [[9, 13], [32, 32]], upper: [[65, 90]], xdigit: [[48, 57], [65, 70], [97, 102]],
};

const cp = (c) => `\\u{${c.toString(16)}}`;
const lit = (ch) => ch.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');

// p: array of code points (strings). p[i] === '['. -> [regex, index after ']'] or null when malformed.
function klass(p, i) {
  const n = p.length;
  let j = i + 1;
  const neg = j < n && (p[j] === '!' || p[j] === '^');
  if (neg) j += 1;
  const ranges = [];
  let first = true;
  for (;;) {
    if (j >= n) return null;
    let c = p[j];
    if (c === ']' && !first) { j += 1; break; }
    first = false;
    if (c === '[' && j + 1 < n && p[j + 1] === ':') {
      let k = -1;
      for (let t = j + 2; t + 1 < n; t++) if (p[t] === ':' && p[t + 1] === ']') { k = t; break; }
      if (k >= 0) {
        const name = p.slice(j + 2, k).join('');
        const cls = Object.prototype.hasOwnProperty.call(POSIX, name) ? POSIX[name] : null;
        if (!cls) return null;
        ranges.push(...cls);
        j = k + 2;
        continue;
      }
    }
    if (c === '\\') {
      j += 1;
      if (j >= n) return null;
      c = p[j];
    }
    const lo = c.codePointAt(0);
    j += 1;
    if (j + 1 < n && p[j] === '-' && p[j + 1] !== ']') {
      j += 1;
      let h = p[j];
      if (h === '\\') {
        j += 1;
        if (j >= n) return null;
        h = p[j];
      }
      j += 1;
      ranges.push(h.codePointAt(0) >= lo ? [lo, h.codePointAt(0)] : [lo, lo]); // git: a reversed range keeps its start
    } else {
      ranges.push([lo, lo]);
    }
  }
  const body = ranges.map(([a, b]) => (a === b ? cp(a) : `${cp(a)}-${cp(b)}`)).join('');
  if (neg) return [`[^/${body}]`, j];
  return [body ? `(?!/)[${body}]` : '(?!)', j];
}

// the parts of a pattern that match any number of characters
const STAR = '[^/]*';
const FOLDERS = '(?:.*/)?';
const REST = '.*';
const ANY = new Set([STAR, FOLDERS, REST]);
const STARS_MAX = 2; // a regex tries every way to split the text between more of them: Linear does not

/** A gitignore pattern body (no '!', no leading or trailing '/') -> its parts as regex sources, each matching one
 * character or being one of ANY; null when the pattern is malformed. */
function tokensOf(pattern) {
  const p = Array.from(pattern);
  const out = [];
  let i = 0;
  const n = p.length;
  while (i < n) {
    const c = p[i];
    if (c === '*') {
      let j = i;
      while (j < n && p[j] === '*') j += 1;
      if (j - i >= 2 && (i === 0 || p[i - 1] === '/') && (j === n || p[j] === '/')) {
        if (j === n) { out.push(REST); i = j; } else { out.push(FOLDERS); i = j + 1; }
      } else {
        out.push(STAR);
        i = j;
      }
    } else if (c === '?') {
      out.push('[^/]');
      i += 1;
    } else if (c === '[') {
      const r = klass(p, i);
      if (!r) return null;
      out.push(r[0]);
      i = r[1];
    } else if (c === '\\') {
      if (i + 1 >= n) return null;
      out.push(lit(p[i + 1]));
      i += 2;
    } else {
      out.push(lit(c));
      i += 1;
    }
  }
  return out;
}

/** A gitignore pattern body -> regex source for a full match, or null. */
export function wildToRegex(pattern) {
  const t = tokensOf(pattern);
  return t && t.join('');
}

/** A pattern with more than STARS_MAX stars, matched in time (text x pattern) at most: it follows every way to match at
 * once (the set of places in the pattern reached so far) instead of trying them one after the other. Same answers as the
 * regex of the pattern (ignore.py _Linear). */
class Linear {
  constructor(tokens, flags) {
    this.n = tokens.length;
    this.any = tokens.map((t) => (ANY.has(t) ? t : null));
    this.rx = tokens.map((t, i) => (this.any[i] ? null : new RegExp(`^(?:${t})$`, flags)));
    let run = '';
    let best = ''; // the longest plain text in it: names without that never match
    tokens.forEach((t, i) => {
      const cps = Array.from(t);
      const plain = !this.any[i] && t !== '.' && (cps.length === 1 || (cps.length === 2 && cps[0] === '\\'));
      run = plain ? run + cps[cps.length - 1] : '';
      if (run.length > best.length) best = run;
    });
    this.must = flags.includes('i') ? '' : best;
  }

  /** Place i, and those after it that need no character. n + 1 + i = inside the folders of part i. */
  reach(from, states) {
    for (let i = from; !states.has(i); i++) {
      states.add(i);
      if (i >= this.n || this.any[i] === null) return;
      if (this.any[i] === FOLDERS) states.add(this.n + 1 + i);
    }
  }

  test(text) {
    if (!text.includes(this.must)) return false;
    let states = new Set();
    this.reach(0, states);
    for (const ch of text) {
      const now = new Set();
      for (const i of states) {
        if (i > this.n) { // some folder's name goes on, or ends here
          now.add(i);
          if (ch === '/') this.reach(i - this.n, now);
        } else if (i < this.n) {
          const a = this.any[i];
          if (a === null) { if (this.rx[i].test(ch)) this.reach(i + 1, now); } else if (a === REST || (a === STAR && ch !== '/')) this.reach(i, now);
        }
      }
      if (!now.size) return false;
      states = now;
    }
    return states.has(this.n);
  }
}

function trimTrailingSpaces(s) {
  let i = 0;
  let last = 0;
  const end = s.length;
  while (i < end) {
    if (s[i] === '\\' && i + 1 < end) { i += 2; last = i; } else if (s[i] === ' ') { i += 1; } else { i += 1; last = i; }
  }
  return s.slice(0, last);
}

/** One line -> {pattern, negated, dirOnly, anchored, valid, body} or null (blank / comment). */
export function parseLine(line) {
  let l = line.normalize('NFC');
  if (l.endsWith('\r')) l = l.slice(0, -1);
  if (!l || l.startsWith('#')) return null;
  const raw = trimTrailingSpaces(l);
  let s = raw;
  if (!s) return null;
  const neg = s.startsWith('!');
  if (neg) s = s.slice(1);
  const dirOnly = s.endsWith('/');
  if (dirOnly) s = s.slice(0, -1);
  if (!s) return null;
  const anchored = s.includes('/');
  if (s.startsWith('/')) s = s.slice(1);
  if (!s) return null;
  const t = tokensOf(s);
  return { pattern: raw, negated: neg, dirOnly, anchored, valid: t !== null, body: s, _tokens: t };
}

/** The rules of one ignore file, each with its 1-based line number. */
export function parse(text) {
  const t = text.startsWith('\ufeff') ? text.slice(1) : text;
  const out = [];
  t.split('\n').forEach((line, k) => {
    const r = parseLine(line);
    if (r) { r.line = k + 1; out.push(r); }
  });
  return out;
}

/** The compiled rules of one ignore file whose folder is `base` ('' = the root). */
export class IgnoreFile {
  constructor(base, kind, text, source = null, ignoreCase = false) {
    this.base = base.replace(/^\/+|\/+$/g, '');
    this.kind = kind;
    this.source = source ?? this.base;
    const flags = ignoreCase ? 'siu' : 'su';
    this.rules = [];
    for (const r of parse(text)) {
      const t = r._tokens;
      if (t === null) continue;
      const slow = t.filter((x) => ANY.has(x)).length > STARS_MAX;
      const src = t.join('');
      this.rules.push({ neg: r.negated, dirOnly: r.dirOnly, anchored: r.anchored, slow, src, r,
        rx: slow ? new Linear(t, flags) : new RegExp(`^(?:${src})$`, flags) });
    }
    const comb = (lst) => (lst.length ? new RegExp(`^(?:${lst.map((x) => `(?:${x.src})`).join('|')})$`, flags) : null);
    const R = this.rules.filter((x) => !x.slow);
    this.slow = R.length < this.rules.length;
    this.quick = {
      true: [comb(R.filter((x) => !x.anchored)), comb(R.filter((x) => x.anchored))],
      false: [comb(R.filter((x) => !x.anchored && !x.dirOnly)), comb(R.filter((x) => x.anchored && !x.dirOnly))],
    };
  }

  /** The last rule matching `rel` (root-relative, below base), or null. */
  match(rel, isDir) {
    const sub = this.base ? rel.slice(this.base.length + 1) : rel;
    const name = sub.slice(sub.lastIndexOf('/') + 1);
    const [qn, qp] = this.quick[Boolean(isDir)];
    const quick = (qn && qn.test(name)) || (qp && qp.test(sub));
    if (!quick && !this.slow) return null;
    for (let k = this.rules.length - 1; k >= 0; k--) {
      const x = this.rules[k];
      if ((x.dirOnly && !isDir) || (!quick && !x.slow)) continue;
      if (x.rx.test(x.anchored ? sub : name)) return x.r;
    }
    return null;
  }
}

/** An ignore file that leaves out everything but what it names ('*', then '!.zshrc'): a made-up file and a made-up folder
 * beside it are both ignored. */
export function ignoresAll(text) {
  const f = new IgnoreFile('', 'gitignore', text);
  return [false, true].every((d) => { const r = f.match('\u00b7', d); return r !== null && !r.negated; });
}

const parentOf = (rel) => { const i = rel.lastIndexOf('/'); return i >= 0 ? rel.slice(0, i) : ''; };
const strip = (s) => s.replace(/^\/+|\/+$/g, '');

function ancestors(d) {
  const out = [];
  for (;;) {
    out.push(d);
    if (!d) return out;
    d = parentOf(d);
  }
}

/** core.ignorecase from a .git/config text (git's default: false). */
export function gitIgnoreCase(configText) {
  if (!configText) return false;
  let section = '';
  for (const line of configText.split('\n')) {
    const s = line.trim();
    if (!s || s[0] === '#' || s[0] === ';') continue;
    if (s.startsWith('[')) {
      section = s.includes(']') ? s.slice(1, s.indexOf(']')).trim().toLowerCase() : '';
      continue;
    }
    if (section === 'core' && s.includes('=')) {
      const eq = s.indexOf('=');
      if (s.slice(0, eq).trim().toLowerCase() === 'ignorecase') {
        const v = s.slice(eq + 1).split('#')[0].split(';')[0].trim().toLowerCase();
        return ['true', 'yes', 'on', '1'].includes(v);
      }
    }
  }
  return false;
}

/** Every ignore file seen under one root; feed it top-down (see ignore.py IgnoreTree). */
export class IgnoreTree {
  constructor(rootInRepo = false) {
    this.rootInRepo = Boolean(rootInRepo);
    this.files = new Map();   // dir -> Map(kind -> IgnoreFile)
    this.repos = new Map();   // repo root -> ignoreCase
    this.chains = new Map();
    this.dirs = new Map();
  }

  reset() { this.chains.clear(); this.dirs.clear(); }

  markRepo(d, ignoreCase = false) {
    this.repos.set(strip(d), Boolean(ignoreCase));
    this.reset();
  }

  repoIgnoreCase(d) {
    for (const a of ancestors(d)) if (this.repos.has(a)) return this.repos.get(a);
    return false;
  }

  add(dir, kind, text, source = null) {
    const d = strip(dir);
    if (!PRIORITY.includes(kind)) throw new Error(`unknown ignore kind ${kind}`);
    let src = source;
    if (src === null || src === undefined) {
      const name = Object.keys(KIND_OF_FILE).find((f) => KIND_OF_FILE[f] === kind) || kind;
      src = d ? `${d}/${name}` : name;
    }
    if (!this.files.has(d)) this.files.set(d, new Map());
    this.files.get(d).set(kind, new IgnoreFile(d, kind, text, src, this.repoIgnoreCase(d)));
    this.reset();
  }

  /** Drop what was added for the folder (before it is listed again). */
  forget(dir) {
    const d = strip(dir);
    this.files.delete(d);
    this.repos.delete(d);
    this.reset();
  }

  /** True when a .gitignore with at least one rule covers the folder's children (up to its repo root).
   * `under`: only ignore files in that folder or below. */
  hasGitignore(dir, under = null) {
    const chain = this.chain(strip(dir));
    if (!(this.rootInRepo || chain.some((x) => x[2]))) return false;
    for (const [d, fs, isRepo] of chain) {
      if (under !== null && d !== under && !d.startsWith(`${under}/`)) return false;
      if (fs && fs.has('gitignore') && fs.get('gitignore').rules.length) return true;
      if (isRepo) return false;
    }
    return false;
  }

  chain(d) {
    let c = this.chains.get(d);
    if (!c) {
      c = ancestors(d).filter((a) => this.files.has(a) || this.repos.has(a))
        .map((a) => [a, this.files.get(a) || null, this.repos.has(a)]);
      this.chains.set(d, c);
    }
    return c;
  }

  /** The deciding rule for `rel` itself -> null or {ignored, kind, source, line, pattern}. `under`: only ignore files
   * in that folder or below. */
  check(relPath, isDir, under = null) {
    const rel = strip(relPath);
    if (!rel) return null;
    const chain = this.chain(parentOf(rel));
    if (!chain.length) return null;
    const anyGit = this.rootInRepo || chain.some((x) => x[2]);
    const found = new Map();
    let sawGit = false;
    for (const [d, fs, isRepo] of chain) {
      if (fs && (under === null || d === under || d.startsWith(`${under}/`))) {
        for (const [kind, f] of fs) {
          if (found.has(kind) || (GIT_KINDS.has(kind) && (!anyGit || sawGit))) continue;
          const r = f.match(rel, isDir);
          if (r) found.set(kind, [f, r]);
        }
      }
      sawGit = sawGit || isRepo;
    }
    for (const kind of PRIORITY) {
      if (found.has(kind)) {
        const [f, r] = found.get(kind);
        return { ignored: !r.negated, kind, source: f.source, line: r.line, pattern: r.pattern };
      }
    }
    return null;
  }

  /** Like check(), but a path inside an ignored folder is ignored by that folder's rule. */
  ignored(relPath, isDir) {
    const rel = strip(relPath);
    if (!rel) return null;
    const parts = rel.split('/');
    for (let k = 1; k < parts.length; k++) {
      const d = parts.slice(0, k).join('/');
      if (!this.dirs.has(d)) this.dirs.set(d, this.check(d, true));
      const v = this.dirs.get(d);
      if (v && v.ignored) return v;
    }
    return this.check(rel, isDir);
  }
}
