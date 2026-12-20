// coverage.mjs - writes results/coverage.md: every extraction method (extract.js METHODS), the extensions it covers,
// and which generated sample files exercised it, with pass/fail per browser from results/<browser>.json.
//   node tools/coverage.mjs        (run tools/run_demo.mjs first)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { METHODS } from '../site/js/formats/extract.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const runs = [['Chromium', 'chromium.json'], ['WebKit', 'webkit-noroute.json'], ['Firefox', 'firefox.json']]
  .map(([n, f]) => { try { return [n, JSON.parse(fs.readFileSync(path.join(ROOT, 'results', f)))]; } catch { return null; } }).filter(Boolean);
const rows = ['| method | extensions | how | samples (all browsers) |', '|---|---|---|---|'];
const extra = { ...METHODS, error: ['-', 'encrypted / corrupt files: extract() returns {error}, never throws'] };
for (const [method, [exts, how]] of Object.entries(extra)) {
  const files = new Map();
  for (const [b, R] of runs) for (const s of R.samples || []) if (s.method === method) { const e = files.get(s.file) || []; e.push(s.pass ? '' : `FAIL(${b})`); files.set(s.file, e); }
  const cell = [...files].map(([f, e]) => f + e.filter(Boolean).map((x) => ' ' + x).join('')).join(', ') || '(no sample)';
  rows.push(`| ${method} | ${exts} | ${how.replace(/\|/g, '/')} | ${cell} |`);
}
const summary = runs.map(([b, R]) => `${b} ${R.browser?.version}: ${(R.samples || []).filter((s) => s.pass).length}/${(R.samples || []).length} samples pass`).join('; ');
fs.writeFileSync(path.join(ROOT, 'results', 'coverage.md'), `${summary}\n\n${rows.join('\n')}\n`);
console.log(summary);
