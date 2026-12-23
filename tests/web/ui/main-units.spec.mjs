// P11 pure-logic tests (docs/SPEC.md §14.1 P11): format helpers, the pills ↔ q model, chip row rules, grid/virtual
// window math, status pill, Open-copy allowlist (G8), marks and parsers of the preview modules. These modules
// import no DOM at top level, so they run in the Playwright runner's Node process. Owner: P11.
import { test, expect } from 'playwright/test';
import * as fmt from '../../../site/app/ui/format.js';
import {
  composeQ, absorb, removePill, setScope, applyScope, stripScope, tokenize, plainWords, kindWordGroup, provisionalPill, SCOPES,
} from '../../../site/app/ui/views/preview/_query.js';
import { buildChips, withoutWord, dateRangeRaw } from '../../../site/app/ui/views/chips.js';
import { windowRange, gridMetrics, ROW_H } from '../../../site/app/ui/views/results.js';
import { statusPill, pillAlternatives } from '../../../site/app/ui/views/topbar.js';
import { showExamples, shelfIcon } from '../../../site/app/ui/views/home.js';
import { moduleFor } from '../../../site/app/ui/views/preview.js';
import * as common from '../../../site/app/ui/views/preview/_common.js';
import { openRule } from '../../../site/app/engine/web/web-engine.js';
import { effectiveMarks } from '../../../site/app/ui/views/preview/doc.js';
import { boxStyle } from '../../../site/app/ui/views/preview/image.js';
import { firstPage } from '../../../site/app/ui/views/preview/pdf.js';
import { parseSheets } from '../../../site/app/ui/views/preview/sheet.js';
import { members } from '../../../site/app/ui/views/preview/archive.js';
import { momentTimes, videoTextMinutes } from '../../../site/app/ui/views/preview/video.js';
import { transcriptState } from '../../../site/app/ui/views/preview/audio.js';
import { unreadableReason } from '../../../site/app/ui/views/preview/other.js';
import { toLines } from '../../../site/app/ui/views/preview/code.js';

