// test_lang.mjs - accuracy of the JS language detector + JS/Python parity, on three corpora.
//   node tools/test_lang.mjs [--verbose]
//  1. own      : samples_code/            (tools/code_samples.mjs; hand-written by this spike, with expected symbols)
//  2. mac      : ../formats/samples_code/ (the Mac-engine spike's independently written corpus, if present)
//  3. linguist : linguist/repo/samples/   (GitHub Linguist's own test corpus, used for MEASUREMENT only - not redistributed)
// Parity = lang.js and py/sift_lang.py must return byte-identical JSON for every file (detect with content,
// detect by name only, and the symbol list).
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as yaml from 'js-yaml';
import { createDetector } from '../site/js/formats/lang.js';

// PYTHON=/path/to/python3.10 to check parity on the Mac app's interpreter (default: python3 on PATH)
const PY = process.env.PYTHON || 'python3';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const verbose = process.argv.includes('--verbose');
const jsonFile = path.join(ROOT, 'site/shared/languages.json');
const data = JSON.parse(fs.readFileSync(jsonFile, 'utf8'));
const det = createDetector(data);

const items = [];
// 1. own
for (const m of JSON.parse(fs.readFileSync(path.join(ROOT, 'samples_code/manifest.json'), 'utf8')))
  items.push({ corpus: 'own', name: m.name, path: path.join(ROOT, 'samples_code', m.dir, m.name), expected: m.language, expSymbols: m.symbols, symbols: true });
// 2. mac spike corpus (labels live in its code_corpus.py; read them without importing anything else)
const macDir = path.resolve(ROOT, '../formats');
if (fs.existsSync(path.join(macDir, 'experiments/code_corpus.py'))) {
  const r = spawnSync(PY, ['-I', '-c', `
import json, sys, runpy
ns = runpy.run_path(sys.argv[1], run_name="not_main")
print(json.dumps([[n, l, s] for (n, l, s, t) in ns["C"]]))`, path.join(macDir, 'experiments/code_corpus.py')], { encoding: 'utf8' });
  if (r.status === 0) JSON.parse(r.stdout).forEach(([name, lang, syms], i) => {
    const p = path.join(macDir, 'samples_code', String(i).padStart(3, '0'), name);
    if (fs.existsSync(p)) items.push({ corpus: 'mac', name, path: p, expected: lang, expSymbols: syms, symbols: true });
  });
}
// 3. linguist samples: samples/<Language>/<file>  and  samples/<Language>/filenames/<file>
const ls = path.join(ROOT, 'linguist/repo/samples');
const fsName = {};   // samples directory name -> language name (Linguist's fs_name, e.g. "Fstar" -> "F*")
for (const [n, v] of Object.entries(yaml.load(fs.readFileSync(path.join(ROOT, 'linguist/languages.yml'), 'utf8')))) if (v.fs_name) fsName[v.fs_name] = n;
if (fs.existsSync(ls)) for (const dirName of fs.readdirSync(ls)) {
  const lang = fsName[dirName] || dirName;
  const walk = (dir) => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p); else if (e.isFile()) items.push({ corpus: 'linguist', name: e.name, path: p, expected: lang, symbols: true });
  } };
  if (fs.statSync(path.join(ls, dirName)).isDirectory()) walk(path.join(ls, dirName));
}

// ---- JS
const dec = new TextDecoder('utf-8');
let t0 = performance.now();
const js = items.map((it) => {
  const raw = fs.readFileSync(it.path);
  const d = det.detect(it.name, dec.decode(raw.subarray(0, data.head_bytes)));
  return { detect: d, nameOnly: det.detect(it.name, null), symbols: d && it.symbols ? det.symbols(d.language, dec.decode(raw)) : null };
});
const jsMs = performance.now() - t0;

