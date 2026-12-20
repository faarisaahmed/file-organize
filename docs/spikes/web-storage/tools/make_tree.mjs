// Generate a directory tree of small files for the traversal benchmark.
//   node tools/make_tree.mjs <dir> [files=20000]      (3 levels: 20 x 10 folders, files spread evenly)
import fs from 'node:fs'; import path from 'node:path';
const [dir, nArg = '20000'] = process.argv.slice(2); const n = Number(nArg);
fs.rmSync(dir, { recursive: true, force: true });
const exts = ['txt', 'md', 'py', 'js', 'json', 'csv', 'html'];
let made = 0; const perDir = Math.ceil(n / 200);
for (let a = 0; a < 20 && made < n; a++) for (let b = 0; b < 10 && made < n; b++) {
  const d = path.join(dir, `area-${String(a).padStart(2, '0')}`, `project-${b}`, 'notes'); fs.mkdirSync(d, { recursive: true });
  for (let i = 0; i < perDir && made < n; i++, made++) fs.writeFileSync(path.join(d, `file-${made}.${exts[made % exts.length]}`), `Sift test file ${made}\n` + 'lorem ipsum dolor sit amet '.repeat(1 + (made % 40)));
}
console.log(made, 'files in', dir);