test.describe('format.js (§3.14)', () => {
  test('bytes, count, duration, eta', () => {
    expect(fmt.bytes(0)).toBe('0 bytes');
    expect(fmt.bytes(1)).toBe('1 byte');
    expect(fmt.bytes(999)).toBe('999 bytes');
    expect(fmt.bytes(412318)).toBe('412 KB');
    expect(fmt.bytes(3145728)).toBe('3.1 MB');
    expect(fmt.bytes(147951465)).toBe('148 MB');
    expect(fmt.bytes(1.2e9)).toBe('1.2 GB');
    expect(fmt.bytes(999999)).toBe('1 MB');
    expect(fmt.count(3120)).toBe('3,120');
    expect(fmt.count(1234567)).toBe('1,234,567');
    expect(fmt.count(12)).toBe('12');
    expect(fmt.duration(6.2)).toBe('0:06');
    expect(fmt.duration(125)).toBe('2:05');
    expect(fmt.duration(3600)).toBe('1:00:00');
    expect(fmt.duration(3725)).toBe('1:02:05');
    expect(fmt.duration(-3)).toBe('0:00');
    expect(fmt.eta(360)).toBe('≈ 6 min');
    expect(fmt.eta(7200)).toBe('≈ 2 h');
    expect(fmt.eta(null)).toBe('');
  });

  test('relDate', () => {
    const now = new Date(2026, 11, 19, 15, 0, 0).getTime() / 1000;
    expect(fmt.relDate(now - 10, now)).toBe('just now');
    expect(fmt.relDate(now - 12 * 60, now)).toBe('12 min ago');
    expect(fmt.relDate(now - 2 * 3600, now)).toBe('2 h ago');
    expect(fmt.relDate(new Date(2026, 11, 18, 23, 0).getTime() / 1000, now)).toBe('yesterday');
    expect(fmt.relDate(new Date(2026, 11, 16, 9, 0).getTime() / 1000, now)).toBe('3 days ago');
    expect(fmt.relDate(new Date(2026, 2, 3, 9, 0).getTime() / 1000, now)).toBe('3 Mar');
    expect(fmt.relDate(new Date(2024, 2, 3, 9, 0).getTime() / 1000, now)).toBe('3 Mar 2024');
    expect(fmt.relDate(0, now)).toBe('');
  });

  test('reasonLabel covers every ReasonKind of §3.5', () => {
    const L = fmt.reasonLabel;
    expect(L({ kind: 'filename' })).toBe('Filename');
    expect(L({ kind: 'title' })).toBe('Title');
    expect(L({ kind: 'tag', tag: 'receipts' })).toBe('Tag: receipts');
    expect(L({ kind: 'label', label: 'receipt' })).toBe('Looks like: receipt');
    expect(fmt.reasonLead({ kind: 'label', label: 'dog', snippetHtml: '<mark>dog</mark>' })).toBe('Looks like');
    expect(fmt.reasonLead({ kind: 'label', label: 'dog', snippetHtml: '' })).toBe('Looks like: dog');
    expect(fmt.reasonLead({ kind: 'tag', tag: 'Taxes', snippetHtml: 'work <mark>taxes</mark>' })).toBe('Tag');
    expect(L({ kind: 'folder', folder: '/Users/u/Taxes/2023' })).toBe('Folder: Taxes/2023');
    expect(L({ kind: 'code', symbol: 'parse_invoice', line: 12 })).toBe('In code: parse_invoice');
    expect(L({ kind: 'code', line: 42 })).toBe('In code, line 42');
    expect(L({ kind: 'page', page: 3 })).toBe('Page 3');
    expect(L({ kind: 'text' })).toBe('In text');
    expect(L({ kind: 'meta' })).toBe('Details');
    expect(L({ kind: 'photo_text' })).toBe('Text in photo');
    expect(L({ kind: 'screenshot_text' })).toBe('Text in screenshot');
    expect(L({ kind: 'scan_page', page: 2 })).toBe('Page 2 (scanned)');
    expect(L({ kind: 'video_text', t: 41 })).toBe('On screen at 0:41');
    expect(L({ kind: 'speech', t: 125 })).toBe('Said at 2:05');
    expect(L({ kind: 'meaning' })).toBe('Similar meaning');
    expect(L({ kind: 'looks' })).toBe('Looks like');
    expect(L(null)).toBe('');
  });

  test('plural: singular and plural words with grouped numbers (D5)', () => {
    expect(fmt.plural(1, 'duplicate')).toBe('1 duplicate');
    expect(fmt.plural(3, 'duplicate')).toBe('3 duplicates');
    expect(fmt.plural(1204, 'file')).toBe('1,204 files');
    expect(fmt.plural(2, 'match')).toBe('2 matches');
    expect(fmt.plural(0, 'photo')).toBe('0 photos');
    expect(fmt.plural(2, 'library')).toBe('2 libraries');
  });

  test('errorLabel (§6.4) and pendingLine (§3.5)', () => {
    expect(fmt.errorLabel('E_ENCRYPTED')).toBe('password-protected');
    expect(fmt.errorLabel('E_CORRUPT')).toBe('damaged');
    expect(fmt.errorLabel('E_UNSUPPORTED_FORMAT')).toBe('not supported');
    expect(fmt.errorLabel('E_CODEC')).toBe('codec not supported in this browser');
    expect(fmt.errorLabel('E_TOO_LARGE')).toBe('too large');
    expect(fmt.errorLabel('E_TIMEOUT')).toBe('took too long');
    expect(fmt.errorLabel('E_DATALESS')).toBe('in iCloud, not downloaded');
    expect(fmt.errorLabel('E_IO')).toBe("couldn't open");
    expect(fmt.errorLabel('E_WHATEVER')).toBe("couldn't read");
    expect(fmt.pendingLine({ text: 0, ocr: 1240, speech: 6, video: 0 })).toBe('Still reading: 1,240 photos, 6 recordings. Results will update.');
    expect(fmt.pendingLine({ text: 1, ocr: 0, speech: 0, video: 1 })).toBe('Still reading: 1 document, 1 video. Results will update.');
    expect(fmt.pendingLine({ text: 0, ocr: 0, speech: 0, video: 0 })).toBe('');
    // recordings that wait for a helper nobody downloaded are not being read
    expect(fmt.pendingLine({ text: 0, ocr: 0, speech: 6, video: 0 }, { speech: { blocked: 6 } })).toBe('');
    expect(fmt.pendingLine({ text: 0, ocr: 3, speech: 6, video: 0 }, { ocr: { blocked: 0 }, speech: { blocked: 4 } })).toBe('Still reading: 3 photos, 2 recordings. Results will update.');
  });
});

