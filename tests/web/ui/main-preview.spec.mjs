// Preview tests against the FakeEngine (docs/SPEC.md §3.6, §14.1): preview per kind with jump-to-match (OCR box
// outline, PDF page, code line, transcript seek), getText marks rendered as text nodes only, playback fallback when
// the element reports an error, Open / Download (G8), narrow slide-over keys. Owner: W2-PREVIEW (was P11).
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
  await expect(page.locator('#pv-title')).toContainText('Screenshot 2026-11-02');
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

test('"Why it matched" heading: the [ ] step hint is two styled key caps, only when there is more than one match', async ({ page }) => {
  const app = await openApp(page, srv, { fake: { kind: 'mac' } });
  await search(page, 'wifi password');
  await pick(page);
  const head = page.locator('.view-preview h3.pv-h').filter({ hasText: 'Why it matched' });
  await expect(head).toBeVisible();
  expect(await page.locator('.view-preview .pv-why-item').count()).toBeGreaterThan(1);
  const caps = head.locator('.pv-keys kbd');
  await expect(caps).toHaveText(['[', ']']);
  // no bare bracket text in the heading itself: its own text nodes are only the title
  const own = await head.evaluate((el) => [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join(''));
  expect(own).toBe('Why it matched');
  // styled as key caps (border, padding), hidden from screen readers, with a tooltip
  const cap = await caps.first().evaluate((el) => { const cs = getComputedStyle(el); return { bw: cs.borderTopWidth, minW: cs.minWidth }; });
  expect(cap.bw).not.toBe('0px');
  expect(cap.minW).toBe('18px');
  await expect(head.locator('.pv-keys')).toHaveAttribute('aria-hidden', 'true');
  await expect(head.locator('.pv-keys')).toHaveAttribute('title', /step through/);
  // a single match: nothing to step through, no hint
  await search(page, 'dentist');
  await pick(page);
  await expect(page.locator('.view-preview .pv-why-item')).toHaveCount(1);
  await expect(page.locator('.view-preview h3.pv-h').filter({ hasText: 'Why it matched' })).toHaveText('Why it matched');
  await expect(page.locator('.view-preview .pv-keys')).toHaveCount(0);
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

test('playback: canPlayType is only a hint; the note with Open in your player comes with the error event', async ({ page }) => {
  await page.addInitScript(() => { HTMLMediaElement.prototype.canPlayType = () => ''; });
  const app = await openApp(page, srv, { fake: { kind: 'web' } });
  await playableMedia(page);
  await search(page, 'passport');
  await pick(page, 0);
  const audio = page.locator('.view-preview audio.pv-player');
  await expect(audio).toHaveCount(1);
  await expect.poll(() => audio.evaluate((a) => a.readyState)).toBeGreaterThan(0);
  await expect(page.locator('.view-preview .pv-cantplay')).toHaveCount(0);
  await audio.evaluate((a) => a.dispatchEvent(new Event('error')));
  await expect(page.locator('.view-preview .pv-cantplay')).toContainText("This file can't play here.");
  await expect(page.locator('.view-preview audio')).toHaveCount(0);
  await expect(page.locator('.view-preview .pv-ctl')).toHaveCount(0);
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

test('Open / Download (browser): engine.open decides tab or download, nothing navigates (G8)', async ({ page }) => {
  const app = await openApp(page, srv, { fake: { kind: 'web' } });
  await page.evaluate(() => {
    window.__opened = []; window.__downloads = []; window.__openCalls = [];
    window.open = (url) => { window.__opened.push(String(url)); return null; };
    const click = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () { if (this.hasAttribute('download')) { window.__downloads.push(this.getAttribute('download')); return; } return click.call(this); };
    const e = __siftFake;
    const open = e.open.bind(e);
    e.open = (id) => { window.__openCalls.push(id); return open(id); };
  });
  const url0 = page.url();
  const openBtn = page.locator('.view-preview .pv-open');
  await search(page, 'invoice');
  // PDF → new tab
  await page.locator('#results-list [role=option]', { hasText: 'Invoice_March' }).click();
  await expect(openBtn).toHaveText('Open');
  await expect(openBtn).toHaveAttribute('title', /copy in a new tab/);
  await openBtn.click();
  await expect.poll(() => page.evaluate(() => window.__opened.length)).toBe(1);
  expect(await page.evaluate(() => window.__openCalls)).toEqual([4]);
  // Python source → download, never opened
  await page.locator('#results-list [role=option]', { hasText: 'parse_invoice' }).click();
  await expect(page.locator('#pv-title')).toContainText('parse_invoice');
  await expect(openBtn).toHaveText('Download');
  await openBtn.click();
  await expect.poll(() => page.evaluate(() => window.__downloads)).toEqual(['parse_invoice.py']);
  expect(await page.evaluate(() => window.__opened.length)).toBe(1);
  // HEIC (a tab cannot show it) → download through the engine's rule, not a blank tab
  await search(page, 'sunset');
  await page.locator('#results-list [role=option][data-id="3"]').click();
  await expect(page.locator('#pv-title')).toContainText('IMG_4822.HEIC');
  await openBtn.click();
  await expect.poll(() => page.evaluate(() => window.__downloads)).toEqual(['parse_invoice.py', 'IMG_4822.HEIC']);
  expect(await page.evaluate(() => window.__opened.length)).toBe(1);
  expect(await page.evaluate(() => window.__openCalls)).toEqual([4, 6, 3]);
  // openFile itself never asks for a media URL (nothing to release) and never toasts on success
  const direct = await page.evaluate(async () => {
    const { openFile } = await import(new URL('ui/views/preview/_common.js', document.baseURI).href);
    const log = [];
    const engine = { capabilities: { openWithDefaultApp: false },
      open: async (id) => { log.push(['open', id]); return { opened: false, revealed: false, downloaded: true }; },
      mediaUrl: async (id) => { log.push(['mediaUrl', id]); return 'blob:x'; }, getFile: async (id) => { log.push(['getFile', id]); return {}; },
      markOpened: async (id) => { log.push(['markOpened', id]); } };
    const out = await openFile({ engine, actions: { toast: (m) => log.push(['toast', m]) } }, 23);
    return { out, log };
  });
  expect(direct).toEqual({ out: 'download', log: [['open', 23]] });
  // the engine refuses (file gone) → its message as a toast, nothing opened
  await page.evaluate(() => { __siftFake.opts.fail = { open: { code: 'E_NOT_FOUND', message: 'This file was moved or deleted.' } }; });
  await openBtn.click();
  await expect(page.locator('.toast').last()).toContainText('This file was moved or deleted.');
  expect(await page.evaluate(() => window.__downloads.length)).toBe(2);
  expect(await page.evaluate(() => window.__opened.length)).toBe(1);
  expect(page.url()).toBe(url0);
  expect(app.errors).toEqual([]);
});

test('Open (Mac): engine.open then markOpened; a revealed risky type says "Shown in Finder"', async ({ page }) => {
  const app = await openApp(page, srv, { fake: { kind: 'mac' } });
  await page.evaluate(() => {
    const e = __siftFake;
    const open = e.open.bind(e);
    e.open = async (id) => (id === 6 ? (await open(id), { opened: false, revealed: true }) : open(id));
  });
  await search(page, 'invoice');
  await page.locator('#results-list [role=option]', { hasText: 'Invoice_March' }).click();
  await page.locator('.view-preview .pv-open').click();
  await expect.poll(() => page.evaluate(() => __siftFake.calls.filter((c) => c.method === 'markOpened').map((c) => c.args[0]))).toEqual([4]);
  await page.locator('#results-list [role=option]', { hasText: 'parse_invoice' }).click();
  await expect(page.locator('#pv-title')).toContainText('parse_invoice');
  await page.locator('.view-preview .pv-open').click();
  await expect(page.locator('.toast').last()).toContainText('Shown in Finder');
  expect(await page.evaluate(() => __siftFake.calls.filter((c) => c.method === 'open').map((c) => c.args[0]))).toEqual([4, 6]);
  expect(app.errors).toEqual([]);
});

test('suggested tag: the chip "+ pets" adds the tag; × on a tag removes it', async ({ page }) => {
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

test('narrow is < 1,000 px (§3.1): at 950 px the preview is a slide-over and Esc closes it', async ({ page }) => {
  await page.setViewportSize({ width: 950, height: 760 });
  const app = await openApp(page, srv, { fake: { kind: 'mac' } });
  expect(await page.evaluate(async () => (await import(new URL('ui/app.js', document.baseURI).href)).NARROW_PX)).toBe(1000);
  await search(page, 'invoice');
  await pick(page);
  await expect(page.locator('body')).toHaveClass(/preview-open/);
  expect(await page.locator('.view-preview').evaluate((el) => getComputedStyle(el).position)).toBe('fixed');
  await page.locator('#results-list').focus();
  await page.keyboard.press('Escape');
  await expect.poll(() => page.evaluate(() => __sift.store.get('previewId'))).toBeNull();
  // the selection survives: Esc closed the slide-over first
  expect(await page.evaluate(() => __sift.store.get('selection').size)).toBe(1);
  expect(app.errors).toEqual([]);
});

test('the ⌘K hint follows keys.isMac (the key actually bound), not the engine kind or the user agent', async ({ page }) => {
  await openApp(page, srv, { fake: { kind: 'mac' } });
  const isMac = await page.evaluate(async () => (await import(new URL('ui/keys.js', document.baseURI).href)).isMac);
  await expect(page.locator('.tb-kbd')).toHaveText(isMac ? '⌘K' : 'Ctrl K');
});

test('"Showing the first N characters of M" counts code points (§6.9)', async ({ page }) => {
  const app = await openApp(page, srv, { fake: { kind: 'mac' } });
  await page.evaluate(() => {
    const e = __siftFake;
    const orig = e.getText.bind(e);
    // 3 emoji = 6 UTF-16 units but 3 code points, out of 10 code points in all
    e.getText = async (id, opts) => (id === 12 ? { text: '😀😀😀', marks: [], segments: [], offset: 0, truncated: true, total: 10 } : orig(id, opts));
  });
  await search(page, 'ferry');
  await page.locator('#results-list [role=option][data-id="12"]').click();
  await expect(page.locator('.view-preview .pv-trunc')).toHaveText('Showing the first 3 characters of 10.');
  expect(app.errors).toEqual([]);
});
