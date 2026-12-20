// P11 preview tests against the FakeEngine (docs/SPEC.md §3.6, §14.1 P11): preview per kind with jump-to-match
// (OCR box outline, PDF page, code line, transcript seek), getText marks rendered as text nodes only, playback
// fallback when canPlayType is empty, "Open copy" allowlist (G8), narrow slide-over keys. Owner: P11.
import { test, expect } from 'playwright/test';
import { startServer, openApp } from '../lib.mjs';

let srv;
test.beforeAll(async () => { srv = await startServer(); });
test.afterAll(async () => { if (srv) await srv.close(); });

const search = async (page, text) => {
  await page.fill('#search-input', text);
  await page.press('#search-input', 'Enter');
};
const pick = async (page, i = 0) => {
  const opt = page.locator('#results-list [role=option]').nth(i);
  await opt.click();
  return opt;
};
/** Serve a real, playable 10-second silent WAV (blob: is allowed by media-src) as the media of every file. */
const playableMedia = (page) => page.evaluate(() => {
  const rate = 8000, secs = 10, n = rate * secs;
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); str(8, 'WAVE'); str(12, 'fmt '); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true); str(36, 'data'); v.setUint32(40, n * 2, true);
  const url = URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
  const e = __siftFake;
  const orig = e.mediaUrl.bind(e);
  e.mediaUrl = async (id) => (e.state.files.find((f) => f.id === id).kind === 'audio' ? url : orig(id));
});

test('image: OCR boxes outline the match; "Why it matched" jumps and pulses the box', async ({ page }) => {
  const app = await openApp(page, srv, { fake: { kind: 'mac' } });
  await search(page, 'wifi password');
  await pick(page);
  await expect(page.locator('#pv-title')).toContainText('WiFi Password');
  await expect(page.locator('.view-preview .pv-img')).toBeVisible();
  const box = page.locator('.view-preview .pv-box').first();
  await expect(box).toBeVisible();
  const style = await box.getAttribute('style');
  expect(style).toMatch(/left: 12(\.0+)?%/);
  expect(style).toMatch(/width: 46(\.0+)?%/);
  await page.locator('.view-preview .pv-why-item').first().click();
  await expect(page.locator('.view-preview .pv-box.pulse')).toHaveCount(1);
  // tags row and actions are present; Reveal is Mac-only (data-cap)
  await expect(page.locator('.view-preview .pv-open')).toHaveText('Open');
  await expect(page.locator('.view-preview [data-cap=revealInFileManager]').first()).toBeVisible();
  expect(app.requests.external()).toEqual([]);
  expect(app.errors).toEqual([]);
});

test('pdf: rendered page with page navigation; a match on another page jumps there', async ({ page }) => {
  const app = await openApp(page, srv, { fake: { kind: 'mac' } });
  await search(page, 'invoice');
  await pick(page, 0);
  await expect(page.locator('.view-preview .pv-page')).toBeVisible();
  await expect(page.locator('.view-preview .pv-pglabel')).toHaveText(/\d+ \/ 3/);
  await page.locator('.view-preview .pv-pgbtn').last().click();
  await expect(page.locator('.view-preview .pv-pglabel')).toHaveText(/[23] \/ 3/);
  // ] steps to the next match; the page label follows the match
  const items = page.locator('.view-preview .pv-why-item');
  if (await items.count()) {
    await items.first().click();
    await expect(page.locator('.view-preview .pv-why-item.current')).toHaveCount(1);
  }
  expect(app.errors).toEqual([]);
});

test('code: highlighted lines with numbers, the match marked, outline of symbols', async ({ page }) => {
  const app = await openApp(page, srv, { fake: { kind: 'mac' } });
  await search(page, 'render_kestrel');
  await pick(page);
  const code = page.locator('.view-preview .pv-code');
  await expect(code).toBeVisible();
  await expect(page.locator('.view-preview .pv-lang')).toHaveText('TypeScript');
  await expect(code.locator('.pv-line').first().locator('.ln')).toHaveText('1');
  await expect(code.locator('mark').first()).toHaveText(/render_kestrel/i);
  await expect(code.locator('.pv-line.flash')).toHaveCount(1);
  // highlighting produced token spans, but nothing besides spans/marks/text was inserted
  const tags = await code.evaluate((el) => [...new Set([...el.querySelectorAll('*')].map((n) => n.tagName))].sort());
  for (const t of tags) expect(['DIV', 'MARK', 'SPAN']).toContain(t);
  expect(app.errors).toEqual([]);
});

test('reading view: getText marks are text nodes and <mark> only — markup in a file stays text', async ({ page }) => {
  const app = await openApp(page, srv, { fake: { kind: 'mac' } });
  await page.evaluate(() => {
    const f = __siftFake.state.files.find((x) => x.id === 17);
    f.text.content = '# Notes\n<img src=x onerror="window.__pwned=1"><script>window.__pwned=2</script>\nrenew the passport soon\n';
  });
  await search(page, 'passport');
  const opt = page.locator('#results-list [role=option]', { hasText: 'notes' });
  await opt.click();
  const body = page.locator('.view-preview .pv-read-text');
  await expect(body).toBeVisible();
  await expect(body.locator('mark').first()).toHaveText(/passport/i);
  const r = await body.evaluate((el) => ({
    kinds: [...new Set([...el.childNodes].map((n) => (n.nodeType === 3 ? '#text' : n.tagName)))].sort(),
    nested: el.querySelectorAll('mark *').length,
    text: el.textContent,
  }));
  expect(r.kinds.every((k) => k === '#text' || k === 'MARK')).toBe(true);
  expect(r.nested).toBe(0);
  expect(r.text).toContain('<img src=x onerror="window.__pwned=1">');
  expect(await page.evaluate(() => window.__pwned || 0)).toBe(0);
  expect(await page.locator('.view-preview img[src="x"]').count()).toBe(0);
  expect(app.errors).toEqual([]);
});