test.describe('pills ↔ q (§3.2)', () => {
  const chip = (key, value, raw, span, extra = {}) => ({ key, value, label: `${key}: ${value}`, raw, span, natural: false, negated: false, ...extra });

  test('compose and absorb a typed filter into a pill', () => {
    expect(composeQ([], 'invoice')).toBe('invoice');
    const q = 'invoice type:pdf ';
    const res = { q, chips: [chip('type', 'pdf', 'type:pdf', [8, 16])], scope: null };
    const a = absorb([], 'invoice type:pdf ', res, 'typing');
    expect(a.changed).toBe(true);
    expect(a.pills.map((p) => p.raw)).toEqual(['type:pdf']);
    expect(a.text.trim()).toBe('invoice');
    expect(composeQ(a.pills, a.text.trim())).toBe('type:pdf invoice');
  });

  test('a chip still being typed stays text in typing mode, absorbs on submit', () => {
    const q = 'invoice type:pd';
    const res = { q, chips: [chip('type', 'pd', 'type:pd', [8, 15])], scope: null };
    expect(absorb([], q, res, 'typing').changed).toBe(false);
    expect(absorb([], q, res, 'submit').pills.length).toBe(1);
  });

  test('stale results never rewrite the field', () => {
    const res = { q: 'old', chips: [chip('type', 'pdf', 'type:pdf', [0, 8])] };
    expect(absorb([], 'new type:pdf', res).changed).toBe(false);
  });

  test('provisional pills are confirmed with the engine chip', () => {
    const pills = [provisionalPill('tag:receipts')];
    const q = composeQ(pills, 'march');
    expect(q).toBe('tag:receipts march');
    const res = { q, chips: [chip('tag', 'receipts', 'tag:receipts', [0, 12], { label: 'Tagged receipts' })] };
    const a = absorb(pills, 'march', res);
    expect(a.pills[0].label).toBe('Tagged receipts');
    expect(a.pills[0].provisional).toBeUndefined();
  });

  test('a natural pill the engine no longer reports goes back into the text where it stood', () => {
    const year = (span) => chip('date', '2023', 'in 2023', span, { natural: true });
    const a = absorb([], 'harbour in 2023 ', { q: 'harbour in 2023 ', chips: [year([8, 15])] }, 'typing');
    expect([a.pills.map((p) => p.raw), a.text]).toEqual([['in 2023'], 'harbour ']);
    const text = 'harbour report.docx';
    const q = composeQ(a.pills, text);
    for (const mode of ['typing', 'submit']) {
      const b = absorb(a.pills, text, { q, chips: [] }, mode);
      expect([b.pills, b.text, b.changed]).toEqual([[], 'harbour in 2023 report.docx', true]);
    }
    // the space typed after a pill does not stay in front of the words
    expect(absorb([year([0, 7])], ' report.docx', { q: 'in 2023  report.docx', chips: [] }, 'typing').text).toBe('in 2023 report.docx');
    // confirmed in between, it still knows its place; two of them keep their order
    const c = absorb(a.pills, 'harbour rep', { q: 'in 2023 harbour rep', chips: [year([0, 7])] }, 'typing');
    expect(absorb(c.pills, text, { q, chips: [] }, 'typing').text).toBe('harbour in 2023 report.docx');
    const two = [chip('type', 'pdf', 'pdfs', [0, 4], { natural: true }), year([5, 12])];
    expect(absorb(two, 'report.docx ', { q: 'pdfs in 2023 report.docx ', chips: [] }, 'typing').text).toBe('pdfs in 2023 report.docx ');
  });

  test('a natural pill stays for a stale or failed result, while nothing follows it, and when it was picked or is key:value', () => {
    const month = chip('date', 'march', 'from march', [0, 10], { natural: true });
    expect(absorb([month], 'report.docx', { q: 'from march rep', chips: [] }, 'typing').changed).toBe(false);
    expect(absorb([month], 'report.docx', { q: 'from march report.docx' }, 'typing').pills.length).toBe(1);
    expect(absorb([month], 'report.docx', null, 'typing').pills.length).toBe(1);
    expect(absorb([month], '', { q: 'from march', chips: [] }, 'typing').pills.length).toBe(1);   // its year may follow
    const picked = absorb([provisionalPill('from march')], 'x', { q: 'from march x', chips: [month] }).pills;
    expect(absorb(picked, 'report.docx', { q: 'from march report.docx', chips: [] }).pills.map((p) => p.raw)).toEqual(['from march']);
    const typed = [chip('type', 'pdf', 'type:pdf', [0, 8])];
    expect(absorb(typed, 'report.docx', { q: 'type:pdf report.docx', chips: [] }).pills.length).toBe(1);
  });

  test('astral characters: spans are code points', () => {
    const text = '🎉 notes tag:x ';
    const res = { q: text, chips: [chip('tag', 'x', 'tag:x', [8, 13])] };
    const a = absorb([], text, res, 'typing');
    expect(a.pills.map((p) => p.raw)).toEqual(['tag:x']);
    expect(a.text.trim()).toBe('🎉 notes');
  });

  test('removing a natural date pill puts the words back as a quoted phrase', () => {
    const pills = [chip('date', 'last week', 'last week', [8, 17], { natural: true })];
    const r = removePill(pills, 'invoice', 0);
    expect(r.pills).toEqual([]);
    expect(r.text).toBe('invoice "last week"');
    const r2 = removePill([chip('type', 'pdf', 'type:pdf', [0, 8])], 'x', 0);
    expect(r2.text).toBe('x');
  });

  test('scope pill: words shown plain, q carries the field prefix; Found in rewrite', () => {
    const res = { q: 'said:passport said:drawer', chips: [], scope: 'transcript' };
    const a = absorb([], 'said:passport said:drawer', res);
    expect(a.text).toBe('passport drawer');
    expect(a.pills.map((p) => p.label)).toEqual([SCOPES.transcript.label]);
    expect(composeQ(a.pills, a.text)).toBe('said:passport said:drawer');
    const s = setScope([], 'wifi "blue drawer" -draft type:pdf (a OR b)', 'ocr');
    expect(composeQ(s.pills, s.text)).toBe('ocr:wifi ocr:"blue drawer" -draft type:pdf (ocr:a OR ocr:b)');
    const any = setScope(s.pills, s.text, null);
    expect(any.pills).toEqual([]);
    expect(composeQ(any.pills, any.text)).toBe('wifi "blue drawer" -draft type:pdf (a OR b)');
    expect(applyScope('name:foo bar', 'symbol')).toBe('symbol:foo symbol:bar');
    expect(stripScope('said:a heard:"b c" type:pdf')).toBe('a "b c" type:pdf');
  });

  test('tokenize, plain words, kind words', () => {
    expect(tokenize('a "b c"~3 -d NEAR/5 e:f').map((t) => t.type)).toEqual(['word', 'space', 'phrase', 'space', 'word', 'space', 'op', 'space', 'field']);
    expect(plainWords('invoice "last week" -draft type:pdf budg*')).toEqual(['invoice', 'last week', 'budg']);
    expect(kindWordGroup('beach photos', { photos: 'photos', pdf: 'kind:pdf' })).toBe('photos');
    expect(kindWordGroup('pdf', { photos: 'photos', pdf: 'kind:pdf' })).toBe(null);
    expect(withoutWord('beach photos sunset', 'photos')).toBe('beach sunset');
    expect(dateRangeRaw('2024-01-01', '2024-06-30')).toBe('date:2024-01-01..2024-06-30');
    expect(dateRangeRaw('2024-01-01', '')).toBe('after:2024-01-01');
    expect(dateRangeRaw('', '2024-06-30')).toBe('before:2024-06-30');
    expect(dateRangeRaw('', '')).toBe('');
  });

  test('pill popover alternatives', () => {
    expect(pillAlternatives({ key: 'type' }).map((a) => a.raw)).toContain('type:videos');
    expect(pillAlternatives({ key: 'date' }).map((a) => a.raw)).toContain('date:this-week');
    expect(pillAlternatives({ key: 'tag' })).toEqual([]);
  });
});

