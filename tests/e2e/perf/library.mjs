// Synthetic library for the CI perf job (docs/V2-PLAN.md §6, §11.3 W2-SPEED). Owner: W2-SPEED.
//
//   generate(dir, n, {seed}) -> {files, bytes, byKind, marker}
// Writes `n` files under `dir`, the same bytes for the same (n, seed): code in five languages, notes, CSV and JSON,
// small PDFs with a text layer, PNG screenshots with drawn text (OCR work, at most PNG_MAX), a few WAV clips and a few
// large files of equal size (full SHA-256 work). No dependency, no network, invented words only.
// Every file's text holds words of WORDS, so prefix searches always find something; `marker` is a word of one file only.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export const PNG_MAX = 240;
export const PDF_MAX = 2500;
export const MARKER = 'zanzibarquark';
export const WORDS = ('invoice budget meeting harbour lighthouse garden recipe tomato quarterly report travel ticket passport mountain '
  + 'river bridge station library archive contract signature delivery warehouse shipment customer account balance transfer receipt '
  + 'kitchen furniture painting camera battery charger network server database backup restore password schedule calendar reminder '
  + 'birthday holiday insurance mortgage electricity heating plumbing engineer architect designer manager student teacher lecture '
  + 'chemistry physics biology history geography language grammar spelling dictionary novel poetry theatre concert festival museum '
  + 'orchestra guitar violin piano drummer singer album playlist podcast interview newspaper magazine article editor publisher '
  + 'printer scanner monitor keyboard speaker microphone telescope satellite rocket planet asteroid comet eclipse horizon glacier '
  + 'volcano earthquake hurricane rainfall drought harvest orchard vineyard bakery butcher grocery pharmacy hospital surgery').split(' ');

/** mulberry32: small, seeded, good enough for test data. */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (const b of buf) c = crcTable[(c ^ b) & 255] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

// 5x7 capitals, digits and a space: one number per row, 5 bits
const GLYPHS = { ' ': [0, 0, 0, 0, 0, 0, 0], A: [14, 17, 17, 31, 17, 17, 17], B: [30, 17, 17, 30, 17, 17, 30], C: [14, 17, 16, 16, 16, 17, 14],
  D: [30, 17, 17, 17, 17, 17, 30], E: [31, 16, 16, 30, 16, 16, 31], F: [31, 16, 16, 30, 16, 16, 16], G: [14, 17, 16, 23, 17, 17, 15],
  H: [17, 17, 17, 31, 17, 17, 17], I: [14, 4, 4, 4, 4, 4, 14], J: [7, 2, 2, 2, 2, 18, 12], K: [17, 18, 20, 24, 20, 18, 17],
  L: [16, 16, 16, 16, 16, 16, 31], M: [17, 27, 21, 21, 17, 17, 17], N: [17, 17, 25, 21, 19, 17, 17], O: [14, 17, 17, 17, 17, 17, 14],
  P: [30, 17, 17, 30, 16, 16, 16], Q: [14, 17, 17, 17, 21, 18, 13], R: [30, 17, 17, 30, 20, 18, 17], S: [15, 16, 16, 14, 1, 1, 30],
  T: [31, 4, 4, 4, 4, 4, 4], U: [17, 17, 17, 17, 17, 17, 14], V: [17, 17, 17, 17, 17, 10, 4], W: [17, 17, 17, 21, 21, 21, 10],
  X: [17, 17, 10, 4, 10, 17, 17], Y: [17, 17, 17, 10, 4, 4, 4], Z: [31, 1, 2, 4, 8, 16, 31] };

/** A white greyscale PNG with `lines` drawn in black, `scale` px per dot. */
export function textPng(lines, { width = 900, height = 420, scale = 4 } = {}) {
  const raw = Buffer.alloc((width + 1) * height, 255);
  for (let y = 0; y < height; y++) raw[y * (width + 1)] = 0;                       // filter byte
  lines.forEach((line, li) => {
    const y0 = 24 + li * 13 * scale;
    [...line.toUpperCase()].forEach((ch, ci) => {
      const g = GLYPHS[ch] || GLYPHS[' '];
      const x0 = 24 + ci * 6 * scale;
      for (let r = 0; r < 7; r++) for (let c = 0; c < 5; c++) {
        if (!(g[r] & (16 >> c))) continue;
        for (let y = y0 + r * scale; y < y0 + (r + 1) * scale && y < height; y++) {
          for (let x = x0 + c * scale; x < x0 + (c + 1) * scale && x < width; x++) raw[y * (width + 1) + 1 + x] = 0;
        }
      }
    });
  });
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 0;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 6 })), chunk('IEND', Buffer.alloc(0))]);
}

