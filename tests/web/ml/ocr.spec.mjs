// P09 OCR (docs/SPEC.md §7.1 ocr, §14.1 P09): tesseract.js 7 fast eng, fully self-hosted, in the real MlClient
// running in a worker under the real service worker; the 'ocr' stage end to end (images and PDF pages); no request
// leaves the origin.
import { test, expect } from 'playwright/test';
import { setup, openHarness, call, callWithFile } from './_setup.mjs';

let env;
test.beforeAll(async () => { env = await setup({ models: [] }); });
test.afterAll(async () => { if (env) await env.close(); });

test('MlClient.ocr finds the text of a screenshot fixture, with normalised boxes', async ({ page }) => {
  test.setTimeout(120000);
  const { requests, errors } = await openHarness(page, env);
  expect(await page.evaluate(() => [window.__p09.sw, window.__p09.coi])).toEqual([true, true]);
  const r = await callWithFile(page, 'ocrFile', 'Screenshots/Screenshot 2024-05-01 at 10.00.00.png');
  expect(r.text.toLowerCase()).toContain('quota exceeded');
  expect(r.lines.length).toBeGreaterThan(0);
  for (const l of r.lines) {
    expect(l.box).toHaveLength(4);
    for (const v of l.box) { expect(v).toBeGreaterThanOrEqual(0); expect(v).toBeLessThanOrEqual(1); }
    expect(l.box[0] + l.box[2]).toBeLessThanOrEqual(1.000001);
    expect(typeof l.conf).toBe('number');
  }
  const photo = await callWithFile(page, 'ocrFile', 'photos/IMG_4821.jpg');
  expect(photo.text.toLowerCase()).toMatch(/wifi\s*password/);
  expect(requests.external()).toEqual([]);
  // tesseract files came from vendor/tesseract/ (lazy shell files) and are cached by the service worker afterwards
  expect(requests.urls().some((u) => u.includes('/vendor/tesseract/lang/eng.traineddata.gz'))).toBe(true);
  expect(await call(page, 'inShellCache', '../vendor/tesseract/lang/eng.traineddata.gz')).toBe(true);
  expect(errors.filter((e) => !/favicon/.test(e))).toEqual([]);
});

test('ocr stage: image row -> doc.ocr + segments with code-point offsets; PDF pages via renderPage', async ({ page }) => {
  test.setTimeout(120000);
  await openHarness(page, env);
  const row = { id: 7, kind: 'image', ext: 'png', name: 'Screenshot 2024-05-01 at 10.00.00.png', width: 1280, height: 800, cats: 1, sensitivity: 0, status: 'ok' };
  const r = await page.evaluate(async (rw) => {
    const f = await window.__p09.file('Screenshots/Screenshot 2024-05-01 at 10.00.00.png');
    return window.__p09.call('runStage', 'ocr', rw, f, null, {});
  }, row);
  expect(r.applies).toBe(true);
  expect(r.priority).toBe(2);
  expect(r.timeoutMs).toBe(60000);
  const { doc, segments, offsets } = r.result;
  expect(offsets).toBe('cp');
  expect(doc.ocr.toLowerCase()).toContain('quota exceeded');
  expect(segments.ocr.length).toBe(doc.ocr.split('\n').filter(Boolean).length);
  for (const s of segments.ocr) {
    expect(Array.from(doc.ocr).slice(s.char_start, s.char_end).join('')).toBe(doc.ocr.split('\n').filter(Boolean)[segments.ocr.indexOf(s)]);
    expect(s.box).toHaveLength(4);
  }
  // a scanned PDF: the text stage enqueues ocr with args {pages}; pages come from extract.renderPage (shimmed here
  // with an image of the page) and carry page numbers
  const pdf = await page.evaluate(async () => {
    const f = await window.__p09.file('scans/scan0007.pdf');
    const img = await window.__p09.file('photos/IMG_4821.jpg');
    return window.__p09.call('runStage', 'ocr', { id: 8, kind: 'pdf', ext: 'pdf', name: 'scan0007.pdf', pages: 2, sensitivity: 0, status: 'ok' }, f, { pages: [1, 2] }, {}, img);
  });
  expect(pdf.applies).toBe(false);                      // never picked by applies(): override only
  expect(pdf.priority).toBe(2);
  expect(pdf.result.doc.ocr).toContain('\n\n');          // blank line between pages
  expect(new Set(pdf.result.segments.ocr.map((s) => s.page))).toEqual(new Set([1, 2]));
});