test.describe('chip row (§3.3)', () => {
  const facets = {
    total: 40,
    kinds: [{ value: 'photos', label: 'Photos', count: 30, raw: 'type:photos' }, { value: 'documents', label: 'Documents', count: 6, raw: 'type:documents' }, { value: 'code', label: 'Code', count: 4, raw: 'type:code' }],
    dates: [{ value: 'today', label: 'Today', count: 2, raw: 'date:today' }, { value: 'this-month', label: 'This month', count: 18, raw: 'date:this-month' }],
    folders: [{ value: '/u/Downloads', label: 'Downloads', count: 13, raw: 'in:"Downloads"' }],
    langs: [{ value: 'python', label: 'Python', count: 4, raw: 'lang:python' }],
    tags: [{ value: 'home', label: 'home', count: 2, raw: 'tag:"home"' }],
    cats: [{ value: 'screenshot', label: 'Screenshots', count: 3, raw: 'is:screenshot' }],
    withoutChip: [],
  };
  test('order: kinds, best date split, folder ≥ 30%, language, tag or category; max 6', () => {
    const c = buildChips(facets, {});
    expect(c.map((x) => x.raw)).toEqual(['type:photos', 'type:documents', 'type:code', 'date:this-month', 'in:"Downloads"', 'lang:python']);
    expect(c.find((x) => x.raw === 'in:"Downloads"').label).toBe('In Downloads');
  });
  test('above rankCap only kinds; existing pills are skipped; single kind is not shown', () => {
    expect(buildChips(facets, { rankCap: 20 }).map((x) => x.raw)).toEqual(['type:photos', 'type:documents', 'type:code']);
    expect(buildChips(facets, { pills: [{ raw: 'type:photos' }] }).map((x) => x.raw)).not.toContain('type:photos');
    const one = { ...facets, kinds: [facets.kinds[0]], langs: [] };
    expect(buildChips(one, {}).map((x) => x.raw)[0]).toBe('date:this-month');
  });
  test('a typed kind word moves its chip first as "Only Photos"', () => {
    const c = buildChips(facets, { text: 'beach photos', typeAliases: { photos: 'photos' } });
    expect(c[0]).toMatchObject({ raw: 'type:photos', label: 'Only Photos', kindWord: true });
  });
  test('tag beats category when it is at least as common', () => {
    const f = { ...facets, kinds: [], dates: [], folders: [], langs: [], tags: [{ value: 'home', label: 'home', count: 5, raw: 'tag:"home"' }] };
    expect(buildChips(f, {}).map((x) => x.label)).toEqual(['Tagged home']);
  });
  test('a category named like a type is not offered: "Photos 9" next to Type: Photos', () => {
    const f = { ...facets, dates: [], folders: [], langs: [], tags: [], cats: [{ value: 'photo', label: 'Photos', count: 9, raw: 'is:photo' }, { value: 'screenshot', label: 'Screenshots', count: 3, raw: 'is:screenshot' }] };
    expect(buildChips(f, { pills: [{ raw: 'type:photos' }] }).map((x) => x.raw)).toEqual(['type:documents', 'type:code', 'is:screenshot']);
  });
});

