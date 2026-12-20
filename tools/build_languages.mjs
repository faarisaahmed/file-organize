// build_languages.mjs - DEV-TIME ONLY (P00, lifted from docs/spikes/web-formats).  Derives
// site/app/shared/languages.json from GitHub Linguist data (MIT licence).  docs/SPEC.md §6.10.4.
//
//   node tools/build_languages.mjs          (PYTHON=<python3> to validate the patterns with another interpreter)
//
// Inputs : tools/linguist/languages.yml + tools/linguist/heuristics.yml  (github-linguist v9.8.2, MIT; sha256 pinned below)
//          tools/lang_overrides.mjs                          (hand-maintained: priorities, dropped claims, extra rules, symbols)
// Output : site/app/shared/languages.json   - the ONE data file read by BOTH detectors:
//            site/app/engine/core/lang.js  (browser / worker)   and   mac/sift/core/lang.py  (Mac engine)
// Sift addition: languages[<name>].id = the id stored in files.lang (lower-cased name, spaces -> '-', ID_OVERRIDES).
//
// The important part is the PORTABLE REGEX CONTRACT (see FINDINGS.md "Language recognition"):
// every pattern in the JSON is rewritten into the subset of regex syntax whose behaviour is the same in
// JavaScript (flags "m" + optional "i"/"s", no "u") and Python (re.M | re.A + optional re.I / re.S),
// and is compiled in both engines here at build time.  Anything that cannot be made portable is dropped and reported.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import * as yaml from 'js-yaml';
import hljs from 'highlight.js';
import * as OV from './lang_overrides.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LING = path.join(ROOT, 'tools/linguist');
const PINNED = {
  'languages.yml': 'bd94f41e98cbba24ccd0aa4349fa785a908e0a00dafdca878b14ba3d14f2b0ef',
  'heuristics.yml': 'c86dd93b15b7ce8bbe29a820711a21cbe9db2353742a495e751cc3a5c466f062',
  LICENSE: '7717070c5a8c85440ff2312930bb30dd19002ab5bc235c9800042767f6f5242f',
};
for (const [f, h] of Object.entries(PINNED)) {
  const got = crypto.createHash('sha256').update(fs.readFileSync(path.join(LING, f))).digest('hex');
  if (got !== h) throw new Error(`tools/linguist/${f}: sha256 ${got} != pinned ${h}`);
}
const L = yaml.load(fs.readFileSync(path.join(LING, 'languages.yml'), 'utf8'));
const H = yaml.load(fs.readFileSync(path.join(LING, 'heuristics.yml'), 'utf8'));
const TAG = 'v9.8.2';
// files.lang ids: lower-cased Linguist name with spaces -> '-', except these (docs/SPEC.md §6.10.4)
const ID_OVERRIDES = { 'C++': 'cpp', 'C#': 'csharp', 'F#': 'fsharp', 'Objective-C++': 'objective-cpp' };
const langId = (n) => ID_OVERRIDES[n] ?? n.toLowerCase().replace(/ /g, '-');

const report = { droppedPatterns: [], droppedRules: [], notes: [] };

// ---------------------------------------------------------------------------------------------- portable regex rewriting
const isLetter = (c) => /[A-Za-z]/.test(c);
const swap = (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase());

/** index of the ")" that closes the group whose body starts at `i` (skips escapes and character classes) */
function closeParen(src, i) {
  let depth = 1, inClass = false;
  for (; i < src.length; i++) {
    const c = src[i];
    if (c === '\\') { i++; continue; }
    if (inClass) { if (c === ']') inClass = false; continue; }
    if (c === '[') { inClass = true; if (src[i + 1] === '^') i++; if (src[i + 1] === ']') i++; continue; }
    if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return i;
  }
  throw new Error('unbalanced group');
}

/** paren depth at index i (0 = top level) */
function closeParenDepth(src, end) {
  let depth = 0, inClass = false;
  for (let i = 0; i < end; i++) {
    const c = src[i];
    if (c === '\\') { i++; continue; }
    if (inClass) { if (c === ']') inClass = false; continue; }
    if (c === '[') inClass = true; else if (c === '(') depth++; else if (c === ')') depth--;
  }
  return depth;
}

