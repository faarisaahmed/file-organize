// Differential fuzzing of the JS ports against the Python source of truth (docs/SPEC.md §6.8: "Python is the
// source of truth; JS must match"). The committed vectors pin ~2,000 chosen cases; this test throws a few thousand
// seeded random inputs (hostile characters, astral and combining characters, Unicode digits and spaces, quotes,
// operators, field prefixes, dates) at both implementations and requires identical JSON. It needs the project
// virtualenv (.venv, P00) and is skipped without it.
import { ROOT, shared, NOW, HOME, norm } from './_util.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import * as query from '../../../site/app/engine/core/query.js';
import * as dates from '../../../site/app/engine/core/dates.js';
import * as naming from '../../../site/app/engine/core/naming.js';
import * as smarttitle from '../../../site/app/engine/core/smarttitle.js';
import * as identifiers from '../../../site/app/engine/core/identifiers.js';
import * as exclusions from '../../../site/app/engine/core/exclusions.js';
import * as snippet from '../../../site/app/engine/core/snippet.js';
import * as segments from '../../../site/app/engine/core/segments.js';
import * as fuzzy from '../../../site/app/engine/core/fuzzy.js';
import * as rank from '../../../site/app/engine/core/rank.js';
import * as categories from '../../../site/app/engine/core/categories.js';
import * as derive from '../../../site/app/engine/core/derive.js';

const PY = path.join(ROOT, '.venv/bin/python');
const SH = shared();

// Seeded PRNG (mulberry32) so failures reproduce.
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ATOMS = [
  'invoice', 'march', 'Invoice', 'café', 'cafe\u0301', 'straße', 'ΣΟΦΟΣ', 'İstanbul', 'ıi', 'ﬁle', '😀', '𠀀', 'a😀b',
  '"', '""', '"wifi password"', '"open', '*', 'budg*', 'pa*', 'a*', '-', '-draft', 'NOT', 'OR', '|', '||', 'AND', '&&',
  'NEAR', 'NEAR/3', 'NEAR/٣', '(', ')', '((', '))', '~5', '"a b"~3', '"a b"*', 'name:', 'name:x', 'said:"blue drawer"',
  'tag:', 'tag:a,b', 'tag:"x y"', 'tag:c#', 'TAG:Café', 'type:pdf', 'type:photos,docx', 'kind:image', 'kind:nope', 'ext:.jpg,heic',
  'lang:py', 'lang:c++', 'label:Dog', 'in:Taxes', 'in:~/Documents', 'in:/', 'in:"a b"', 'date:2024', 'date:2024-02-30',
  'date:2023..2024', 'date:..2024-05', 'before:٢٠٢٣', 'after:last-week', 'on:today', 'modified:this-year', 'size:>10mb',
  'size:1..5k', 'size:' + '9'.repeat(400), 'size:٣mb', 'size:~3', 'has:speech', 'has:location', 'has:x', 'is:dup', 'is:screenshot',
  'is:missing', 'is:nope', 'last', 'past', 'this', 'week', 'month', 'year', '3', '30', '٣', '²', 'days', 'today', 'yesterday',
  'mar', 'sept', '2024', '1899', '\u00a0', '\u2003', '\u3000', '\u001c', '\u0085', '\ufeff', '\t', '\n', '\x00', '\u201cq\u201d',
  '\u2018s\u2019', "o'neil", 'C:\\Users', 'http://x.y/z', '%_\\', 'SELECT * FROM files;', "'; DROP TABLE x;--", '{name}:',
  'content:deposit', 'sym:main', 'def:init', 'looks:dog', 'meta:Ana', 'heard:x*', 'file:IMG_4821', 'ab', 'x', '_', '__init__',
];

function randomQuery(r) {
  const n = 1 + Math.floor(r() * 7);
  const parts = [];
  for (let i = 0; i < n; i++) parts.push(ATOMS[Math.floor(r() * ATOMS.length)]);
  const seps = [' ', ' ', ' ', '', '  ', '\u00a0', '\t'];
  let q = '';
  parts.forEach((p, i) => { q += (i ? seps[Math.floor(r() * seps.length)] : '') + p; });
  if (r() < 0.2) q += ' ';
  return q;
}