test.describe('layout, status, home, preview routing', () => {
  test('virtual window', () => {
    expect(windowRange(0, 640, 0, 'list')).toEqual([0, 0]);
    const [a, b] = windowRange(ROW_H * 100, 640, 1000, 'list');
    expect(a).toBeGreaterThan(80);
    expect(b - a).toBeLessThan(30);
    const [g0, g1] = windowRange(0, 600, 1000, 'grid', 4);
    expect(g0).toBe(0);
    expect(g1 % 4).toBe(0);
    // the grid's own pitch: a row is rendered as soon as it scrolls into the two-row margin
    const m = gridMetrics(1208);
    expect(windowRange(m.pitch * 10, m.pitch * 3, 1000, 'grid', m.cols, m.pitch, 0)).toEqual([10 * m.cols, 13 * m.cols]);
  });

  test('status pill (§3.9)', () => {
    const q = (o) => ({ paused: false, scanning: [], stages: {}, failed: 0, current: null, ...o });
    expect(statusPill(q({ paused: true, pauseReason: 'battery' }), [], 'mac', fmt).text).toBe('Paused');
    expect(statusPill(q({ scanning: [{ rootId: 1, found: 12408 }] }), [], 'mac', fmt).text).toBe('Finding files… 12,408');
    expect(statusPill(q({ stages: { text: { queued: 220, running: 10 } } }), [], 'mac', fmt).text).toBe('Reading documents · 230 left');
    // over the 28-character budget the stage word is dropped
    expect(statusPill(q({ stages: { text: { queued: 2300, running: 10 } } }), [], 'mac', fmt).text).toBe('Reading · 2,310 left');
    expect(statusPill(q({ stages: { ocr: { queued: 1240, running: 0, etaSec: 1500 } } }), [], 'web', fmt).text).toBe('Keep this tab open · ≈25 min');
    expect(statusPill(q({}), [{ state: 'offline' }], 'mac', fmt).text).toBe('1 drive not connected');
    expect(statusPill(q({ failed: 12 }), [], 'mac', fmt).text).toBe("Up to date · 12 couldn't be read");
    expect(statusPill(q({}), [], 'mac', fmt, 1000, 0).text).toBe('Up to date');
    expect(statusPill(q({}), [], 'mac', fmt, 20000, 0).text).toBe('');
    for (const s of [statusPill(q({ stages: { speech: { queued: 99999 } } }), [], 'mac', fmt)]) expect(s.text.length).toBeLessThanOrEqual(28);
  });

  test('Try searching visibility (first 7 days, not dismissed)', () => {
    const home = { examples: [{ kind: 'speech', label: 'Said', query: 'x' }] };
    const now = 1_800_000_000;
    expect(showExamples(home, { 'ui.firstRunAt': now - 3600 }, now)).toBe(true);
    expect(showExamples(home, { 'ui.firstRunAt': now - 8 * 86400 }, now)).toBe(false);
    expect(showExamples(home, { 'ui.firstRunAt': now - 3600, 'home.examplesDismissed': true }, now)).toBe(false);
    expect(showExamples(home, { 'ui.firstRunAt': null }, now)).toBe(false);
    expect(shelfIcon({ id: 'x', query: 'is:screenshot' })).toBe('photo');
    expect(shelfIcon({ id: 'code', query: 'type:code' })).toBe('code');
  });

  test('preview module per kind (§3.6 table)', () => {
    const t = (c, o, tr) => ({ content: c, ocr: o, transcript: tr });
    expect(moduleFor({ kind: 'image', textStats: t(0, 0, 0) })).toBe('image');
    expect(moduleFor({ kind: 'pdf', pages: 3, textStats: t(10, 0, 0) })).toBe('pdf');
    expect(moduleFor({ kind: 'pdf', pages: null, textStats: t(0, 0, 0) })).toBe('other');
    expect(moduleFor({ kind: 'document', textStats: t(10, 0, 0) })).toBe('doc');
    expect(moduleFor({ kind: 'email', textStats: t(10, 0, 0) })).toBe('doc');
    expect(moduleFor({ kind: 'code', textStats: t(10, 0, 0) })).toBe('code');
    expect(moduleFor({ kind: 'audio', textStats: t(0, 0, 0) })).toBe('audio');
    expect(moduleFor({ kind: 'video', textStats: t(0, 0, 0) })).toBe('video');
    expect(moduleFor({ kind: 'spreadsheet', textStats: t(10, 0, 0) })).toBe('sheet');
    expect(moduleFor({ kind: 'archive', textStats: t(10, 0, 0) })).toBe('archive');
    expect(moduleFor({ kind: 'other', textStats: t(0, 0, 0) })).toBe('other');
    expect(moduleFor({ kind: 'document', textStats: t(0, 0, 0) })).toBe('other');
  });
});

