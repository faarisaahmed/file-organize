// Pure parts of the inspector and Quick Look (docs/V2-PLAN.md §3.5.8, §3.5.9). Owner: W2-PREVIEW.
import test from 'node:test';
import assert from 'node:assert/strict';
import { moduleFor, opensInTab, openLabel, factPairs, summarise, splitTags, whyMatches, queryOf, tidyMatches, wordRanges } from '../../../site/app/ui/views/preview/_inspector.js';
import { hitTimes, firstHitT } from '../../../site/app/ui/views/preview/_media.js';
import { marksByPage, joins, union } from '../../../site/app/ui/views/preview/pdf.js';
import { pageText, locate, pieceBox, wordBoxes } from '../../../site/app/ui/views/preview/_pdfboxes.js';
import { stageSize, neighbour } from '../../../site/app/ui/views/quicklook.js';
import { openRule } from '../../../site/app/engine/web/web-engine.js';
import * as fmt from '../../../site/app/ui/format.js';
import { cueTime } from '../../../site/app/ui/views/preview/video.js';
import { slidesOf } from '../../../site/app/ui/views/preview/doc.js';
import { readableQuery } from '../../../site/app/ui/views/suggest.js';

test('Open or Download: the label agrees with the engine\'s open rule (openRule) for every kind of file', () => {
  const cases = [['jpg', 'image'], ['png', 'image'], ['gif', 'image'], ['webp', 'image'], ['avif', 'image'], ['bmp', 'image'], ['ico', 'image'],
    ['heic', 'image', 'image/heic'], ['svg', 'image', 'image/svg+xml'], ['svgz', 'image'], ['tif', 'image', 'image/tiff'], ['pdf', 'pdf'], ['txt', 'text'],
    ['txt', 'other'], ['md', 'text', 'text/markdown'], ['md', 'text', 'text/plain'], ['html', 'code', 'text/html'], ['py', 'code'], ['mp3', 'audio'], ['m4a', 'audio'],
    ['wav', 'audio', 'audio/wav'], ['mov', 'video'], ['mkv', 'video', 'video/x-matroska'], ['mkv', 'video'], ['webm', 'video'], ['docx', 'document'],
    ['zip', 'archive', 'application/zip'], ['', 'other'], ['jpg', 'image', 'application/octet-stream'], ['png', 'image', 'image/png; charset=binary']];
  for (const [ext, kind, mime] of cases) {
    const f = { ext, kind, mime };
    assert.equal(opensInTab(f), openRule(f).mode === 'tab', JSON.stringify(f));
  }
  assert.equal(openLabel({ ext: 'docx', kind: 'document' }, {}).label, 'Download');
  assert.match(openLabel({ ext: 'pdf', kind: 'pdf' }, {}).title, /copy in a new tab/);
  assert.equal(openLabel({ ext: 'docx', kind: 'document' }, { openWithDefaultApp: true }).label, 'Open');
});

test('module per file: media always, documents only with text', () => {
  assert.equal(moduleFor({ kind: 'video' }), 'video');
  assert.equal(moduleFor({ kind: 'pdf', pages: 2 }), 'pdf');
  assert.equal(moduleFor({ kind: 'pdf' }), 'other');
  assert.equal(moduleFor({ kind: 'code', textStats: { content: 4 } }), 'code');
  assert.equal(moduleFor({ kind: 'code' }), 'other');
});

test('facts: pairs in order, weak labels left out, no coordinates', () => {
  const f = { kind: 'image', width: 4032, height: 3024, camera: 'Cam', gps: true, size: 1000, labels: [{ label: 'dog', confidence: 0.9 }, { label: 'cat', confidence: 0.2 }] };
  const p = factPairs(f, { fmt });
  assert.deepEqual(p.map((x) => x[0]), ['Looks like', 'Dimensions', 'Camera', 'Location', 'Size']);
  assert.equal(p[0][1], 'dog');
  assert.equal(p[1][1], '4032 × 3024');
  assert.equal(factPairs({ kind: 'presentation', pages: 12 }, { fmt })[0][0], 'Slides');
});

test('selection summary and tags: common on all, partial with counts', () => {
  const files = [{ kind: 'document', size: 1000, tags: ['a', 'b'] }, { kind: 'document', size: 2000, tags: ['a'] }, { kind: 'presentation', size: 3000, tags: ['a', 'c'] }];
  const s = summarise(files, 3, fmt);
  assert.equal(s.title, '3 files');
  assert.equal(s.kinds, '2 documents, 1 presentation');
  assert.equal(s.size, fmt.bytes(6000));
  assert.deepEqual(splitTags(files), { common: ['a'], partial: [['b', 1], ['c', 1]] });
  assert.deepEqual(splitTags([]), { common: [], partial: [] });
});