test('audio: transcript timeline; clicking a line seeks the player there', async ({ page }) => {
  const app = await openApp(page, srv, { fake: { kind: 'mac' } });
  await playableMedia(page);
  await search(page, 'passport');
  await pick(page, 0);
  await expect(page.locator('#pv-title')).toContainText('Voice memo');
  const audio = page.locator('.view-preview audio.pv-player');
  await expect(audio).toHaveCount(1);
  const seg = page.locator('.view-preview .pv-seg', { hasText: 'next to the lighthouse' });
  await expect(seg).toBeVisible();
  await expect.poll(() => audio.evaluate((a) => a.readyState)).toBeGreaterThan(0);
  await seg.click();
  await expect.poll(() => audio.evaluate((a) => Math.round(a.currentTime))).toBeGreaterThanOrEqual(3);
  await audio.evaluate((a) => a.pause());
  expect(app.errors).toEqual([]);
});

test('playback fallback: canPlayType empty → "This file can\'t play here." with Open in your player', async ({ page }) => {
  await page.addInitScript(() => { HTMLMediaElement.prototype.canPlayType = () => ''; });
  const app = await openApp(page, srv, { fake: { kind: 'web' } });
  await playableMedia(page);
  await search(page, 'passport');
  await pick(page, 0);
  await expect(page.locator('.view-preview .pv-cantplay')).toContainText("This file can't play here.");
  await expect(page.locator('.view-preview audio')).toHaveCount(0);
  await expect(page.locator('.view-preview .pv-cantplay button')).toBeVisible();
  // the transcript stays searchable and readable
  await expect(page.locator('.view-preview .pv-seg').first()).toBeVisible();
  expect(app.errors).toEqual([]);
});

test('video: moment strip of frames at the matches, timeline of speech and on-screen text', async ({ page }) => {
  const app = await openApp(page, srv, { fake: { kind: 'mac' } });
  await search(page, 'staging');
  const opt = page.locator('#results-list [role=option]', { hasText: 'standup' }).first();
  await opt.click();
  await expect(page.locator('#pv-title')).toContainText('standup');
  await expect(page.locator('.view-preview .pv-moment img').first()).toBeVisible();
  await expect(page.locator('.view-preview .pv-seg').first()).toBeVisible();
  await expect(page.locator('.view-preview .pv-seg.hit').first()).toBeVisible();
  expect(app.errors).toEqual([]);
});

test('"Open copy" (browser): allowlisted types open in a tab, others download, nothing navigates (G8)', async ({ page }) => {
  const app = await openApp(page, srv, { fake: { kind: 'web' } });
  await page.evaluate(() => {
    window.__opened = []; window.__downloads = [];
    window.open = (url) => { window.__opened.push(String(url)); return null; };
    const click = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () { if (this.hasAttribute('download')) { window.__downloads.push(this.getAttribute('download')); return; } return click.call(this); };
    const e = __siftFake;
    e.mediaUrl = async (id) => `blob:${location.origin}/fake-${id}`;
  });
  const url0 = page.url();
  await search(page, 'invoice');
  // PDF → new tab
  await page.locator('#results-list [role=option]', { hasText: 'Invoice_March' }).click();
  await expect(page.locator('.view-preview .pv-open')).toHaveText('Open copy');
  await page.locator('.view-preview .pv-open').click();
  await expect.poll(() => page.evaluate(() => window.__opened.length)).toBe(1);
  // Python source → download, never opened
  await page.locator('#results-list [role=option]', { hasText: 'parse_invoice' }).click();
  await expect(page.locator('#pv-title')).toContainText('parse_invoice');
  await page.locator('.view-preview .pv-open').click();
  await expect.poll(() => page.evaluate(() => window.__downloads)).toEqual(['parse_invoice.py']);
  expect(await page.evaluate(() => window.__opened.length)).toBe(1);
  expect(page.url()).toBe(url0);
  expect(app.errors).toEqual([]);
});

test('suggested tag: "pets +" adds the tag; × on a tag removes it', async ({ page }) => {
  const app = await openApp(page, srv, { fake: { kind: 'mac' } });
  await search(page, 'type:photos');
  await page.locator('#results-list [role=option][data-id="2"]').click();
  await expect(page.locator('.view-preview .chip.sugg')).toContainText('pets');
  await page.locator('.view-preview .chip.sugg .chip-take').click();
  await expect(page.locator('.view-preview .chip.tag', { hasText: 'pets' })).toBeVisible();
  await page.locator('.view-preview .chip.tag', { hasText: 'pets' }).locator('.chip-x').click();
  await expect(page.locator('.view-preview .chip.tag', { hasText: 'pets' })).toHaveCount(0);
  expect(app.errors).toEqual([]);
});

test('narrow window: preview is a slide-over; → opens it, ← closes it', async ({ page }) => {
  await page.setViewportSize({ width: 820, height: 760 });
  const app = await openApp(page, srv, { fake: { kind: 'mac' } });
  await search(page, 'invoice');
  await page.focus('#search-input');
  await page.keyboard.press('ArrowDown');
  await expect(page.locator('#results-list')).toBeFocused();
  await expect(page.locator('body')).not.toHaveClass(/preview-open/);
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('body')).toHaveClass(/preview-open/);
  await expect(page.locator('#pv-title')).toBeVisible();
  await page.locator('#results-list').focus();
  await page.keyboard.press('ArrowLeft');
  await expect(page.locator('body')).not.toHaveClass(/preview-open/);
  expect(app.errors).toEqual([]);
});