test.describe('Open copy (§3.13, G8): one rule, inside engine.open', () => {
  test('the UI keeps no allowlist of its own (openFile always calls engine.open)', () => {
    expect(common.openCopy).toBeUndefined();
    expect(common.openCopySafe).toBeUndefined();
    expect(typeof common.openFile).toBe('function');
  });
  test('WebEngine rule: browser-viewable images, audio, video, PDF and plain text open; everything else downloads', () => {
    const tab = (ext, mime, kind) => openRule({ ext, mime, kind }).mode === 'tab';
    expect(tab('png', 'image/png')).toBe(true);
    expect(tab('jpg', 'image/jpeg')).toBe(true);
    expect(tab('mp3', 'audio/mpeg')).toBe(true);
    expect(tab('mp4', 'video/mp4')).toBe(true);
    expect(tab('pdf', 'application/pdf')).toBe(true);
    expect(tab('txt', 'text/plain')).toBe(true);
    expect(tab('txt', 'text/plain; charset=utf-8')).toBe(true);
    // images a tab cannot show download instead of opening a blank tab
    expect(tab('heic', 'image/heic')).toBe(false);
    expect(tab('tiff', 'image/tiff')).toBe(false);
    expect(tab('svg', 'image/svg+xml')).toBe(false);
    expect(tab('svg', 'image/png')).toBe(false);
    expect(tab('html', 'text/html')).toBe(false);
    expect(tab('xhtml', 'application/xhtml+xml')).toBe(false);
    expect(tab('xml', 'text/xml')).toBe(false);
    expect(tab('md', 'text/markdown')).toBe(false);
    expect(tab('js', 'application/javascript')).toBe(false);
    expect(tab('py', null)).toBe(false);
    expect(tab('', '')).toBe(false);
  });
});