test('why: matches of the engine, else the reason of the hit (meaning, looks), nothing for a filter-only query', async () => {
  const store = { get: (k) => ({ result: { hits: [{ id: 7, reason: { kind: 'meaning', snippetHtml: 'x' } }], terms: ['x'] }, q: 'x', text: 'x' })[k] };
  assert.deepEqual(await whyMatches({ matches: async () => [] }, store, 7, 'x'), [{ kind: 'meaning', snippetHtml: 'x' }]);
  assert.deepEqual(await whyMatches({ matches: async () => [{ kind: 'text' }] }, store, 7, 'x'), [{ kind: 'text' }]);
  assert.deepEqual(await whyMatches({ matches: async () => { throw new Error('x'); } }, store, 8, 'x'), []);
  assert.deepEqual(await whyMatches({ matches: async () => [{}] }, store, 7, ''), []);
  assert.equal(queryOf(store), 'x');
  assert.equal(queryOf({ get: (k) => ({ q: 'type:photo', text: '', result: { terms: [] } })[k] }), '');
});

test('player ticks: distinct match times in order', () => {
  assert.deepEqual(hitTimes([{ t: 9 }, { t: null }, {}], [{ hit: true, t: 3 }, { hit: false, t: 5 }, { hit: true, t: 9.1 }]), [3, 9]);
  assert.equal(firstHitT([{}, { t: 4 }], []), 4);
});

test('marks of a text slice by PDF page, with the occurrence number of each word', () => {
  const text = 'Deposit one. deposit two. The deposit';
  const m = marksByPage({ text, segments: [{ charStart: 0, charEnd: 26, page: 1 }, { charStart: 26, charEnd: 37, page: 2 }], marks: [[0, 7], [13, 20], [30, 37]] });
  assert.deepEqual(m.get(1).map((x) => [x.word, x.nth]), [['deposit', 0], ['deposit', 1]]);
  assert.deepEqual(m.get(2).map((x) => [x.word, x.nth]), [['deposit', 0]]);
});

const item = (str, x, y, w, extra = {}) => ({ str, transform: [10, 0, 0, 10, x, y], width: w, height: 10, hasEOL: false, fontName: 'f', ...extra });
const viewport = { width: 200, height: 100, transform: [1, 0, 0, -1, 0, 100] };

test('text layer: words are found across items, accents and case are ignored, inner parts of words are not', () => {
  const items = [item('Total ', 10, 80, 30), item('dépo', 40, 80, 20), item('sit redeposit', 60, 80, 65, { hasEOL: true }), item('Deposit', 10, 60, 35)];
  assert.equal(pageText(items).text, 'total deposit redeposit deposit');
  const hits = locate(items, 'Deposit');
  assert.equal(hits.length, 2);
  assert.deepEqual(hits[0].map((p) => [p.item, p.from, p.to]), [[1, 0, 4], [2, 0, 3]]);
  assert.deepEqual(locate(items, ''), []);
});

test('text layer: boxes are normalised with a top-left origin and split an item by width', () => {
  const it = item('abcd', 20, 50, 40);
  const [x, y, w, h] = pieceBox(it, 2, 4, viewport);
  assert.ok(Math.abs(x - 0.2) < 1e-6 && Math.abs(w - 0.1) < 1e-6);
  assert.ok(y > 0.4 && y < 0.5 && h > 0.05 && h < 0.15);
  const b = wordBoxes({ items: [it], styles: {} }, ['abcd', 'zzz'], viewport);
  assert.equal(b.abcd.length, 1);
  assert.deepEqual(b.zzz, []);
});

test('Quick Look: largest fit, pictures never enlarged, pages are; neighbours stop at the ends', () => {
  const win = { width: 1440, height: 900 };
  const big = stageSize(4000, 3000, win);
  assert.ok(big.height <= 900 * 0.88 - 44 + 1 && big.width <= 1440 * 0.92);
  assert.ok(Math.abs(big.width / big.height - 4 / 3) < 0.01);
  assert.deepEqual(stageSize(800, 600, win), { width: 800, height: 600 });
  assert.ok(stageSize(600, 800, win, true).height > 700);
  assert.deepEqual(stageSize(32, 32, win), { width: 420, height: 240 });
  assert.equal(neighbour([1, 2, 3], 2, 1), 3);
  assert.equal(neighbour([1, 2, 3], 3, 1), null);
  assert.equal(neighbour([1, 2, 3], 9, 1), null);
});

