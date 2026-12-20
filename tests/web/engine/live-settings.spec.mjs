// Settings act without a reload, through the real WebEngine + leader (docs/SPEC.md §6.10.2, §7.7): turning the
// names-only defaults off and on re-evaluates every root at once (a .env file becomes readable, then private again
// with its text cleared), and queue.paused set through setSettings pauses and resumes the scheduler. Chromium.
import { test, expect } from 'playwright/test';
import { startServer } from '../lib.mjs';
import { routeFixtures, openHarness, startEngine, clearOrigin } from './_browser.mjs';

let srv;
test.beforeAll(async () => { srv = await startServer(); });
test.afterAll(async () => { if (srv) await srv.close(); });
test.beforeEach(async ({ context, page }) => { await routeFixtures(context); await clearOrigin(page, srv); });

test('privacy.sensitiveDefaults and queue.paused take effect at once', async ({ page }) => {
  await openHarness(page, srv);
  await startEngine(page);
  const r = await page.evaluate(async () => {
    const e = window.__p07.engine;
    const until = async (fn, ms = 20000) => {
      const end = Date.now() + ms;
      for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('timed out'); await new Promise((res) => setTimeout(res, 100)); }
    };
    const sens = async () => (await window.__p07.q("SELECT sensitivity FROM files WHERE rel_path = '.env'"))[0]?.sensitivity;
    const out = {};
    const dir = await window.__p07.tree('Docs', { '.env': 'SECRET_TOKEN=lighthouse', 'notes.txt': 'plain notes' });
    await e.addRoot({ source: 'handle', handle: dir });
    await window.__p07.flush();
    out.first = await sens();
    await e.setSettings({ 'privacy.sensitiveDefaults': false });
    await until(async () => (await sens()) === 0);
    out.off = await sens();
    // now readable: the (fake) text stage extracts it; then the defaults come back: private again, text gone
    const content = async () => (await window.__p07.q("SELECT d.content FROM doc_text d JOIN files f ON f.id = d.file_id WHERE f.rel_path = '.env'"))[0]?.content ?? '';
    out.offContent = await until(content);
    await e.setSettings({ 'privacy.sensitiveDefaults': true });
    await until(async () => (await sens()) === 1);
    out.on = await sens();
    out.content = await content();
    out.tasks = (await window.__p07.q("SELECT count(*) AS n FROM tasks t JOIN files f ON f.id = t.file_id WHERE f.rel_path = '.env'"))[0].n;
    // pause / resume through setSettings reach the scheduler
    await e.setSettings({ 'queue.paused': true });
    out.paused = await until(async () => { const q = (await e.status()).queue; return q.paused ? q : null; });
    await e.setSettings({ 'queue.paused': false });
    out.resumed = await until(async () => { const q = (await e.status()).queue; return q.paused ? null : q; });
    return out;
  });
  expect(r.first).toBe(1);
  expect(r.off).toBe(0);
  expect(r.offContent).toBe('SECRET_TOKEN=lighthouse');
  expect(r.on).toBe(1);
  expect(r.content).toBe('');
  expect(r.tasks).toBe(0);
  expect(r.paused).toMatchObject({ paused: true, pauseReason: 'user' });
  expect(r.resumed).toMatchObject({ paused: false, pauseReason: null });
});