const DATE_ATOMS = ['2023', '2023-05', '2023-5-7', '2023/02/29', '2024-02-29', '٢٠٢٣-٠٥', 'today', 'Yesterday', ' this week ',
  'last_month', 'past-year', '7d', '2 w', 'last-30-days', '0d', '9999y', 'march-2024', 'Sept 2023', 'mar_2199', 'foo-2024',
  '2023-13', '2023-00-10', '1900', '2201', '', '   ', 'x'.repeat(41), 'this\u00a0week', 'last\u2003year', '12 months'];

const NAME_ATOMS = ['IMG_4821.jpg', 'Screenshot 2024-05-01 at 10.00.00.png', 'Untitled 3.docx', 'scan0007.pdf', 'download (2).pdf',
  'final_v2 copy.doc', '..hidden', 'a/b:c\x00d.txt', ' spaced \u00a0 name .txt', '😀'.repeat(130) + '.png', 'é'.repeat(200) + '.ext',
  'Report · 2024.pdf', 'no_ext', '.bashrc', 'a.b.c.d', 'WhatsApp Image 2024-03-03 at 10.11.12.jpeg', '١٢٣٤٥٦٧', 'Document',
  'PHOTO-2024-01-01-10-00-00.jpg', 'GMT20240101-101010_Recording.m4a', 'CleanShot 2024-01-01 at 1.png', 'deadbeef-1234-x',
  'Ünïcödé Fïlé.TXT', 'MiXeD.CaSe.JPG', '\u0130stanbul.txt', 'ΣΟΦΟΣ.txt', 'straße.txt', 'tab\tname.txt', 'new.txt\n'];

function pick(r, arr) { return arr[Math.floor(r() * arr.length)]; }