test('why: the parts of a symbol are folded into the match that has its line; other matches stay', () => {
  const list = [{ kind: 'code', symbol: 'parse', snippetHtml: '<mark>parse</mark> x' }, { kind: 'code', symbol: 'parse_invoice', line: 4, snippetHtml: 'y' },
    { kind: 'code', symbol: 'invoice', snippetHtml: 'parse x' }, { kind: 'text', snippetHtml: 'z' }, { kind: 'text', snippetHtml: 'z' }];
  assert.deepEqual(tidyMatches(list).map((m) => m.symbol || m.kind), ['parse_invoice', 'text', 'text']);
  assert.equal(tidyMatches([list[0], list[2]]).length, 1);
  assert.equal(tidyMatches([list[1], { kind: 'code', col: 'content', line: 4 }, { kind: 'code', col: 'content', line: 5 }]).length, 2);
  assert.deepEqual(wordRanges('def parse_invoice(p)', ['parse', 'invoice']), [[4, 9], [10, 17]]);
});

test('text layer: neighbouring words on a line share one outline', () => {
  const last = { box: [0.3, 0.1, 0.08, 0.016], mark: { charEnd: 20 } };
  assert.equal(joins(last, { charStart: 21 }, [0.39, 0.1, 0.07, 0.016]), true);
  assert.equal(joins(last, { charStart: 21 }, [0.1, 0.13, 0.07, 0.016]), false);
  assert.equal(joins(last, { charStart: 30 }, [0.39, 0.1, 0.07, 0.016]), false);
  assert.deepEqual(union([0, 0, 1, 1], [2, 0, 1, 1]), [0, 0, 3, 1]);
});

test('a still film stands at a match on screen, and two seconds before one that is said', () => {
  const rows = [{ kind: 'speech', t: 4, hit: true }, { kind: 'ocr', t: 10, hit: true }, { kind: 'ocr', t: 30, hit: false }];
  assert.equal(cueTime(10, rows), 10);
  assert.equal(cueTime(4, rows), 2);
  assert.equal(cueTime(30, rows), 28);
  assert.equal(cueTime(1, []), 0);
  assert.equal(cueTime(null, rows), null);
});

test('the slides of a presentation: text and code-point offsets; other texts have none', () => {
  const text = '# Slide 1\nPlan \u{1F680}\nBuild it\n\n# Slide 2: Costs\nTotal 12';
  const got = slidesOf(text);
  assert.deepEqual(got.map((s) => [s.label, s.text]), [['Slide 1', 'Plan \u{1F680}\nBuild it'], ['Slide 2: Costs', 'Total 12']]);
  const cps = Array.from(text);
  for (const s of got) assert.equal(cps.slice(s.start, s.start + Array.from(s.text).length).join(''), s.text);
  assert.deepEqual(slidesOf('Plan\n# Slide 1\nx'), []);
  assert.deepEqual(slidesOf('just text'), []);
});

test('a label that two models gave is said once; other snippets stay as they are', () => {
  assert.equal(fmt.reasonHtml({ kind: 'label', snippetHtml: '<mark>receipt</mark> <mark>receipt</mark>' }), '<mark>receipt</mark>');
  assert.equal(fmt.reasonHtml({ kind: 'label', snippetHtml: 'beach <mark>sunset</mark>' }), 'beach <mark>sunset</mark>');
  assert.equal(fmt.reasonHtml({ kind: 'text', snippetHtml: 'had had' }), 'had had');
  assert.equal(fmt.reasonHtml(null), '');
});

test('recent searches read as words; what has no plain name stays as typed', () => {
  assert.equal(readableQuery('type:photo,video'), 'Photos or Videos');
  assert.equal(readableQuery('in:"/u/Taxes" type:pdf invoice'), 'In Taxes · PDFs · invoice');
  assert.equal(readableQuery('in:"/u/5"" disks" invoice'), 'In 5" disks · invoice');
  assert.equal(readableQuery('wifi password'), 'wifi password');
  for (const q of ['a OR b', '-type:pdf x', 'size:>1gb']) assert.equal(readableQuery(q), q);
});
