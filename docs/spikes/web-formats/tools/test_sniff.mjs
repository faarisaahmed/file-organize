// test_sniff.mjs - encoding detection accuracy of site/js/formats/sniff.js vs jschardet on generated files (Node; same V8/ICU tables as Chromium)
import fs from 'node:fs';
import path from 'node:path';
import jschardet from 'jschardet';
import { sniffText, decodeText } from '../site/js/formats/sniff.js';
const S = 'samples', mac = '../formats/samples';
const expect = { 'enc_utf8.txt': 'utf-8', 'enc_utf8_bom.txt': 'utf-8', 'enc_utf16le_bom.txt': 'utf-16le', 'enc_utf16be_nobom.txt': 'utf-16be', 'enc_utf16le_nobom.txt': 'utf-16le',
  'enc_cp1252.txt': 'windows-1252', 'enc_latin1.txt': 'windows-1252', 'enc_macroman.txt': 'macintosh', 'enc_cp1251.txt': 'windows-1251', 'enc_koi8r.txt': 'koi8-r', 'enc_cp1250.txt': 'windows-1250',
  'enc_shiftjis.txt': 'shift_jis', 'enc_eucjp.txt': 'euc-jp', 'enc_gb18030.txt': 'gb18030', 'enc_big5.txt': 'big5', 'enc_euckr.txt': 'euc-kr', 'enc_ascii.txt': 'utf-8' };
const norm = (e) => ({ 'utf-8-sig': 'utf-8', 'utf-16': 'utf-16le', 'utf-16-le': 'utf-16le', 'utf-16-be': 'utf-16be', cp932: 'shift_jis', cp949: 'euc-kr', 'utf-16le': 'utf-16le', 'utf-16be': 'utf-16be', ascii: 'utf-8', 'windows-1252': 'windows-1252', 'iso-8859-1': 'windows-1252', gb2312: 'gb18030', gb18030: 'gb18030', shift_jis: 'shift_jis', 'euc-jp': 'euc-jp', 'euc-kr': 'euc-kr', big5: 'big5', 'koi8-r': 'koi8-r', 'windows-1251': 'windows-1251', 'windows-1250': 'windows-1250', 'utf-8': 'utf-8', maccyrillic: 'x-mac-cyrillic', 'iso-8859-2': 'iso-8859-2', macintosh: 'macintosh' }[String(e).toLowerCase()] || String(e).toLowerCase());
let ok = 0, okJ = 0, n = 0, t1 = 0, t2 = 0;
const files = Object.keys(expect).map((f) => [path.join(S, f), expect[f]]);
if (fs.existsSync(mac)) for (const [f, e] of [['enc_cp1252.txt', 'windows-1252'], ['enc_gb18030.txt', 'gb18030'], ['enc_koi8r.txt', 'koi8-r'], ['enc_latin1.txt', 'windows-1252'], ['enc_macroman.txt', 'macintosh'], ['enc_shiftjis.txt', 'shift_jis'], ['enc_utf16be_nobom.txt', 'utf-16be'], ['enc_utf16le_bom.txt', 'utf-16le'], ['enc_utf8_bom.txt', 'utf-8']]) files.push([path.join(mac, f), e]);
for (const [p, exp] of files) {
  const b = new Uint8Array(fs.readFileSync(p)); n++;
  let t = performance.now(); const r = sniffText(b); t1 += performance.now() - t;
  t = performance.now(); const j = jschardet.detect(Buffer.from(b)); t2 += performance.now() - t;
  const good = r.encoding === exp, goodJ = norm(j.encoding) === exp;
  if (good) ok++; if (goodJ) okJ++;
  console.log(`${good ? 'ok  ' : 'MISS'} ${p.padEnd(42)} expected ${exp.padEnd(13)} sniff=${String(r.encoding).padEnd(13)} conf=${r.confidence.toFixed(2)}  jschardet=${j.encoding}${goodJ ? '' : ' (MISS)'}  | ${decodeText(b, r.encoding || 'utf-8').slice(0, 24).replace(/\n/g, ' ')}`);
}
console.log(`sniff.js ${ok}/${n} in ${t1.toFixed(1)} ms;  jschardet ${okJ}/${n} in ${t2.toFixed(1)} ms`);
for (const f of ['binary_blob.dat', 'photo.png', 'memo.docx', 'app.sqlite', 'mac_macho_binary']) console.log(f, JSON.stringify(sniffText(new Uint8Array(fs.readFileSync(path.join(S, f)).subarray(0, 16384)), true)));
