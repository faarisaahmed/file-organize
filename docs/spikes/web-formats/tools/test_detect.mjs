// test_detect.mjs - kind/mime detection over samples/ (expected kinds from manifest.json), compared with
//   (a) the `file-type` npm package (magic only)   (b) the Mac-engine spike's sift_detect.py, when its venv is present.
// Runs in Node (Blob/TextDecoder are the same Web APIs); the browser run is in run_demo.mjs.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileTypeFromBuffer } from 'file-type';
import { createDetector } from '../site/js/formats/lang.js';
import { createFileDetector } from '../site/js/formats/detect.js';

const lang = createDetector(JSON.parse(fs.readFileSync('site/shared/languages.json', 'utf8')));
const fd = createFileDetector(lang);
const manifest = JSON.parse(fs.readFileSync('samples/manifest.json', 'utf8'));
let ok = 0, ftKnown = 0, ftAgree = 0, t = 0; const rows = [];
for (const m of manifest) {
  const p = path.join('samples', m.file), blob = await fs.openAsBlob(p);
  const t0 = performance.now(); const d = await fd.detect(blob, m.file); t += performance.now() - t0;
  const ft = await fileTypeFromBuffer(new Uint8Array(fs.readFileSync(p).subarray(0, 65536))).catch(() => null);
  if (d.kind === m.kind) ok++; else console.log(`KIND MISS ${m.file}: expected ${m.kind}, got ${d.kind} (${d.mime})`);
  if (m.language && d.language !== m.language) console.log(`LANG MISS ${m.file}: expected ${m.language}, got ${d.language}`);
  if (ft) { ftKnown++; if (ft.mime === d.mime || ft.ext === (d.magicExt || d.ext).slice(1)) ftAgree++; else rows.push(`  file-type differs ${m.file}: file-type=${ft.mime} ours=${d.mime}`); }
  m._d = d;
}
console.log(`detect: ${ok}/${manifest.length} kinds correct, ${(t / manifest.length).toFixed(2)} ms/file (Node, incl. slices)`);
console.log(`file-type recognised ${ftKnown}/${manifest.length} files (it has no answer for text formats); agrees with ours on ${ftAgree}/${ftKnown}`); rows.forEach((r) => console.log(r));

// parity with the Mac spike's Python detector on the same files
const mac = path.resolve('../formats');
if (fs.existsSync(path.join(mac, '.venv/bin/python'))) {
  const r = spawnSync(path.join(mac, '.venv/bin/python'), ['-c', `
import sys, json, os
sys.path.insert(0, ${JSON.stringify(mac)})
import sift_detect
out = {}
for f in json.load(sys.stdin):
    try:
        d = sift_detect.detect(os.path.join(${JSON.stringify(path.resolve('samples'))}, f))
        out[f] = {"kind": d.kind, "mime": getattr(d, "mime", None), "language": getattr(d, "language", None)}
    except Exception as e:
        out[f] = {"error": repr(e)}
print(json.dumps(out))`], { input: JSON.stringify(manifest.map((m) => m.file)), encoding: 'utf8' });
  if (r.status === 0) {
    const py = JSON.parse(r.stdout); let same = 0, n = 0;
    for (const m of manifest) { const a = py[m.file]; if (!a || a.error) { console.log('  mac detect error', m.file, a?.error); continue; } n++; if (a.kind === m._d.kind) same++; else console.log(`  kind differs from Mac spike: ${m.file}: mac=${a.kind} web=${m._d.kind} (expected ${m.kind})`); }
    console.log(`same kind as the Mac spike's sift_detect.py: ${same}/${n}`);
  } else console.log('mac sift_detect not runnable:', r.stderr.slice(-300));
}