/** rewrite a fragment so that it matches case-insensitively WITHOUT the i flag (used for Ruby's scoped (?i:...)) */
function expandCI(src) {
  let out = '';
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === '\\') {
      const n = src[i + 1];
      if (n === 'x') { out += src.slice(i, i + 4); i += 3; } else if (n === 'u') { out += src.slice(i, i + 6); i += 5; } else { out += c + n; i++; }
      continue;
    }
    if (c === '[') {
      let j = i + 1, body = '';
      if (src[j] === '^') { body += '^'; j++; }
      let extra = '';
      for (; j < src.length && src[j] !== ']'; j++) {
        const d = src[j];
        if (d === '\\') { body += d + src[j + 1]; j++; continue; }
        if (isLetter(d) && src[j + 1] === '-' && isLetter(src[j + 2] || '')) { body += src.slice(j, j + 3); extra += swap(d) + '-' + swap(src[j + 2]); j += 2; continue; }
        body += d; if (isLetter(d)) extra += swap(d);
      }
      out += '[' + body + extra + ']'; i = j; continue;
    }
    if (c === '(' && src[i + 1] === '?') {            // keep group prefixes like (?: (?= (?! (?<= (?<! untouched
      const m = /^\(\?(?:i:|:|=|!|<=|<!)/.exec(src.slice(i));
      if (!m) throw new Error('unsupported group in (?i:) ' + src.slice(i, i + 6));
      out += m[0] === '(?i:' ? '(?:' : m[0]; i += m[0].length - 1; continue;
    }
    if (c === '{') { const m = /^\{\d*,?\d*\}/.exec(src.slice(i)); if (m) { out += m[0]; i += m[0].length - 1; continue; } }
    out += isLetter(c) ? '[' + c.toLowerCase() + c.toUpperCase() + ']' : c;
  }
  return out;
}

/** Ruby/Oniguruma pattern (as used by Linguist) -> { p, f } portable pattern + flags ("" | "i" | "s" | "is") */
export function portable(ruby) {
  let src = ruby.replace('[\\s&&[^\\r\\n]]', '[ \\t\\f\\v]'), f = '';   // Onigmo class intersection used once in Linguist (.pod)
  const lead = /^\(\?([im]*)(?:-([im]*))?\)/.exec(src);           // leading global flags: (?i) (?im) (?-m)
  if (lead) { if (lead[1].includes('i')) f += 'i'; src = src.slice(lead[0].length); }   // Ruby "m" = dotall; Linguist only uses it on patterns where it does not matter -> ignored
  let out = '';
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === '\\') {
      const n = src[i + 1]; i++;
      if (n === 'A') out += '(?<![\\s\\S])';                       // start of input (we always compile multiline)
      else if (n === 'z') out += '(?![\\s\\S])';                   // end of input
      else if (n === 'Z') out += '(?=\\n?(?![\\s\\S]))';
      else if (n === 'h') out += '[0-9A-Fa-f]';                    // Ruby \h = hex digit
      else if ('aeGKRXpPHNcgk'.includes(n)) throw new Error('unsupported escape \\' + n);
      else out += '\\' + n;
      continue;
    }
    if (c === '[') {                                               // copy a character class verbatim
      let j = i + 1; if (src[j] === '^') j++;
      if (src[j] === ']') throw new Error('"]" first in class is not portable');
      for (; j < src.length && src[j] !== ']'; j++) { if (src[j] === '\\') j++; else if (src[j] === '[') throw new Error('nested/posix class'); }
      out += src.slice(i, j + 1); i = j; continue;
    }
    if (c === '(' && src[i + 1] === '?') {
      if (src.startsWith('(?i)', i)) { if (closeParenDepth(src, i) !== 0) throw new Error('(?i) inside a group'); out += expandCI(src.slice(i + 4)); break; }
      if (src.startsWith('(?i:', i)) { const end = closeParen(src, i + 4); out += '(?:' + expandCI(src.slice(i + 4, end)) + ')'; i = end; continue; }
      const m = /^\(\?(?::|=|!|<=|<!)/.exec(src.slice(i));
      if (!m) throw new Error('unsupported group ' + src.slice(i, i + 6));
      out += m[0]; i += m[0].length - 1; continue;
    }
    if ((c === '+' || c === '*' || c === '?' || c === '}') && src[i + 1] === '+') { out += c; i++; report.notes.push('possessive quantifier made greedy: ' + ruby.slice(0, 60)); continue; }
    if (c === '{' && /^\{,\d/.test(src.slice(i))) throw new Error('{,n} is not portable');
    out += c;
  }
  if (/[^\x00-\x7f]/.test(out)) throw new Error('non-ASCII in pattern');
  new RegExp(out, 'm' + f);                                        // must compile in JS (Python is checked in one batch below)
  return f ? [out, f] : out;                                       // JSON form: "pattern"  or  ["pattern", "i"]
}

