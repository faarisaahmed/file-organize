// Inspector and Quick Look against the FakeEngine (docs/V2-PLAN.md §3.5.8, §3.5.9): section order, "Why it matched"
// first, the .mov element, player ticks, timeline seek, selection summary, rename suggestion, Quick Look open /
// navigate / close with focus, native Quick Look on the Mac. Owner: W2-PREVIEW.
import { test, expect } from 'playwright/test';
import { startServer, openApp } from '../lib.mjs';

let srv;
test.beforeAll(async () => { srv = await startServer(); });
test.afterAll(async () => { if (srv) await srv.close(); });
test.use({ viewport: { width: 1280, height: 900 } });

const search = async (page, text) => {
  await page.fill('#search-input', text);
  await page.press('#search-input', 'Enter');
};
const row = (page, id) => page.locator(`#results-list [role=option][data-id="${id}"]`);
const store = (page, k) => page.evaluate((key) => __sift.store.get(key), k);
/** A silent WAV of `secs` seconds for every audio and video file (blob: is allowed by media-src). */
const playable = (page, secs = 10) => page.evaluate((s) => {
  const n = 8000 * s;
  const v = new DataView(new ArrayBuffer(44 + n * 2));
  const str = (o, t) => { for (let i = 0; i < t.length; i++) v.setUint8(o + i, t.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); str(8, 'WAVEfmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, 8000, true); v.setUint32(28, 16000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); str(36, 'data'); v.setUint32(40, n * 2, true);
  const url = URL.createObjectURL(new Blob([v.buffer], { type: 'audio/wav' }));
  const e = __siftFake; const orig = e.mediaUrl.bind(e);
  e.mediaUrl = async (id) => (['audio', 'video'].includes(e.state.files.find((f) => f.id === id).kind) ? url : orig(id));
}, secs);

test('order: header, why it matched, media, facts, tags; the why card is in view for code, a PDF and a scan', async ({ page }) => {
  const app = await openApp(page, srv, { fake: { kind: 'web' } });
  for (const [q, id] of [['parse_invoice', 6], ['invoice', 4], ['lease', 5]]) {
    await search(page, q);
    await row(page, id).click();
    await expect(page.locator('.pv-loading')).toHaveCount(0);
    await expect(page.locator('.pv-facts')).toBeVisible();
    const at = await page.evaluate(() => ['.pv-head', '.pv-meta', '.pv-whycard', '.pv-mediaslot', '.pv-facts', '.pv-tags']
      .map((s) => document.querySelector(`#view-preview ${s}`).getBoundingClientRect().top));
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    await expect(page.locator('#view-preview .pv-why-item').first()).toBeInViewport({ ratio: 1 });
    expect(await page.locator('#view-preview').evaluate((el) => el.scrollTop)).toBe(0);
  }
  expect(app.errors).toEqual([]);
});

test('why card: at most three rows, "+N more" shows the rest; a code match shows its source line', async ({ page }) => {
  const app = await openApp(page, srv, { fake: { kind: 'web' } });
  await search(page, 'parse_invoice');
  await row(page, 6).click();
  await expect(page.locator('.pv-why-snip.mono').first()).toHaveText('def parse_invoice(text: str) -> list[InvoiceLine]:');
  await page.evaluate(() => {
    const e = __siftFake; const orig = e.matches.bind(e);
    e.matches = async (id, q, o) => (id === 12 ? Array.from({ length: 6 }, (_, i) => ({ kind: 'text', col: 'content', snippetHtml: `line ${i} <mark>ferry</mark>`, charStart: 85 })) : orig(id, q, o));
  });
  await search(page, 'ferry');
  await row(page, 12).click();
  await expect(page.locator('#pv-title')).toContainText('Trip Notes');
  await expect(page.locator('.pv-why-item:visible')).toHaveCount(3);
  await page.locator('.pv-why-more').click();
  await expect(page.locator('.pv-why-item:visible')).toHaveCount(6);
  await expect(page.locator('.pv-why-more')).toHaveCount(0);
  expect(app.errors).toEqual([]);
});

test('a hit found by meaning shows its reason although the words are not in the file', async ({ page }) => {
  const app = await openApp(page, srv, { fake: { kind: 'web' } });
  await search(page, 'ferry');
  await expect(row(page, 12)).toBeVisible();
  await page.evaluate(() => {
    __siftFake.matches = async () => [];
    const r = __sift.store.get('result');
    __sift.store.set({ result: { ...r, hits: r.hits.map((x) => ({ ...x, reason: { kind: 'meaning', snippetHtml: 'Boat times to the island' } })) }, previewId: null });       // the first hit was previewed already
  });
  await row(page, 12).click();
  await expect(page.locator('.pv-why-label')).toHaveText('Similar meaning');
  await expect(page.locator('.pv-why-snip')).toHaveText('Boat times to the island');
  expect(app.errors).toEqual([]);
});

test('.mov: the video element is mounted whatever canPlayType says, and gives way only on its error event', async ({ page }) => {
  await page.addInitScript(() => { HTMLMediaElement.prototype.canPlayType = () => ''; });
  const app = await openApp(page, srv, { fake: { kind: 'web' } });
  await playable(page, 42);
  await search(page, 'staging');
  await row(page, 11).click();
  const video = page.locator('#view-preview video.pv-player');
  await expect(video).toHaveCount(1);
  await expect(page.locator('#view-preview .pv-cantplay')).toHaveCount(0);
  // a match on screen: the film stands at it, so the words are in the picture; one that is said: two seconds before
  await expect.poll(() => video.evaluate((v) => v.readyState)).toBeGreaterThan(0);
  const cue = await page.evaluate(async () => {
    const { cueTime } = await import(new URL('ui/views/preview/video.js', document.baseURI).href);
    const t = (await __siftFake.matches(11, 'staging'))[0].t;
    const seen = ((await __siftFake.getText(11, { col: 'ocr', q: 'staging' })).segments || []).some((s) => Math.abs(s.t - t) < 0.5);
    return { t, seen, cue: cueTime(t, seen ? [{ kind: 'ocr', hit: true, t }] : []) };
  });
  expect(cue.cue).toBe(cue.seen ? cue.t : Math.max(0, cue.t - 2));
  await expect.poll(() => video.evaluate((v) => v.currentTime)).toBeCloseTo(cue.cue, 0);
  // Sift's own player, not the browser's: ticks at the matches, sound, a click on the picture plays and pauses
  expect(await video.evaluate((v) => v.controls)).toBe(false);
  const bar = page.locator('#view-preview .pv-video .pv-ctl');
  await expect(bar).toBeVisible();
  await expect(bar.locator('.pv-tick').first()).toBeAttached();
  await bar.locator('.pv-mute').click();
  expect(await video.evaluate((v) => v.muted)).toBe(true);
  await expect(bar.locator('.pv-mute')).toHaveAttribute('aria-label', 'Turn sound on');
  await video.click();
  await expect(bar.locator('.pv-play')).toHaveAttribute('aria-label', 'Pause');
  const from = await video.evaluate((v) => v.currentTime);
  await expect.poll(() => video.evaluate((v) => v.currentTime)).toBeGreaterThan(from + 0.3);
  await video.click();
  await expect(bar.locator('.pv-play')).toHaveAttribute('aria-label', 'Play');
  await video.evaluate((v) => v.dispatchEvent(new Event('error')));
  await expect(video).toHaveCount(0);
  await expect(bar).toHaveCount(0);
  await expect(page.locator('#view-preview .pv-cantplay')).toContainText("can't play here");
  await expect(page.locator('#view-preview .pv-seg').first()).toBeVisible();
  expect(app.errors).toEqual([]);
});

test('audio player: a tick at every match, a slider with keys, timeline seek, playing time', async ({ page }) => {
  const app = await openApp(page, srv, { fake: { kind: 'web' } });
  await playable(page, 10);
  await search(page, 'lighthouse');
  await row(page, 9).click();
  const audio = page.locator('#view-preview audio');
  await expect.poll(() => audio.evaluate((a) => a.readyState)).toBeGreaterThan(0);
  const tick = page.locator('#view-preview .pv-tick');
  await expect(tick).toHaveCount(1);
  await expect.poll(() => tick.evaluate((el) => Math.round(parseFloat(el.style.left)))).toBe(31);      // 3.1 s of 10 s
  await expect(page.locator('#view-preview .pv-seg.hit')).toHaveCount(1);
  const scrub = page.locator('#view-preview .pv-scrub');
  await expect(scrub).toHaveAttribute('role', 'slider');
  await scrub.focus();
  await page.keyboard.press('Home');
  await page.keyboard.press('ArrowRight');
  await expect.poll(() => audio.evaluate((a) => a.currentTime)).toBeCloseTo(5, 1);
  await expect(scrub).toHaveAttribute('aria-valuetext', '0:05 of 0:10');
  await page.keyboard.press('ArrowLeft');
  await expect.poll(() => audio.evaluate((a) => a.currentTime)).toBeCloseTo(0, 1);
  expect(await store(page, 'previewId')).toBe(9);
  // the row: seeks to its time and plays; its own row is marked as playing
  await page.locator('#view-preview .pv-seg').nth(1).click();
  await expect.poll(() => audio.evaluate((a) => a.currentTime)).toBeGreaterThanOrEqual(3);
  await expect(page.locator('#view-preview .pv-seg').nth(1)).toHaveClass(/playing/);
  await expect(page.locator('#view-preview .pv-play')).toHaveAttribute('aria-label', 'Pause');
  await page.locator('#view-preview .pv-play').click();
  await expect.poll(() => audio.evaluate((a) => a.paused)).toBe(true);
  expect(app.errors).toEqual([]);
});

test('several files: summary, partial tags, actions; back to one file', async ({ page }) => {
  const app = await openApp(page, srv, { fake: { kind: 'mac' } });
  await search(page, 'invoice');
  await row(page, 4).click();
  await expect(page.locator('#pv-title')).toBeVisible();
  await row(page, 6).click({ modifiers: ['ControlOrMeta'] });
  await expect(page.locator('#pv-multi-title')).toHaveText('2 files');
  await expect(page.locator('.pv-multi-sum')).toContainText('1 PDF, 1 code file');
  await expect(page.locator('.pv-stack-item')).toHaveCount(2);
  const partial = page.locator('.pv-multi .chip.partial', { hasText: 'receipts' });
  await expect(partial).toContainText('1');
  await partial.click();
  await expect(page.locator('.pv-multi .chip.tag', { hasText: 'receipts' })).toBeVisible();
  await expect(page.locator('.pv-big[data-act=rename]')).toHaveText('Rename…');
  await page.locator('.pv-big[data-act=tag]').click();
  await expect.poll(() => page.evaluate(() => (__sift.store.get('popover') || {}).kind)).toBe('tag');
  await page.keyboard.press('Escape');
  await row(page, 4).click();
  await expect(page.locator('#pv-title')).toContainText('Invoice');
  await expect(page.locator('.pv-multi')).toHaveCount(0);
  expect(app.errors).toEqual([]);
});

test('a file with an unclear name keeps it: no made-up title, no question about renaming', async ({ page }) => {
  const app = await openApp(page, srv, { fake: { kind: 'mac' } });
  await search(page, 'wifi password');
  await row(page, 1).click();
  const name = await page.evaluate(() => __siftFake.state.files.find((f) => f.id === 1).name);
  await expect(page.locator('#pv-title')).toHaveText(name);
  await expect(page.locator('#view-preview')).not.toContainText(/Rename to/);
  expect(await page.evaluate(() => __siftFake.calls.filter((c) => c.method === 'suggestNames').length)).toBe(0);
  expect(app.errors).toEqual([]);
});

test('Quick Look: Space opens a modal dialog, arrows move, Tab stays inside, Space and Esc close, focus returns', async ({ page }) => {
  const app = await openApp(page, srv, { fake: { kind: 'web' } });
  await search(page, 'invoice');
  await row(page, 4).click();
  await expect(page.locator('#results-list')).toBeFocused();
  await page.keyboard.press('Space');
  const dlg = page.locator('#view-quicklook [role=dialog]');
  await expect(dlg).toBeVisible();
  await expect(dlg).toHaveAttribute('aria-modal', 'true');
  await expect(dlg).toHaveAccessibleName(/Invoice/);
  await expect(dlg.locator('.pv-page')).toBeVisible();
  await expect(dlg.locator('.ql-count')).toHaveText('1 of 2');
  await expect(dlg).toBeFocused();
  await dlg.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));      // the zoom's spring overshoots a little
  const box = await dlg.boundingBox();
  expect(box.width).toBeLessThanOrEqual(1280 * 0.92 + 1);
  expect(box.height).toBeLessThanOrEqual(900 * 0.88 + 1);
  await page.keyboard.press('ArrowRight');
  await expect(dlg.locator('.ql-title')).toHaveText('parse_invoice.py');
  await expect(dlg.locator('.pv-code')).toBeVisible();
  await expect(dlg.locator('.ql-count')).toHaveText('2 of 2');
  expect(await store(page, 'previewId')).toBe(6);
  for (let i = 0; i < 8; i++) {
    await page.keyboard.press('Tab');
    expect(await page.evaluate(() => Boolean(document.activeElement.closest('#view-quicklook [role=dialog]')))).toBe(true);
  }
  for (let i = 0; i < 8; i++) {
    await page.keyboard.press('Shift+Tab');
    expect(await page.evaluate(() => Boolean(document.activeElement.closest('#view-quicklook [role=dialog]')))).toBe(true);
  }
  await page.evaluate(() => document.querySelector('#view-quicklook [role=dialog]').focus());
  await page.keyboard.press('Space');
  await expect(page.locator('#view-quicklook .ql')).toHaveCount(0);
  expect(await store(page, 'quicklook')).toBeNull();
  await expect(page.locator('#results-list')).toBeFocused();
  await expect(page.locator('#pv-title')).toContainText('parse_invoice');      // the inspector caught up
  await page.keyboard.press('Space');
  await expect(dlg).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('#view-quicklook .ql')).toHaveCount(0);
  await expect(page.locator('#results-list')).toBeFocused();
  expect(await store(page, 'previewId')).toBe(6);
  expect(app.errors).toEqual([]);
});