/** A PDF 1.4 with a text layer: one array of lines per page. */
export function textPdf(pages) {
  const objs = [];
  const kids = pages.map((_, i) => `${4 + i * 2} 0 R`).join(' ');
  objs.push('<< /Type /Catalog /Pages 2 0 R >>', `<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  pages.forEach((lines, i) => {
    const s = `BT /F1 12 Tf 72 740 Td 16 TL\n${lines.map((l) => `(${l.replace(/[()\\]/g, '')}) Tj T*`).join('\n')}\nET`;
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${5 + i * 2} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`,
      `<< /Length ${s.length} >>\nstream\n${s}\nendstream`);
  });
  let out = '%PDF-1.4\n';
  const at = [];
  objs.forEach((o, i) => { at.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${at.map((p) => `${String(p).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

/** 16-bit mono PCM WAV of a tone. */
export function toneWav(seconds, hz, rate = 16000) {
  const n = Math.round(seconds * rate);
  const b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * hz * i) / rate)), 44 + i * 2);
  return b;
}

export function generate(dir, n, { seed = 20260101, hashMb = 24, hashFiles = 4 } = {}) {
  const r = rng(seed);
  const pick = (a) => a[Math.floor(r() * a.length)];
  const word = () => pick(WORDS);
  const words = (k) => Array.from({ length: k }, word).join(' ');
  const cap = (s) => s[0].toUpperCase() + s.slice(1);
  const byKind = {};
  let bytes = 0;
  let count = 0;
  const made = new Set();
  function put(kind, rel, body) {
    const p = path.join(dir, rel);
    const d = path.dirname(p);
    if (!made.has(d)) { mkdirSync(d, { recursive: true }); made.add(d); }
    writeFileSync(p, body);
    byKind[kind] = (byKind[kind] || 0) + 1;
    bytes += body.length;
    count++;
  }
  const code = {
    py: (f) => `"""${words(8)}"""\nimport os\n\n${Array.from({ length: f }, () => { const a = word(); const b = word(); return `def ${a}_${b}(${a}, limit=${Math.floor(r() * 90)}):\n    # ${words(9)}\n    total = sum(x for x in ${a} if x > limit)\n    return {"${b}": total}\n`; }).join('\n')}`,
    js: (f) => `// ${words(8)}\n${Array.from({ length: f }, () => { const a = word(); const b = cap(word()); return `export function ${a}${b}(${a}, options = {}) {\n  // ${words(9)}\n  return ${a}.filter((x) => x.${b.toLowerCase()} > ${Math.floor(r() * 90)});\n}\n`; }).join('\n')}`,
    go: (f) => `package ${word()}\n\nimport "fmt"\n\n${Array.from({ length: f }, () => { const a = cap(word()); const b = word(); return `// ${a} ${words(8)}\nfunc ${a}(${b} []int) int {\n\tfmt.Println("${words(4)}")\n\treturn len(${b})\n}\n`; }).join('\n')}`,
    java: (f) => `package app;\n\n/** ${words(8)} */\npublic class ${cap(word())} {\n${Array.from({ length: f }, () => { const a = word(); const b = cap(word()); return `  // ${words(8)}\n  public int ${a}${b}(int ${a}) {\n    return ${a} * ${Math.floor(r() * 90)};\n  }\n`; }).join('\n')}}\n`,
    rs: (f) => `//! ${words(8)}\n${Array.from({ length: f }, () => { const a = word(); const b = word(); return `/// ${words(8)}\npub fn ${a}_${b}(${a}: &[u32]) -> usize {\n    ${a}.len() + ${Math.floor(r() * 90)}\n}\n`; }).join('\n')}`,
  };
  const langs = Object.keys(code);
  // a long tail of sizes, like a real folder: most files are a few KB, a few are hundreds
  const scale = () => { const x = r(); return x < 0.9 ? 3 + Math.floor(r() * 12) : x < 0.99 ? 30 + Math.floor(r() * 60) : 300 + Math.floor(r() * 500); };

  const nPng = Math.min(PNG_MAX, Math.floor(n * 0.02));
  const nPdf = Math.min(PDF_MAX, Math.floor(n * 0.06));
  const nWav = Math.min(12, Math.floor(n * 0.002));
  const nBig = n >= 1000 ? hashFiles : 0;
  const nText = Math.floor(n * 0.36);
  const nCode = n - nPng - nPdf - nWav - nBig - nText;

  for (let i = 0; i < nCode; i++) { const l = pick(langs); put('code', `Code/${pick(WORDS)}-${i % 90}/${word()}_${i}.${l}`, code[l](scale())); }
  for (let i = 0; i < nText; i++) {
    const k = i % 10;
    const lines = Array.from({ length: scale() }, () => `${cap(words(6 + Math.floor(r() * 9)))}.`);
    if (i === 0) lines.push(`Only here: ${MARKER}.`);
    if (k < 5) put('text', `Notes/${2015 + (i % 12)}/${word()} ${word()} ${i}.md`, `# ${cap(words(4))}\n\n${lines.join('\n\n')}\n`);
    else if (k < 8) put('text', `Notes/plain/${i % 60}/${word()}-${i}.txt`, lines.join('\n') + '\n');
    else if (k < 9) put('data', `Data/${i % 40}/${word()}-${i}.csv`, `name,item,amount\n${lines.map((l) => `${l.split(' ').slice(0, 2).join(' ')},${word()},${Math.floor(r() * 9000)}`).join('\n')}\n`);
    else put('data', `Data/${i % 40}/${word()}-${i}.json`, JSON.stringify({ title: words(4), items: lines.map((l) => ({ note: l, n: Math.floor(r() * 9000) })) }, null, 1));
  }
  for (let i = 0; i < nPdf; i++) {
    const pages = Array.from({ length: 1 + Math.floor(r() * 5) }, () => Array.from({ length: 28 }, () => words(9)));
    put('pdf', `Papers/${i % 50}/${word()} ${word()} ${i}.pdf`, textPdf(pages));
  }
  for (let i = 0; i < nPng; i++) put('image', `Pictures/${i % 12}/Screenshot ${i}.png`, textPng(Array.from({ length: 7 }, () => words(4).slice(0, 34))));
  for (let i = 0; i < nWav; i++) put('audio', `Audio/memo ${i}.wav`, toneWav(4 + i, 220 + i * 20));
  for (let i = 0; i < nBig; i++) {
    const big = Buffer.alloc(hashMb * 1024 * 1024);
    const block = Buffer.from(Array.from({ length: 4096 }, () => Math.floor(r() * 256)));
    for (let o = 0; o < big.length; o += block.length) block.copy(big, o);
    big.writeUInt32LE(i, 0);
    put('large', `Backups/disk ${i}.bin`, big);
  }
  return { files: count, bytes, byKind, marker: MARKER };
}