test.describe('preview module helpers', () => {
  test('marks, boxes, pages, sheets, archives, moments, states', () => {
    expect(effectiveMarks([[5, 8], [0, 2], [6, 9], [9, 9]])).toEqual([[0, 2], [5, 8], [8, 9]]);
    expect(boxStyle([0.12, 0.18, 0.46, 0.06])).toEqual({ left: '12.000%', top: '18.000%', width: '46.000%', height: '6.000%' });
    expect(boxStyle([0.9, 0.9, 0.5, 0.5]).width).toBe('10.000%');
    expect(firstPage([{ page: 2 }], null, 3)).toBe(2);
    expect(firstPage([], { page: 9 }, 3)).toBe(3);
    expect(firstPage([], null, 3)).toBe(1);
    const sheets = parseSheets('Budget 2026\nRent\t1150\nFood\t420\nQ2\nA\t1');
    expect(sheets.map((s) => s.name)).toEqual(['Budget 2026', 'Q2']);
    expect(sheets[0].rows.map((r) => r.cells[0])).toEqual(['Rent', 'Food']);
    const text = 'a/readme.txt\ninvoices/march.pdf';
    const m = members(text, [[13, 21]]);
    expect(m[0]).toMatchObject({ name: 'invoices/march.pdf', hit: true, marks: [[0, 8]] });
    expect(momentTimes([{ t: 12.2 }, { t: 12.4 }, { t: 2 }], [{ hit: true, t: 30 }, { hit: false, t: 50 }])).toEqual([2, 12.2, 30]);
    expect(momentTimes(Array.from({ length: 20 }, (_, i) => ({ t: i * 10 }))).length).toBe(8);
    expect(videoTextMinutes(3600)).toBe(18);
    expect(transcriptState({ stages: { speech: 'blocked' } }, {}).action).toBe('model');
    expect(transcriptState({ stages: { speech: 'queued' } }, {}).text).toMatch(/still listening/);
    expect(transcriptState({ stages: {} }, { transcribeAudio: false }).text).toMatch(/ffmpeg/);
    expect(transcriptState({ stages: { speech: 'done' } }, {})).toBe(null);
    expect(unreadableReason({ error: 'E_ENCRYPTED' }, fmt)).toBe('password-protected');
    expect(unreadableReason({ stages: { text: 'skipped' } }, fmt)).toMatch(/private/);
  });

  test('code lines are cut at newlines and mark boundaries without losing text', () => {
    const tokens = [{ text: 'def ', cls: 'hljs-keyword' }, { text: 'parse_invoice', cls: 'hljs-title' }, { text: '():\n  pass\n', cls: '' }];
    const lines = toLines(tokens, [[4, 9], [23, 25]]);
    expect(lines.length).toBe(3);
    expect(lines.map((l) => l.map((p) => p.text).join(''))).toEqual(['def parse_invoice():', '  pass', '']);
    expect(lines[0].filter((p) => p.mark >= 0).map((p) => p.text)).toEqual(['parse']);
    expect(lines[1].filter((p) => p.mark >= 0).map((p) => p.text)).toEqual(['pa']);
  });
});