test('Quick Look: a click on the picture opens it, a click on the scrim closes it; app shortcuts rest', async ({ page }) => {
  const app = await openApp(page, srv, { fake: { kind: 'web' } });
  await search(page, 'wifi password');
  await row(page, 1).click();
  await page.locator('#view-preview .pv-img').click();
  const dlg = page.locator('#view-quicklook [role=dialog]');
  await expect(dlg.locator('.pv-img')).toBeVisible();
  await expect(dlg.locator('.pv-box')).toHaveCount(1);
  await page.keyboard.press('/');
  await expect(page.locator('#search-input')).not.toBeFocused();
  await expect(dlg).toBeVisible();
  await page.mouse.click(4, 4);
  await expect(page.locator('#view-quicklook .ql')).toHaveCount(0);
  expect(app.errors).toEqual([]);
});

test('Mac: Space keeps the native Quick Look, Reveal is offered', async ({ page }) => {
  const app = await openApp(page, srv, { fake: { kind: 'mac' } });
  await search(page, 'invoice');
  await row(page, 4).click();
  await expect(page.locator('#view-preview .pv-reveal')).toBeVisible();
  await expect(page.locator('#results-list')).toBeFocused();
  await page.keyboard.press('Space');
  await expect.poll(() => page.evaluate(() => __siftFake.calls.filter((c) => c.method === 'quickLook').map((c) => c.args[0]))).toEqual([4]);
  await expect(page.locator('#view-quicklook [role=dialog]')).toHaveCount(0);
  expect(await store(page, 'quicklook')).toBeNull();
  expect(app.errors).toEqual([]);
});

