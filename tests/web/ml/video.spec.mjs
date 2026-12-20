// P09 text in video + frameAt (docs/SPEC.md §7.1 video, §14.1 P09): mediabunny + WebCodecs sample at 1 fps, the
// frame-difference gate skips unchanged frames, changed frames are OCR'd by the leader's tesseract pool (transferred
// back from the video worker); the video stage produces doc.ocr with t_start/t_end; frameAt returns a still frame.
import { test, expect } from 'playwright/test';
import { setup, openHarness, call, callWithFile } from './_setup.mjs';

let env; let context; let page; let log;
test.describe.configure({ mode: 'serial' });
test.beforeAll(async ({ browser }) => {
  test.setTimeout(120000);
  env = await setup({ models: [] });
  context = await browser.newContext();
  page = await context.newPage();
  log = await openHarness(page, env);
});
test.afterAll(async () => { if (context) await context.close(); if (env) await env.close(); });

const ROW = { id: 11, kind: 'video', ext: 'webm', name: 'clip.webm', mime: 'video/webm', duration: 20, width: 640, height: 360, sensitivity: 0, status: 'ok' };

test('videoText at 1 fps with the change gate (VP9 webm): text found at ~10 s, few OCR calls', async () => {
  test.setTimeout(180000);
  await call(page, 'configure', {});
  const r = await callWithFile(page, 'videoText', 'video/clip.webm', { duration: 20 });
  expect(r.sampled).toBeGreaterThanOrEqual(19);
  expect(r.sampled).toBeLessThanOrEqual(21);
  expect(r.ocrCalls).toBeLessThanOrEqual(4);            // blank start + the scene change (+ pending frames)
  const hit = r.frames.find((f) => f.lines.some((l) => /disk\s*quota/i.test(l.text)));
  expect(hit).toBeTruthy();
  expect(hit.t).toBeGreaterThanOrEqual(9.5);
  expect(hit.t).toBeLessThanOrEqual(11.5);
  for (const l of hit.lines) expect(l.box).toHaveLength(4);
  expect((await call(page, 'debug')).ocr.workers).toBeGreaterThan(0);
  expect(log.requests.external()).toEqual([]);
});

test('video stage: doc.ocr + rows {t_start, t_end, box}; reading.videoTextAuto off -> skipped unless forced', async () => {
  test.setTimeout(180000);
  const run = (args, settings) => page.evaluate(async ([row, a, s]) => {
    const f = await window.__p09.file('video/clip.webm');
    return window.__p09.call('runStage', 'video', row, f, a, s);
  }, [ROW, args, settings]);
  const r = await run(null, { 'reading.videoTextAuto': true });
  expect(r.applies).toBe(true);
  expect(r.priority).toBe(6);
  expect(r.timeoutMs).toBe((120 + 20 * 4) * 1000);
  expect(r.result.offsets).toBe('cp');
  expect(r.result.doc.ocr.toLowerCase()).toContain('disk quota exceeded');
  const row = r.result.segments.ocr.find((s) => /disk quota/i.test(Array.from(r.result.doc.ocr).slice(s.char_start, s.char_end).join('')));
  expect(row.t_start).toBeGreaterThanOrEqual(9.5);
  expect(row.t_start).toBeLessThanOrEqual(11.5);
  expect(row.t_end).toBeGreaterThan(row.t_start);
  expect(row.box).toHaveLength(4);
  const off = await run(null, { 'reading.videoTextAuto': false });
  expect(off.result).toMatchObject({ skip: 'disabled' });
  const forced = await run({ force: true }, { 'reading.videoTextAuto': false });
  expect(forced.result.doc.ocr.toLowerCase()).toContain('disk quota');
  // > 20 min without force: not automatic
  expect((await page.evaluate(([row]) => window.__p09.call('runStage', 'video', { ...row, duration: 5000 }, new Blob([]), null, {}).then((x) => [x.applies, x.result]), [ROW]))).toEqual([false, { skip: 'E_TOO_LARGE', producer: 'webcodecs-tesseract-video' }]);
});

test('frameAt returns a still frame at the requested width; H.264 .mov needs a proprietary-codec build', async () => {
  test.setTimeout(120000);
  const f = await callWithFile(page, 'frameAt', 'video/clip.webm', 12, 320);
  expect(f).toMatchObject({ width: 320, height: 180 });
  expect(['image/webp', 'image/jpeg']).toContain(f.mime);
  expect(f.size).toBeGreaterThan(500);
  const mov = await callWithFile(page, 'videoText', 'video/Screen Recording 2024-06-02.mov', { duration: 20 }).catch((e) => String(e));
  if (process.env.SIFT_PW_CHANNEL === 'chrome') {
    expect(mov.frames.some((fr) => fr.lines.some((l) => /disk\s*quota/i.test(l.text)))).toBe(true);
  } else if (typeof mov === 'string') {
    expect(mov).toMatch(/E_CODEC|decode/);             // open-source Chromium: no H.264 -> E_CODEC, never a hang
  }
});

test('posterFrame (video thumbnails): skips the fixture\'s blank 10 s lead-in, picks a frame with the text', async () => {
  test.setTimeout(120000);
  const f = await callWithFile(page, 'posterFrame', 'video/clip.webm', 256);
  expect(f).toBeTruthy();
  expect(f.width).toBe(256);
  expect(['image/webp', 'image/jpeg']).toContain(f.mime);
  expect(f.t).toBeGreaterThanOrEqual(10);                      // 0-10 s is a plain near-white screen
  expect(f.std).toBeGreaterThan(4);                            // not a blank tile
  // frameAt at 2 s (the old thumbnail time) is the blank lead-in this replaces
  expect(log.requests.external()).toEqual([]);
});