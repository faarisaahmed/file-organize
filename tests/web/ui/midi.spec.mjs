// A MIDI file through the real app: found by a track name and by a lyric, played by the built-in synth, its facts and lyrics.
//   - browser engine: the real app over an OPFS folder (runs with the other specs)
//   - Mac engine: tests/e2e/test_mac_midi.py starts the headless app over a folder on the disk and runs this file with
//     SIFT_MAC_PAGE={port, cookie}
import { readFileSync } from 'node:fs';
import { test, expect } from 'playwright/test';
import { startServer, openApp, collectErrors, requestLog } from '../lib.mjs';

const MAC = process.env.SIFT_MAC_PAGE ? JSON.parse(process.env.SIFT_MAC_PAGE) : null;
const WALTZ = JSON.parse(readFileSync(new URL('../../vectors/midi.json', import.meta.url), 'utf8')).entries.find((e) => e.name === 'waltz').parts[0][0];

/** Keep the page's audio contexts, to see them run and close. */
const watchAudio = (page) => page.addInitScript(() => {
  globalThis.__audio = [];
  globalThis.AudioContext = class extends AudioContext { constructor(...a) { super(...a); globalThis.__audio.push(this); } };
});

async function flow(page) {
  const pane = page.locator('#view-preview');
  const search = async (q) => { await page.fill('#search-input', q); await page.press('#search-input', 'Enter'); };
  const row = page.locator('#results-list [role=option]').filter({ hasText: 'tune.mid' });
  const states = () => page.evaluate(() => globalThis.__audio.map((c) => c.state));
  const scrub = pane.locator('.pv-scrub');
  const now = async () => Number(await scrub.getAttribute('aria-valuenow'));
  const play = pane.locator('.pv-play');

  await search('glockenspiel');                                                     // a track name
  await expect(row).toHaveCount(1);
  await search('');
  await search('silver lantern');                                                   // a lyric
  await expect(row).toHaveCount(1);
  await row.click();
  await expect(pane.locator('.pv-midi .pv-ctl')).toBeVisible();
  await expect(pane.locator('.pv-end')).toHaveText('0:07');
  await expect(pane.locator('.pv-midifacts')).toContainText('120 BPM (120 to 150)');
  await expect(pane.locator('.pv-midifacts')).toContainText('G major');
  await expect(pane.locator('.pv-midifacts')).toContainText('Glockenspiel lead, Low strings');
  await expect(pane.locator('.pv-midifacts')).toContainText('String Ensemble 1, Drums, Glockenspiel');
  await expect(pane.locator('.pv-seg-text')).toHaveText(['The silver lantern burns', 'over the quay']);
  await expect(pane.locator('.pv-seg.hit')).toHaveCount(1);
  await expect(pane.locator('.pv-tick')).toHaveCount(1);
  await expect(pane.getByText(/speech model|listening|can't play/)).toHaveCount(0);
  expect(await states(), 'no sound device before the first play').toEqual([]);

  // play, pause, play on
  await play.click();
  await expect(play).toHaveAttribute('aria-label', 'Pause');
  await expect.poll(now).toBeGreaterThanOrEqual(1);
  expect(await states()).toEqual(['running']);
  await play.click();
  await expect(play).toHaveAttribute('aria-label', 'Play');
  const at = await scrub.getAttribute('aria-valuetext');
  await page.waitForTimeout(600);
  expect(await scrub.getAttribute('aria-valuetext')).toBe(at);
  expect(await states(), 'the device sleeps while paused').toEqual(['suspended']);

  // seek: keys, the bar, a line of the lyrics (which plays from there)
  await scrub.focus();
  await page.keyboard.press('Home');
  await page.keyboard.press('ArrowRight');
  await expect(scrub).toHaveAttribute('aria-valuetext', '0:05 of 0:07');
  const box = await scrub.boundingBox();
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect.poll(now).toBe(4);
  await pane.locator('.pv-seg').nth(1).click();
  await expect(play).toHaveAttribute('aria-label', 'Pause');
  await expect.poll(now).toBeGreaterThanOrEqual(3);
  await expect(pane.locator('.pv-seg').nth(1)).toHaveClass(/playing/);
  await expect(play, 'it stops by itself at the end').toHaveAttribute('aria-label', 'Play', { timeout: 15000 });
  await expect(scrub).toHaveAttribute('aria-valuetext', '0:07 of 0:07');

  // closing the preview stops the sound
  await play.click();
  await expect(play).toHaveAttribute('aria-label', 'Pause');
  await expect.poll(states).toEqual(['running']);
  await page.evaluate(() => __sift.store.set({ previewId: null, selection: new Set() }));
  await expect(pane.locator('.pv-midi')).toHaveCount(0);
  await expect.poll(states).toEqual(['closed']);
}

test('browser engine: a MIDI file is found by its words and plays', async ({ page }) => {
  test.skip(Boolean(MAC), 'the run for the Mac engine');
  test.setTimeout(120000);
  await watchAudio(page);
  const srv = await startServer();
  try {
    const app = await openApp(page, srv, { engine: 'web' });
    await page.evaluate(async (b64) => {
      const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('Songs', { create: true });
      const put = async (name, data) => { const w = await (await dir.getFileHandle(name, { create: true })).createWritable(); await w.write(data); await w.close(); };
      await put('tune.mid', Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));
      await put('note.txt', 'a plain note about the harbour');
      await __sift.engine.addRoot({ source: 'handle', handle: dir });
      __sift.store.set({ sheet: null });
    }, WALTZ);
    await expect.poll(() => page.evaluate(async () => (await __sift.engine.search('lantern', { mode: 'submit' }).catch(() => ({ hits: [] }))).hits.map((x) => x.name)), { timeout: 60000 }).toEqual(['tune.mid']);
    await page.evaluate(() => __sift.store.set({ sheet: null }));
    const state = await page.evaluate(async () => {
      const [hit] = (await __sift.engine.search('lantern', { mode: 'submit' })).hits;
      const { duration, mime, stages } = await __sift.engine.getFile(hit.id);
      return { duration, mime, speech: stages.speech, blocked: Object.keys((await __sift.engine.status()).queue.blockedByReason).filter((k) => k.includes('whisper')) };
    });
    expect(state).toEqual({ duration: 7.2, mime: 'audio/midi', blocked: [] });
    await flow(page);
    expect(app.errors).toEqual([]);
    expect(app.requests.external()).toEqual([]);
  } finally { await srv.close(); }
});

test('Mac engine: a MIDI file is found by its words and plays', async ({ page, context }) => {
  test.skip(!MAC, 'needs the Mac app: tests/e2e/test_mac_midi.py');
  test.setTimeout(120000);
  await watchAudio(page);
  const origin = `http://127.0.0.1:${MAC.port}`;
  const [name, value] = MAC.cookie.split('=');
  await context.addCookies([{ name, value, domain: '127.0.0.1', path: '/', httpOnly: true, sameSite: 'Strict' }]);
  const errors = collectErrors(page);
  const requests = requestLog(page, origin);
  await page.goto(`${origin}/`);
  await page.waitForFunction(() => globalThis.__sift && globalThis.__sift.ready === true, null, { timeout: 30000 });
  await page.evaluate(() => __sift.store.set({ sheet: null }));
  await flow(page);
  expect(errors).toEqual([]);
  expect(requests.external()).toEqual([]);
});

test('the synth makes sound: every instrument and the drums, clean and within range', async ({ page }) => {
  test.skip(Boolean(MAC), 'no engine needed');
  const srv = await startServer();
  try {
    await openApp(page, srv, { fake: { kind: 'web' } });
    const r = await page.evaluate(async (b64) => {
      const at = (p) => import(new URL(p, document.baseURI).href);
      const { createBus, playNotes } = await at('ui/views/preview/_synth.js');
      const midi = await at('engine/core/midi.js');
      /** Loudness (RMS), peak and bad samples of [from, to) seconds. */
      const render = async (notes, secs, windows = [[0, secs]]) => {
        const ctx = new OfflineAudioContext(2, secs * 44100, 44100);
        playNotes(ctx, createBus(ctx).bus, notes, 0, 0, Infinity, { i: 0, voices: new Set() });
        const buf = await ctx.startRendering();
        return windows.map(([a, b]) => {
          let sum = 0; let peak = 0; let bad = 0; let n = 0;
          for (const c of [0, 1]) for (const v of buf.getChannelData(c).subarray(a * 44100, b * 44100)) { n++; if (!Number.isFinite(v)) bad++; sum += v * v; peak = Math.max(peak, Math.abs(v)); }
          return { rms: Math.sqrt(sum / n), peak, bad };
        });
      };
      const note = (o) => ({ t: 0, end: 0.5, ch: 0, key: 60, vel: 0.8, prog: 0, vol: 0.8, pan: 0, ...o });
      const voices = [];
      for (let f = 0; f < 16; f++) voices.push((await render([note({ prog: f * 8 })], 3, [[0, 0.5], [2.8, 3]])));
      const drums = [];
      for (const key of [35, 38, 42, 45, 49, 56, 75]) drums.push((await render([note({ ch: 9, key })], 1))[0]);
      const sink = {};
      midi.parse(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)), false, sink);
      const [song] = await render(midi.notesOf(sink), 8);
      const [wall] = await render(Array.from({ length: 2000 }, (_, i) => note({ key: 30 + (i % 70), prog: 56, vel: 1, vol: 1, end: 2 })), 2);
      const [left] = await render([note({ pan: -1 }), note({ t: 1, end: 1.5, pan: 1 })], 2);
      return { voices, drums, song, wall, left };
    }, WALTZ);
    console.log('levels', JSON.stringify(r));
    for (const [i, [during, after]] of r.voices.entries()) {
      expect(during.rms, `family ${i}`).toBeGreaterThan(0.004);
      expect(after.rms, `family ${i} ends`).toBeLessThan(0.001);
    }
    for (const x of [...r.voices.flat(), ...r.drums, r.song, r.wall, r.left]) { expect(x.bad).toBe(0); expect(x.peak).toBeLessThanOrEqual(1); }
    for (const x of r.drums) expect(x.peak).toBeGreaterThan(0.01);
    for (const x of [r.song, r.left]) expect(x.rms).toBeGreaterThan(0.01);
    // no family drowns the others
    const loud = r.voices.map(([x]) => x.rms);
    expect(Math.max(...loud) / Math.min(...loud)).toBeLessThan(6);
  } finally { await srv.close(); }
});