function buildCases() {
  const r = rng(0x51f7);
  const cases = [];
  for (let i = 0; i < 1500; i++) {
    cases.push({ fn: 'build', q: randomQuery(r), prefixLast: r() < 0.4, naturalDates: r() < 0.85, home: r() < 0.7 ? HOME : null });
  }
  for (const s of DATE_ATOMS) cases.push({ fn: 'parse_period', s });
  for (let i = 0; i < 100; i++) cases.push({ fn: 'parse_period', s: pick(r, DATE_ATOMS) + pick(r, ['', '-', ' ', '_']) + pick(r, DATE_ATOMS) });
  for (const n of NAME_ATOMS) {
    cases.push({ fn: 'sanitize', s: n }, { fn: 'is_junk', s: n }, { fn: 'name_text', s: n }, { fn: 'name_key', s: n },
      { fn: 'split_identifier', s: n }, { fn: 'fold', s: n });
    for (const isDir of [false, true]) cases.push({ fn: 'classify', s: 'a/.ssh/' + n, isDir }, { fn: 'classify', s: 'Library/' + n, isDir });
  }
  for (let i = 0; i < 300; i++) {
    const a = pick(r, NAME_ATOMS), b = randomQuery(r);
    cases.push({ fn: 'damerau', a: a.slice(0, 12), b: b.slice(0, 12) });
    const marked = b.replace(/ /g, () => pick(r, [' ', '\x02', '\x03', ' \x02', '\x03 '])) + pick(r, ['', '\x02', '\x03']);
    cases.push({ fn: 'escape_marked', s: marked }, { fn: 'marks_of', s: marked }, { fn: 'marker_offsets', s: marked },
      { fn: 'trim', s: snippet.escapeMarked(marked.repeat(1 + Math.floor(r() * 20))), n: 5 + Math.floor(r() * 60) });
    cases.push({ fn: 'glob', g: pick(r, ['*.pdf', '**/x', 'a/**', 'A?C', 'Taxes/*', '*.[ch]', 'ü*', ' /a/ ', '**', 'x/**/y']), s: pick(r, ['a/b.pdf', 'x', 'a/x', 'abc', 'taxes/2023/a', 'Ü/v', 'x/1/2/y', 'a.[ch]']) });
    cases.push({ fn: 'expand', tpl: pick(r, ['{yyyy}/{mm}', '{kind}/{ext}', '{dd}.{mm}.{yyyy}', '/x//{yyyy}/', '{nope}/{yyyy}']), ts: Math.floor(r() * 2e9) - 1e8, tz: pick(r, ['Europe/Lisbon', 'America/New_York', 'Asia/Kolkata', 'Pacific/Chatham', '', 'Not/AZone']) });
    cases.push({ fn: 'media_title', kind: pick(r, ['image', 'audio', 'video', 'pdf']), ts: Math.floor(r() * 2e9), dur: pick(r, [null, 0, 0.5, 2.5, 59.5, 60, 89.5, 3599.5, 3600, 7322.4]), cats: pick(r, [0, 1, 16]), forName: r() < 0.5, tz: pick(r, ['Europe/Lisbon', 'Australia/Lord_Howe', '']) });
    cases.push({ fn: 'round6', x: (r() - 0.5) * 10 ** Math.floor(r() * 12 - 4) });
    const big = Array.from({ length: 5 + Math.floor(r() * 120) }, () => pick(r, ['a', ' ', '😀', '𠀀', '\n', 'é', '\x02', '\x03', 'word '])).join('');
    cases.push({ fn: 'window', s: big, n: 3 + Math.floor(r() * 40) }, { fn: 'marks_of', s: big }, { fn: 'marker_offsets', s: big },
      { fn: 'locate_code', s: big });
  }
  // exact ties at 6 dp (dyadic values) and other rounding edge cases
  for (const x of [0.0078125, -0.0078125, 2.5e-7, 0.5, 1.5, 2.5, 0.1234565, 1e-7, 123456.0000005]) cases.push({ fn: 'round6', x });
  for (let i = 0; i < 60; i++) {
    const ocr = randomQuery(r) + ' TOTAL 12,50 ' + pick(r, ['VAT', 'card', 'xtotal', 'tötal', '٣٫٥٠']);
    cases.push({ fn: 'cats', file: { kind: pick(r, ['image', 'pdf', 'audio', 'video']), ext: pick(r, ['png', 'jpg', 'm4a', 'mp4']), name: pick(r, NAME_ATOMS), width: pick(r, [2560, 1170, null]), height: pick(r, [1600, 2532, null]), camera: pick(r, [null, 'iPhone']), taken_at: null, duration: pick(r, [null, 120, 30]), audio_tags: null }, doc: { ocr_len: Math.floor(r() * 400), transcript_words: Math.floor(r() * 40), ocr_text_head: ocr, video_ocr_ratio: r(), has_text_layer: r() < 0.5, speech_done: r() < 0.5 } });
  }
  for (let i = 0; i < 60; i++) {
    const words = () => Array.from({ length: Math.floor(r() * 900) }, () => pick(r, ['Invoice', 'march', '😀', '𠀀x', 'total', '12.50', '\n', 'the', 'quick', 'é', '  ', '.', 'Meeting notes'])).join(' ');
    const kind = pick(r, ['document', 'pdf', 'image', 'audio', 'video', 'code', 'text', 'other']);
    const content = words(), ocr = words(), transcript = words();
    const ocrSegs = [];
    for (let k = 0, at = 0; k < 4; k++) { const len = 5 + Math.floor(r() * 40); ocrSegs.push({ char_start: at, char_end: at + len, t_start: kind === 'video' ? k * 1.5 : null, box: r() < 0.7 ? JSON.stringify([r(), r(), r(), r()]) : null, page: null, line: null, symbol: null }); at += len + 1; }
    cases.push({ fn: 'derive', tz: pick(r, ['Europe/Lisbon', 'Asia/Tokyo', '']),
      file: { name: pick(r, NAME_ATOMS), ext: pick(r, ['pdf', 'png', 'm4a', 'py', '']), kind, mtime: 1.7e9 + Math.floor(r() * 1e7), ctime: r() < 0.5 ? 1.6e9 : null, taken_at: r() < 0.3 ? 1.65e9 : null, duration: pick(r, [null, 75, 1300]), camera: pick(r, [null, 'iPhone 13']), width: 2560, height: 1600, embedded_title: pick(r, [null, '', 'Lease agreement 😀', 'Untitled 3']), lang: kind === 'code' ? 'python' : null },
      doc: { content: r() < 0.8 ? content : '', ocr: r() < 0.6 ? ocr : '', transcript: r() < 0.5 ? transcript : '' },
      segments: { ocr: ocrSegs, symbol: kind === 'code' ? [{ char_start: 3, char_end: 9, line: 2, symbol: 'parse_invoice' }] : [] },
      labels: r() < 0.5 ? [{ label: pick(r, ['dog', 'beach', 'receipt', 'screenshot', 'document']), confidence: r(), source: 'model', dismissed: 0 }] : [] });
  }
  // video_ocr_ratio: random tracked-line intervals (some overlapping, some without t_end)
  for (let i = 0; i < 60; i++) {
    const segs = Array.from({ length: Math.floor(r() * 6) }, () => {
      const a = Math.floor(r() * 1200) / 4;
      return { char_start: 0, char_end: 5, t_start: r() < 0.1 ? null : a, t_end: r() < 0.3 ? null : a + Math.floor(r() * 400) / 4 - 5 };
    });
    cases.push({ fn: 'video_ocr_ratio', file: { kind: pick(r, ['video', 'video', 'image']), duration: pick(r, [null, 0, 45, 300, 5400]) }, segments: { ocr: segs } });
  }
  return cases;
}