// ---------------------------------------------------------------------------------------------- languages
const names = Object.keys(L).filter((n) => !OV.DROP_LANGUAGES.includes(n));
const prio = new Map(OV.PRIORITY.map((n, i) => [n, i]));
for (const n of OV.PRIORITY) if (!L[n]) throw new Error('PRIORITY names unknown language ' + n);
const rank = (n) => (prio.has(n) ? prio.get(n) : 10000 + (L[n].type === 'programming' ? 0 : 1000));

// highlight.js grammar name for the preview pane (so both apps can also agree on highlighting class names)
const hlByAlias = new Map();
for (const n of hljs.listLanguages()) { hlByAlias.set(n, n); for (const a of hljs.getLanguage(n).aliases || []) if (!hlByAlias.has(a)) hlByAlias.set(a, n); }
function hlFor(n) {
  if (n in OV.HL) return OV.HL[n];
  const tries = [n.toLowerCase(), ...(L[n].aliases || []), L[n].ace_mode, ...(L[n].extensions || []).slice(0, 1).map((e) => e.slice(1))];
  for (const t of tries) if (t && hlByAlias.has(t)) return hlByAlias.get(t);
  return undefined;
}
function kindFor(n) {
  if (n in OV.KIND) return OV.KIND[n];
  return { programming: 'code', markup: 'code', data: 'data', prose: 'text' }[L[n].type];
}

const languages = {};
for (const n of names) {
  const e = { type: L[n].type, kind: kindFor(n) };
  if (L[n].group) e.group = L[n].group;
  const hl = hlFor(n); if (hl) e.hl = hl;
  if (L[n].color) e.color = L[n].color;
  languages[n] = e;
}
for (const [n, e] of Object.entries(OV.EXTRA_LANGUAGES)) languages[n] = { type: e.type, kind: e.kind, ...(e.hl ? { hl: e.hl } : {}) };
for (const [n, e] of Object.entries(languages)) e.id = langId(n);

const dropped = (n, ext) => (OV.DROP_EXT[ext] || []).includes(n);
const sortCands = (list, ext) => [...new Set(list)].sort((a, b) => {
  const pa = (L[a]?.extensions || [])[0]?.toLowerCase() === ext ? 0 : 1, pb = (L[b]?.extensions || [])[0]?.toLowerCase() === ext ? 0 : 1;
  return rank(a) - rank(b) || pa - pb || (a < b ? -1 : a > b ? 1 : 0);
});

// extensions: ".ext" -> "Language" (unambiguous)  or  ["Default", "Other", ...] (ambiguous; first = default)
const extMap = {};
for (const n of names) for (const raw of L[n].extensions || []) { const e = raw.toLowerCase(); if (!dropped(n, e)) (extMap[e] ||= []).push(n); }
for (const [n, e] of Object.entries(OV.EXTRA_LANGUAGES)) for (const x of e.extensions || []) (extMap[x] ||= []).unshift(n);
for (const [e, n] of Object.entries(OV.EXTRA_EXT)) (extMap[e] ||= []).push(n);
const extensions = {};
for (const e of Object.keys(extMap).sort()) {
  let c = sortCands(extMap[e], e);
  if (OV.DEFAULT_EXT[e]) { if (!c.includes(OV.DEFAULT_EXT[e])) throw new Error('DEFAULT_EXT ' + e + ' not a candidate'); c = [OV.DEFAULT_EXT[e], ...c.filter((x) => x !== OV.DEFAULT_EXT[e])]; }
  extensions[e] = c.length === 1 ? c[0] : c;
}

// filenames: exact (case-sensitive) basename -> language
const filenames = {};
const fnConflicts = {};
for (const n of names) for (const f of L[n].filenames || []) {
  if (filenames[f] && filenames[f] !== n) { (fnConflicts[f] ||= new Set([filenames[f]])).add(n); if (rank(n) < rank(filenames[f])) filenames[f] = n; } else filenames[f] = n;
}
Object.assign(filenames, OV.EXTRA_FILENAMES);

// interpreters (shebang): name -> language or ordered candidates
const interp = {};
for (const n of names) for (const i of L[n].interpreters || []) (interp[i] ||= []).push(n);
for (const [i, n] of Object.entries(OV.EXTRA_INTERPRETERS)) (interp[i] ||= []).unshift(n);
const interpreters = {};
for (const i of Object.keys(interp).sort()) { const c = sortCands(interp[i], ''); interpreters[i] = c.length === 1 ? c[0] : c; }

