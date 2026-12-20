// Dev-time vendoring: copy the prebuilt ESM/WASM files out of node_modules into site/vendor/.
// Nothing is bundled or transpiled; the app's own code imports these by relative URL.
//   npm install   (see package.json for exact versions)   &&   node tools/vendor.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
const nm = path.join(here, '..', 'node_modules');
const out = path.join(here, '..', 'site', 'vendor');
const cp = (from, to) => { fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(from, to); console.log((fs.statSync(to).size / 1024).toFixed(0).padStart(7) + ' KB  ' + path.relative(path.join(here, '..'), to)); };

// --- official SQLite WASM build (@sqlite.org/sqlite-wasm). All 4 files must sit in ONE directory:
// the .mjs finds sqlite3.wasm and the OPFS proxy via new URL(..., import.meta.url).
const sq = path.join(nm, '@sqlite.org', 'sqlite-wasm', 'dist');
for (const f of fs.readdirSync(sq)) {
  if (f.startsWith('sqlite3-bundler-friendly-') || f === 'sqlite3.wasm' || f === 'sqlite3-opfs-async-proxy.js') {
    cp(path.join(sq, f), path.join(out, 'sqlite', f));
    // The package's index.mjs also pulls in the deprecated worker1-promiser; we only need the init function,
    // so write a 1-line stable entry point (the real file name carries a content hash that changes per release).
    if (f.startsWith('sqlite3-bundler-friendly-')) fs.writeFileSync(path.join(out, 'sqlite', 'sqlite3.mjs'), `export { t as default } from './${f}';\n`);
  }
}
// --- wa-sqlite (comparison only)
const wa = path.join(nm, 'wa-sqlite');
if (fs.existsSync(wa)) {
  for (const f of ['dist/wa-sqlite.mjs', 'dist/wa-sqlite.wasm', 'dist/wa-sqlite-async.mjs', 'dist/wa-sqlite-async.wasm', 'src/sqlite-api.js', 'src/sqlite-constants.js', 'src/VFS.js',
    'src/examples/IDBBatchAtomicVFS.js', 'src/examples/IDBContext.js', 'src/examples/WebLocks.js', 'src/examples/AccessHandlePoolVFS.js', 'src/examples/OriginPrivateFileSystemVFS.js'])
    if (fs.existsSync(path.join(wa, f))) cp(path.join(wa, f), path.join(out, 'wa-sqlite', f));
}
// --- Pyodide (comparison only, NOT recommended). In pyodide@314.x the sqlite3 module (SQLite 3.39.0, FTS5+trigram) is inside python_stdlib.zip, so no extra wheel is needed.
const py = path.join(nm, 'pyodide');
if (fs.existsSync(py)) for (const f of ['pyodide.mjs', 'pyodide.asm.mjs', 'pyodide.asm.wasm', 'python_stdlib.zip', 'pyodide-lock.json']) cp(path.join(py, f), path.join(out, 'pyodide', f));