const PY_SCRIPT = String.raw`
import json, os, sys, time
os.environ["TZ"] = "Europe/Lisbon"; time.tzset()
sys.path.insert(0, os.path.join(sys.argv[1], "mac"))
from sift.core import query_parser, dates, naming, smarttitle, identifiers, exclusions, snippet, segments, fuzzy, rank, categories, shared
SH = shared.load()
NOW = float(sys.argv[2])
out = []
for c in json.load(sys.stdin):
    fn = c["fn"]
    try:
        if fn == "build":
            v = query_parser.build(c["q"], now=NOW, home=c["home"], natural_dates=c["naturalDates"], prefix_last=c["prefixLast"], shared=SH).to_json()
        elif fn == "parse_period": v = dates.parse_period(c["s"], NOW)
        elif fn == "sanitize": v = naming.sanitize(c["s"])
        elif fn == "is_junk": v = smarttitle.is_junk(c["s"])
        elif fn == "name_text": v = identifiers.name_text(c["s"])
        elif fn == "name_key": v = naming.name_key(c["s"])
        elif fn == "split_identifier": v = identifiers.split_identifier(c["s"])
        elif fn == "fold": v = rank.fold(c["s"])
        elif fn == "classify": v = exclusions.classify(c["s"], c["isDir"], {"atHome": True}, True)
        elif fn == "damerau": v = fuzzy.damerau(c["a"], c["b"], 2)
        elif fn == "escape_marked": v = snippet.escape_marked(c["s"])
        elif fn == "marks_of": v = snippet.marks_of(c["s"])
        elif fn == "marker_offsets": v = segments.marker_offsets(c["s"])
        elif fn == "trim": v = snippet.trim_snippet(c["s"], c["n"])
        elif fn == "glob": v = exclusions.glob_match(c["g"], c["s"])
        elif fn == "expand": v = naming.expand_template(c["tpl"], {"best_date": c["ts"], "kind": "image", "ext": "jpg"}, c["tz"])
        elif fn == "media_title": v = smarttitle.media_title({"kind": c["kind"], "best_date": c["ts"], "duration": c["dur"], "cats": c["cats"], "camera": "Cam"}, c["tz"], c["forName"])
        elif fn == "round6": v = round(c["x"], 6)
        elif fn == "cats": v = categories.compute_cats(c["file"], [], c["doc"], SH)
        elif fn == "window": v = snippet._window_around(c["s"], c["n"])
        elif fn == "derive":
            from sift.core import derive as _derive
            v = _derive.derive(c["file"], c["doc"], c["segments"], c["labels"], SH, c["tz"])
        elif fn == "video_ocr_ratio":
            from sift.core import derive as _derive
            v = _derive.video_ocr_ratio(c["file"], c["segments"], SH)
        elif fn == "locate_code": v = segments.locate(c["s"], "content", [], "code")
        else: v = {"unknown": fn}
    except Exception as e:
        v = {"error": type(e).__name__}
    out.append(v)
json.dump(out, sys.stdout, default=lambda o: sorted(o) if isinstance(o, (set, frozenset)) else list(o))
`;

