// Code-point helpers with astral characters, the Python-compatibility helpers, and the purity rule of §6.8
// ("dependency-free ES modules usable in Node 24 and in workers; they never touch the DOM, fetch or storage").
import { ROOT, shared, NOW } from './_util.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import * as seg from '../../../site/app/engine/core/segments.js';
import * as id from '../../../site/app/engine/core/identifiers.js';
import { marksOf, escapeMarked, trimSnippet } from '../../../site/app/engine/core/snippet.js';
import { build } from '../../../site/app/engine/core/query.js';
import { smartTitle } from '../../../site/app/engine/core/smarttitle.js';
import { derive, videoOcrRatio } from '../../../site/app/engine/core/derive.js';

const SH = shared();
const P01_MODULES = ['query', 'dates', 'plan', 'snippet', 'segments', 'fuzzy', 'rank', 'identifiers', 'categories',
  'smarttitle', 'naming', 'search_flow', 'exclusions', 'derive'];

test('segments.js re-exports the cp.js helpers; offsets are code points with astral characters', () => {
  const s = 'a😀b𠀀c';
  assert.equal(seg.cpLength(s), 5);
  assert.equal(seg.cpSlice(s, 1, 4), '😀b𠀀');
  assert.equal(seg.cpToUtf16(s, 3), 4);
  assert.equal(seg.utf16ToCp(s, 4), 3);
  // marker offsets / locate count code points of the UNMARKED text
  assert.deepEqual(seg.markerOffsets('😀😀 \x02𠀀x\x03 y \x02z\x03'), [[3, '𠀀x'], [8, 'z']]);
  const hits = seg.locate('😀\n𠀀\n\x02hit\x03', 'content', [], 'code');
  assert.deepEqual(hits, [{ charStart: 4, line: 3 }]);
  const ocr = seg.locate('😀😀😀 \x02word\x03', 'ocr', [
    { char_start: 0, char_end: 3, t_start: null, page: 1, box: '[0.1,0.2,0.3,0.4]', symbol: null },
    { char_start: 4, char_end: 8, t_start: 2.5, page: null, box: null, symbol: null },
  ], 'image');
  assert.deepEqual(ocr, [{ charStart: 4, t: 2.5 }]);
  assert.deepEqual(marksOf('𠀀\x02😀b\x03c\x02'), ['𠀀😀bc', [[1, 3]]]);
  assert.equal(escapeMarked('<😀>\x02&\x03\x03'), '&lt;😀&gt;<mark>&amp;</mark>');
  assert.equal(trimSnippet('😀'.repeat(10) + '<mark>x</mark>' + '😀'.repeat(10), 6), '…😀😀<mark>x</mark>😀😀😀…');
});

test('chip spans are code points (astral characters before a filter)', () => {
  const cq = build('😀𠀀 type:pdf', { now: NOW, shared: SH });
  assert.deepEqual(cq.chips[0].span, [3, 11]);
  assert.equal(id.cps('😀𠀀 type:pdf').slice(3, 11).join(''), 'type:pdf');
});

test('Python compatibility helpers', () => {
  assert.equal(id.casefold('Straße ΣΟΦΟΣ ﬁ ſ ẞ'), 'strasse σοφοσ fi s ss');
  assert.equal(id.casefold('ı'), 'ı');
  assert.equal(id.foldMarks('Café Ünïcödé'), 'cafe unicode');
  assert.equal(id.foldMarks('ﬁ²'), 'fi2');                       // NFKD compatibility forms
  assert.equal(id.isCombining('\u0301'), true);
  assert.equal(id.isCombining('\u0e34'), false);                  // Thai vowel sign: ccc 0, kept by Python too
  assert.equal(id.pyStrip('\u00a0\u3000 x \x1c\x85'), 'x');
  assert.equal(id.pyStrip('\ufeffx'), '\ufeffx');                 // U+FEFF is not whitespace in Python
  assert.deepEqual(id.pySplit(' a\u2003b\u00a0 c '), ['a', 'b', 'c']);
  assert.deepEqual(id.pySplit(''), []);
  assert.equal(id.pyStrip('..x..', '.'), 'x');
  assert.equal(id.pyRound(0.0078125, 6), 0.007812);               // exact tie -> even
  assert.equal(id.pyRound(0.0078135, 6), 0.007813);
  assert.equal(id.pyRound(2.5), 2);
  assert.equal(id.pyRound(3.5), 4);
  assert.equal(id.pyRound(-2.5), -2);
  assert.equal(id.pyRound(1.23456789, 1), 1.2);
  assert.equal(id.pyIntDigits('٢٠٢٣'), 2023);
  assert.equal(id.asciiDigits('𝟙𝟚३'), '123');
});

test('no DOM, network, storage or Node-only globals in the P01 core modules (§6.8)', () => {
  // a free identifier: not a property access (x.document) and not an object key ({document: …})
  const FORBIDDEN = /(?<![.\w$])(?:document|window|fetch|XMLHttpRequest|WebSocket|localStorage|sessionStorage|indexedDB|navigator|importScripts|caches|require|process|Buffer|__dirname|globalThis\.(?!performance))\b(?!\s*:)/;
  for (const m of P01_MODULES) {
    const src = readFileSync(path.join(ROOT, `site/app/engine/core/${m}.js`), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')        // comments
      .replace(/'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g, "''"); // string literals
    const hit = src.match(FORBIDDEN);
    assert.equal(hit, null, `${m}.js uses ${hit && hit[0]}`);
    const raw = readFileSync(path.join(ROOT, `site/app/engine/core/${m}.js`), 'utf8');
    for (const [, spec] of raw.matchAll(/(?:import|export)\s[^;]*?from\s*'([^']+)'/g)) {
      assert.ok(/^\.\/[a-z_]+\.js$/.test(spec) || spec === '../contract.js', `${m}.js imports ${spec}`);
    }
    assert.doesNotMatch(raw, /notImplemented|E_NOT_IMPLEMENTED/, `${m}.js still has a stub`);
  }
});

test('smartTitle and derive work without shared (only query.parse/build require it, P01)', () => {
  const file = { name: 'parse_invoice.py', ext: 'py', kind: 'code', lang: 'python', mtime: 1797000000.0, best_date: 1797000000.0 };
  const segs = { symbol: [{ char_start: 4, char_end: 17, line: 1, symbol: 'parse_invoice' }] };
  const doc = { content_head: 'def parse_invoice(path):\n    return 1\n', ocr: '', transcript_head: '' };
  // the language suffix is omitted without shared, and present with it
  assert.equal(smartTitle(file, doc, segs, [], 'Europe/Lisbon'), 'parse_invoice');
  assert.equal(smartTitle(file, doc, segs, [], 'Europe/Lisbon', null), 'parse_invoice');
  assert.equal(smartTitle(file, doc, segs, [], 'Europe/Lisbon', shared()), 'parse_invoice (Python)');
  const out = derive(file, { content: 'def parse_invoice(path):\n    return 1\n' }, segs,
    [{ label: 'whiteboard', confidence: 0.9, source: 'vision', dismissed: 0 }], undefined, 'Europe/Lisbon');
  assert.equal(out.smart_title, 'parse_invoice');
  assert.equal(out.has_text, 1);
  assert.match(out.doc_labels, /whiteboard/);
  // videoOcrRatio defaults videoMaxSamples to 1800 s without shared
  assert.equal(videoOcrRatio({ kind: 'video', duration: 7200 }, { ocr: [{ t_start: 0, t_end: 900 }] }), 0.5);
});