// aliases (modelines, and `lang:py` style search): lowercased alias -> language
const aliases = {};
for (const n of Object.keys(languages)) aliases[n.toLowerCase().replace(/ /g, '-')] = n;
for (const n of names) for (const a of L[n].aliases || []) aliases[a.toLowerCase()] ??= n;
for (const n of Object.keys(languages)) aliases[n.toLowerCase()] = n;
Object.assign(aliases, OV.EXTRA_ALIASES);
for (const [n, e] of Object.entries(languages)) aliases[e.id] ??= n;     // lang:cpp, lang:csharp

// ---------------------------------------------------------------------------------------------- heuristics -> rules
const named = {};
function patList(p, where) {                                       // string | string[] -> portable list (alternatives, OR-ed)
  const out = [];
  for (const s of Array.isArray(p) ? p : [p]) {
    try { out.push(portable(s)); } catch (e) { report.droppedPatterns.push(`${where}: ${e.message}: ${s.slice(0, 80)}`); }
  }
  return out;
}
for (const [k, v] of Object.entries(H.named_patterns)) named[k] = patList(v, 'named:' + k);

/** one Linguist rule -> { language, any?: [...], all?: [[...],...], none?: [...] } ; null if it had patterns but none survived */
function convRule(r, where) {
  const out = { language: r.language };
  const all = [], none = [];
  let lost = false;
  const add = (x) => {
    if (x.pattern !== undefined) { const l = patList(x.pattern, where); l.length ? all.push(l) : (lost = true); }
    if (x.named_pattern !== undefined) { const l = named[x.named_pattern]; l && l.length ? all.push(l) : (lost = true); }
    if (x.negative_pattern !== undefined) { const l = patList(x.negative_pattern, where); l.length ? none.push(...l) : (lost = true); }
  };
  add(r);
  for (const x of r.and || []) add(x);
  if (lost) { report.droppedRules.push(`${where} -> ${JSON.stringify(r.language)}`); return null; }
  if (all.length === 1) out.any = all[0]; else if (all.length > 1) out.all = all;
  if (none.length) out.none = none;
  return out;
}

const rules = {};
for (const d of H.disambiguations) {
  if (!d.rules) continue;
  for (const ext of d.extensions) {
    const e = ext.toLowerCase();
    if (OV.RULES[e]) continue;                                     // hand-written block replaces Linguist's
    const list = [];
    for (const r of d.rules) {
      for (const lang of Array.isArray(r.language) ? r.language.slice(0, 1) : [r.language]) {   // Linguist may name several; take the first
        if (!languages[lang] || dropped(lang, e)) continue;
        const c = convRule({ ...r, language: lang }, e);
        if (c) list.push(c);
      }
    }
    if (list.length) rules[e] = list;
  }
}
for (const [e, list] of Object.entries(OV.RULES)) {
  rules[e] = list.map((r) => {
    const o = { language: r.language };
    for (const k of ['any', 'none']) if (r[k]) o[k] = r[k];
    if (r.all) o.all = r.all;
    return o;
  });
}
// hand-written rules appended AFTER Linguist's block (cases Linguist leaves to its Bayesian classifier, which we do not ship)
for (const [e, list] of Object.entries(OV.EXTRA_RULES)) {
  const cur = rules[e] || [];
  const tail = cur.length && cur[cur.length - 1].any === undefined && cur[cur.length - 1].all === undefined && cur[cur.length - 1].none === undefined ? cur.pop() : null;
  rules[e] = [...cur, ...list, ...(tail ? [tail] : [])];
}
// any ambiguous extension that XML also claims: a file that starts with an XML declaration is XML
for (const [e, c] of Object.entries(extensions)) {
  if (!Array.isArray(c) || !c.includes('XML') || c[0] === 'XML') continue;
  if ((rules[e] || []).some((r) => r.language === 'XML')) continue;
  rules[e] = [{ language: 'XML', any: ['(?<![\\s\\S])[ \\t\\n]*<\\?xml[ \\t\\n]'] }, ...(rules[e] || [])];
}
// a rule may only return a language that is a candidate for that extension -> add missing candidates at the end
for (const [e, list] of Object.entries(rules)) {
  const c = Array.isArray(extensions[e]) ? extensions[e] : extensions[e] ? [extensions[e]] : [];
  for (const r of list) { if (!languages[r.language]) throw new Error('rule language unknown: ' + r.language); if (!c.includes(r.language)) c.push(r.language); }
  extensions[e] = c.length === 1 ? c[0] : c;
}

// filenames claimed by two languages: if content rules exist for that name-as-extension (".eslintrc"), let the rules decide
for (const f of Object.keys(fnConflicts)) if (rules[f.toLowerCase()]) delete filenames[f];
report.filenameConflicts = Object.fromEntries(Object.entries(fnConflicts).map(([f, set]) => [f, { claimed_by: [...set], resolved: filenames[f] ?? '(content rules)' }]));