function runJs(c) {
  switch (c.fn) {
    case 'build': return query.build(c.q, { now: NOW, home: c.home, naturalDates: c.naturalDates, prefixLast: c.prefixLast, shared: SH }).toJSON();
    case 'parse_period': return dates.parsePeriod(c.s, NOW);
    case 'sanitize': return naming.sanitize(c.s);
    case 'is_junk': return smarttitle.isJunk(c.s);
    case 'name_text': return identifiers.nameText(c.s);
    case 'name_key': return naming.nameKey(c.s);
    case 'split_identifier': return identifiers.splitIdentifier(c.s);
    case 'fold': return rank.fold(c.s);
    case 'classify': return exclusions.classify(c.s, c.isDir, { atHome: true }, true);
    case 'damerau': return fuzzy.damerau(c.a, c.b, 2);
    case 'escape_marked': return snippet.escapeMarked(c.s);
    case 'marks_of': return snippet.marksOf(c.s);
    case 'marker_offsets': return segments.markerOffsets(c.s);
    case 'trim': return snippet.trimSnippet(c.s, c.n);
    case 'glob': return exclusions.globMatch(c.g, c.s);
    case 'expand': return naming.expandTemplate(c.tpl, { best_date: c.ts, kind: 'image', ext: 'jpg' }, c.tz);
    case 'media_title': return smarttitle.mediaTitle({ kind: c.kind, best_date: c.ts, duration: c.dur, cats: c.cats, camera: 'Cam' }, c.tz, c.forName);
    case 'round6': return identifiers.pyRound(c.x, 6);
    case 'cats': return categories.computeCats(c.file, [], c.doc, SH);
    case 'window': return snippet.windowAround(c.s, c.n);
    case 'derive': return derive.derive(structuredClone(c.file), c.doc, c.segments, c.labels, SH, c.tz);
    case 'video_ocr_ratio': return derive.videoOcrRatio(c.file, c.segments, SH);
    case 'locate_code': return segments.locate(c.s, 'content', [], 'code');
    default: throw new Error(c.fn);
  }
}

test('JS ports equal the Python core on seeded random inputs', { skip: !existsSync(PY) && 'no .venv (P00)' }, () => {
  const cases = buildCases();
  const r = spawnSync(PY, ['-I', '-c', PY_SCRIPT, ROOT, String(NOW)], { input: JSON.stringify(cases), maxBuffer: 1 << 28, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const want = JSON.parse(r.stdout);
  assert.equal(want.length, cases.length);
  const bad = [];
  cases.forEach((c, i) => {
    if (want[i] && typeof want[i] === 'object' && want[i].error) { bad.push({ c, py: want[i] }); return; }
    const got = norm(runJs(c));
    try {
      assert.deepEqual(got, want[i]);
    } catch {
      bad.push({ c, js: got, py: want[i] });
    }
  });
  assert.deepEqual(bad.slice(0, 5), [], `${bad.length} of ${cases.length} differ`);
});