// ---- Python (one process, same files)
t0 = performance.now();
const pyRun = spawnSync(PY, ['-I', path.join(ROOT, 'py/sift_lang.py'), jsonFile], { input: JSON.stringify(items), encoding: 'utf8', maxBuffer: 1 << 30 });
if (pyRun.status !== 0) { console.error(pyRun.stderr); process.exit(1); }
const py = JSON.parse(pyRun.stdout);
const pyMs = performance.now() - t0;

// ---- compare
const stats = {};
let parityFail = 0;
// the Mac spike's table uses a few names that are not Linguist's; these are the same language under another label
const SAME = { JSX: 'JavaScript', Coq: 'Rocq Prover', 'Vim Script': 'Vim script', 'JSON Lines': 'JSON', Fortran: 'Fortran Free Form' };
const same = (exp, got) => exp === got || SAME[exp] === got;
items.forEach((it, i) => {
  const s = (stats[it.corpus] ||= { n: 0, ok: 0, okName: 0, none: 0, bySource: {}, wrong: [], symFiles: 0, symExp: 0, symHit: 0, symTotal: 0 });
  const a = js[i], b = py[i];
  for (const k of ['detect', 'nameOnly', 'symbols']) if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) {
    parityFail++;
    if (parityFail <= 10) console.log(`PARITY MISMATCH ${k} ${it.path}\n  js=${JSON.stringify(a[k])?.slice(0, 300)}\n  py=${JSON.stringify(b[k])?.slice(0, 300)}`);
  }
  s.n++;
  const got = a.detect?.language ?? null;
  if (same(it.expected, got)) { s.ok++; const src = a.detect ? a.detect.source : "none"; s.bySource[src] = (s.bySource[src] || 0) + 1; }
  else { if (got === null) s.none++; s.wrong.push(`${it.name}: expected ${it.expected}, got ${got} (${a.detect?.source})`); }
  if (same(it.expected, a.nameOnly?.language ?? null)) s.okName++;
  if (a.symbols) s.symTotal += a.symbols.length;
  if (it.expSymbols && same(it.expected, got)) {
    s.symFiles++;
    const names = new Set(a.symbols.map((x) => x.name));
    for (const e of it.expSymbols) { s.symExp++; if (names.has(e)) s.symHit++; else if (verbose) console.log(`  symbol miss ${it.name}: ${e}   got ${[...names].join(',')}`); }
  }
});
console.log(`files ${items.length}; JS ${jsMs.toFixed(0)} ms (${(jsMs / items.length).toFixed(3)} ms/file incl. read+symbols); Python ${pyMs.toFixed(0)} ms incl. process start`);
for (const [c, s] of Object.entries(stats)) {
  console.log(`\n[${c}] ${s.ok}/${s.n} = ${(100 * s.ok / s.n).toFixed(1)}% correct with content;  ${s.okName}/${s.n} = ${(100 * s.okName / s.n).toFixed(1)}% by name only;  unrecognised ${s.none}`);
  console.log(`   decided by: ${JSON.stringify(s.bySource)}`);
  if (s.symExp) console.log(`   symbols: ${s.symHit}/${s.symExp} expected names found (${(100 * s.symHit / s.symExp).toFixed(1)}%) in ${s.symFiles} files`);
  console.log(`   symbols extracted in total: ${s.symTotal}`);
  if (verbose || c !== 'linguist') s.wrong.forEach((w) => console.log('   WRONG ' + w));
  else console.log(`   (${s.wrong.length} wrong; --verbose lists them)`);
}
console.log(`\nPARITY: ${parityFail === 0 ? 'IDENTICAL' : parityFail + ' MISMATCHES'} across ${items.length} files x {detect, name-only detect, symbols}`);
fs.writeFileSync(path.join(ROOT, 'tools/test_lang.result.json'), JSON.stringify({ files: items.length, jsMs, pyMs, parityFail, stats: Object.fromEntries(Object.entries(stats).map(([k, v]) => [k, { ...v, wrong: v.wrong }])) }, null, 1));
process.exit(parityFail === 0 ? 0 : 2);