test('reduced motion: Quick Look and the match outline do not move', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const app = await openApp(page, srv, { fake: { kind: 'web' } });
  await search(page, 'wifi password');
  await row(page, 1).click();
  await expect(page.locator('#view-preview .pv-box')).toHaveCount(1);
  expect(await page.locator('#view-preview .pv-box').evaluate((el) => getComputedStyle(el, '::before').animationName)).toBe('none');
  await page.locator('#results-list').focus();
  await page.keyboard.press('Space');
  const dlg = page.locator('#view-quicklook [role=dialog]');
  await expect(dlg).toBeVisible();
  const moved = await dlg.evaluate((el) => el.getAnimations().some((a) => a.effect.getKeyframes().some((k) => k.transform && k.transform !== 'none')));
  expect(moved).toBe(false);
  expect(app.errors).toEqual([]);
});

test('opening the file that plays pauses it here; opening another one does not', async ({ page }) => {
  const app = await openApp(page, srv, { fake: { kind: 'mac' } });
  await playable(page, 30);
  await search(page, 'lighthouse');
  await row(page, 9).click();
  const audio = page.locator('#view-preview audio');
  await expect.poll(() => audio.evaluate((a) => a.readyState)).toBeGreaterThan(0);
  const play = page.locator('#view-preview .pv-play');
  await play.click();
  await expect.poll(() => audio.evaluate((a) => a.paused)).toBe(false);
  await page.evaluate(async () => { const m = await import(new URL('ui/views/preview/_common.js', document.baseURI).href); await m.openFile({ engine: __sift.engine, store: __sift.store, actions: { toast() {} } }, 10); });
  expect(await audio.evaluate((a) => a.paused)).toBe(false);
  await page.locator('#view-preview .pv-open').click();
  await expect.poll(() => audio.evaluate((a) => a.paused)).toBe(true);
  await expect(play).toHaveAttribute('aria-label', 'Play');
  expect(app.errors).toEqual([]);
});
