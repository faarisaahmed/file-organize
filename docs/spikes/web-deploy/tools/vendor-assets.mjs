// Deploy-time vendoring of large assets (models, big WASM) so they never have to be committed to git.
//
//   node tools/vendor-assets.mjs <lockfile> <destRoot> [--cache <dir>]
//
// The lock file pins every asset by URL *and* SHA-256, so the build is reproducible and a
// compromised/changed upstream fails the build instead of shipping:
//   [{ "dest": "app/models/whisper-tiny/encoder.onnx",
//      "url":  "https://huggingface.co/<org>/<repo>/resolve/<40-hex commit>/onnx/encoder_model_quantized.onnx",
//      "sha256": "...", "bytes": 12345 }]
// Third-party hosts are contacted ONLY here, in CI, never from the running app.
// `generate:<bytes>:<seed>` is a spike-only pseudo URL that fabricates a deterministic binary
// so the demo runs without the network.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const [lockFile, destRoot, ...rest] = process.argv.slice(2);
const cacheDir = rest[0] === '--cache' ? path.resolve(rest[1]) : null;
const lock = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
const PAGES_SITE_LIMIT = 1024 ** 3, GIT_FILE_LIMIT = 100 * 1024 ** 2;

const sha256File = async (f) => { const h = crypto.createHash('sha256'); await pipeline(fs.createReadStream(f), h); return h.digest('hex'); };

function* generate(bytes, seed) {          // deterministic filler (spike only)
  let block = crypto.createHash('sha256').update(seed).digest(), left = bytes;
  while (left > 0) { const chunk = block.subarray(0, Math.min(32, left)); left -= chunk.length; yield chunk; block = crypto.createHash('sha256').update(block).digest(); }
}

let total = 0;
for (const a of lock) {
  const dest = path.join(destRoot, a.dest);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const cached = cacheDir && path.join(cacheDir, a.sha256);
  if (cached && fs.existsSync(cached)) fs.copyFileSync(cached, dest);          // actions/cache hit
  else if (a.url.startsWith('generate:')) {
    const [, bytes, seed] = a.url.split(':');
    await pipeline(Readable.from(generate(Number(bytes), seed)), fs.createWriteStream(dest));
  } else {
    const res = await fetch(a.url, { redirect: 'follow' });
    if (!res.ok) throw new Error(`${a.url}: HTTP ${res.status}`);
    await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(dest));
  }
  const got = await sha256File(dest), bytes = fs.statSync(dest).size;
  if (a.sha256 && got !== a.sha256) { fs.rmSync(dest); throw new Error(`${a.dest}: sha256 ${got} != pinned ${a.sha256}`); }
  if (!a.sha256) console.log(`  (unpinned) "sha256": "${got}", "bytes": ${bytes}`);
  if (bytes > GIT_FILE_LIMIT) console.warn(`  note: ${a.dest} is ${(bytes / 1048576).toFixed(0)} MB (> 100 MB: fine in a Pages artifact, impossible to commit to git)`);
  if (cached && !fs.existsSync(cached)) { fs.mkdirSync(cacheDir, { recursive: true }); fs.copyFileSync(dest, cached); }
  total += bytes;
  console.log(`vendored ${a.dest}  ${(bytes / 1048576).toFixed(2)} MB`);
}
console.log(`total vendored: ${(total / 1048576).toFixed(2)} MB`);
if (total > PAGES_SITE_LIMIT * 0.9) throw new Error('vendored assets alone exceed 90% of the 1 GB Pages site limit');