// ---------------------------------------------------------------------------------------------- symbols (hand-written, same contract)
const symbols = {};
for (const [n, list] of Object.entries(OV.SYMBOLS)) {
  if (typeof list === 'string') { symbols[n] = list; continue; }   // "same as <language>"
  if (!languages[n]) throw new Error('SYMBOLS unknown language ' + n);
  symbols[n] = list;
}

const out = {
  schema: 1,
  generated_from: `github-linguist ${TAG} lib/linguist/languages.yml + heuristics.yml (MIT licence, Copyright (c) 2017 GitHub, Inc.) + tools/lang_overrides.mjs`,
  regex_contract: 'Patterns are compiled multiline. JS: new RegExp(p, "m"+flags). Python: re.compile(p, re.M | re.A | flags). Input text is normalised first (see normalize in lang.js / sift_lang.py).',
  head_bytes: 16384,
  modelines: OV.MODELINES,
  shebang: OV.SHEBANG,
  languages, extensions, filenames, filename_patterns: OV.FILENAME_PATTERNS, interpreters, aliases, rules, symbols,
};
for (const k of [...Object.keys(OV.KIND), ...Object.keys(OV.HL), ...Object.values(OV.DEFAULT_EXT), ...OV.FILENAME_PATTERNS.map((x) => x[1]), ...Object.values(OV.EXTRA_FILENAMES), ...Object.values(OV.EXTRA_ALIASES)])
  if (!languages[k]) throw new Error('override names unknown language: ' + k);

// ---------------------------------------------------------------------------------------------- validate every pattern in Python as well
const allPats = [];
const collect = (p) => allPats.push(Array.isArray(p) ? p : [p, '']);
for (const list of Object.values(rules)) for (const r of list) { (r.any || []).forEach(collect); (r.none || []).forEach(collect); (r.all || []).forEach((g) => g.forEach(collect)); }
for (const list of Object.values(symbols)) if (Array.isArray(list)) list.forEach((s) => collect(s[1]));
Object.values(OV.MODELINES).forEach((m) => m.patterns.forEach(collect)); collect(OV.SHEBANG.exec_pattern);
OV.FILENAME_PATTERNS.forEach((x) => collect(x[0]));
for (const [p, f] of allPats) new RegExp(p, 'm' + f);
const PY = process.env.PYTHON || (fs.existsSync(path.join(ROOT, '.venv/bin/python')) ? path.join(ROOT, '.venv/bin/python') : 'python3');
const py = spawnSync(PY, ['-I', '-W', 'error', '-c', `
import json, re, sys
bad = []
for p, f in json.load(sys.stdin):
    fl = re.M | re.A
    if 'i' in f: fl |= re.I
    if 's' in f: fl |= re.S
    try: re.compile(p, fl)
    except Exception as e: bad.append([p, repr(e)])
print(json.dumps(bad))`], { input: JSON.stringify(allPats), encoding: 'utf8' });
if (py.status !== 0) throw new Error('python validation failed: ' + py.stderr);
const bad = JSON.parse(py.stdout);
if (bad.length) { console.error(bad); throw new Error(bad.length + ' patterns do not compile in Python'); }

fs.mkdirSync(path.join(ROOT, 'site/app/shared'), { recursive: true });
const file = path.join(ROOT, 'site/app/shared/languages.json');
fs.writeFileSync(file, JSON.stringify(out));
if (process.argv.includes('--report')) fs.writeFileSync(path.join(ROOT, 'tools/build_languages.report.json'), JSON.stringify(report, null, 1));
const amb = Object.entries(extensions).filter(([, v]) => Array.isArray(v));
console.log(`languages ${Object.keys(languages).length}  extensions ${Object.keys(extensions).length} (ambiguous ${amb.length}, with rules ${Object.keys(rules).length})  filenames ${Object.keys(filenames).length}  interpreters ${Object.keys(interpreters).length}  aliases ${Object.keys(aliases).length}`);
console.log(`patterns ${allPats.length} compiled in JS and Python; dropped patterns ${report.droppedPatterns.length}, dropped rules ${report.droppedRules.length}`);
console.log(`symbols for ${Object.keys(symbols).length} languages; ${file} ${fs.statSync(file).size} bytes`);
if (process.argv.includes('--ambiguous')) for (const [e, v] of amb) console.log(e.padEnd(12), (rules[e] ? 'R' + rules[e].length : '--').padEnd(4), v.join(' | '));
