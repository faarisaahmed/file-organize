// Browser end-to-end (docs/SPEC.md §14.4, P13): every fixture of tools/make_fixtures.py is findable by its CONTENT
// in the real browser app. Owner: P13 (browser).
//
// The real site (tools/build-site.mjs) is served by tools/dev-server.mjs with the real service worker (cross-origin
// isolated). The real BrowserEngine indexes the fixture folder with the self-hosted models:
//   - "drop":     the real fixture folder on disk is dropped on the Welcome sheet (CDP drag events with the path); the
//                 page gets a live File System Access handle from getAsFileSystemHandle(), so files keep their real
//                 dates (the Chromium path a user takes with Finder)
//   - "fsa":      the folder is an OPFS directory handed to the app by the test showDirectoryPicker shim (File System
//                 Access, read only), added through the Welcome sheet's "Choose a folder"
//   - "snapshot": showDirectoryPicker removed (Firefox/WebKit path); the Welcome sheet's webkitdirectory input gets
//                 the folder through setInputFiles (Playwright's file chooser)
// Models are installed through the real UI flow (the Welcome sheet's "Also turn speech and photos into searchable
// text" checkbox → downloadModels(['bundle']), fetched same-origin from the build). Every request of the browser
// context is recorded; any request that is not same-origin fails the test (and is aborted).
//
// Every manifest row runs (also rows the generator marks engines:["mac"]; only symlink rows are skipped, see NOT_WEB),
// plus EXTRA rows. A row's perEngine.web (tools/make_fixtures.py) replaces its query/expectation for this engine, with
// the documented reason (tests/e2e/rows.mjs); the report lists every such row. Text queries: the fixture is in the top 5 with the expected reason kind, a <mark> in the snippet,
// t within ±2 s, page and line exact, OCR box centre on the drawn text (as tests/py/e2e_mac_helper.check_entry).
// Filter-only queries (is:, lang:, date:) are ordered newest first, not by relevance: the fixture must be in the
// result set (same rule as the Mac test). mustNotMatch rows match nothing. Rows that need H.264/AAC run when the
// browser's WebCodecs decodes them (Playwright's Chromium 1200 does; else they are reported as skipped). Only the
// deliberately corrupt fixtures may end with failed tasks. The real UI then shows why-it-matched labels for a few rows.
//
//   npx playwright test tests/e2e/web-e2e.mjs                         # Playwright Chromium
//   SIFT_PW_CHANNEL=chrome npx playwright test tests/e2e/web-e2e.mjs  # installed Google Chrome
//   SIFT_E2E_MODE=drop|fsa|snapshot|all (default all); SIFT_FIXTURES=<dir> (default tests/_generated/fixtures)
import { readFileSync, writeFileSync } from 'node:fs';
import { test, expect } from 'playwright/test';
import {
  setupSite, guardNetwork, collectErrors, openRealApp, fillOpfsFolder, waitIdle, runQuery, fileDebug, manifest, pendingTasks,
} from '../web/e2e/setup.mjs';
import { forEngine } from './rows.mjs';

const MODE = process.env.SIFT_E2E_MODE || 'all';

// Manifest rows the browser cannot run, with the reason (every other row runs, including rows the generator marks
// engines:["mac"]: the browser engine reads those files too).
const NOT_WEB = [
  [(e) => e.file.startsWith('links/'), 'symlink: no browser API exposes symbolic links (File System Access and webkitdirectory skip them)'],
];
// Rows that need H.264 video or AAC audio: run when this browser's WebCodecs decodes them, otherwise reported as
// skipped with the reason.
const NEEDS_CODEC = (e) => (e.needs && /\.(mov|mp4|m4v)$/i.test(e.file) && 'h264') || (e.needs && /\.m4a$/i.test(e.file) && 'aac') || null;

// Rows beyond the manifest (same shape).
const EXTRA = [
  // words only spoken (no text anywhere else in the file)
  { file: 'audio/voice note.webm', query: 'said:passport', expect: { reasonKind: 'speech', t: 0 }, needs: 'model:whisper' },
  { file: 'audio/voice note.webm', query: 'blue drawer lighthouse', expect: { reasonKind: 'speech', t: 0 }, needs: 'model:whisper' },
  // text only on screen in a video
  { file: 'video/clip.webm', query: 'ocr:"disk quota exceeded"', expect: { reasonKind: 'video_text', t: 10 }, needs: 'video' },
  // text only visible in pictures, scoped to the OCR column
  { file: 'photos/IMG_5520.heic', query: 'ocr:harbour', expect: { reasonKind: 'photo_text' }, needs: 'ocr' },
  // code
  { file: 'code/main.go', query: 'lighthouse beacon', expect: { reasonKind: 'code' } },
  { file: 'code/parse_invoice.py', query: 'symbol:InvoiceTotals', expect: { reasonKind: 'code', line: 10 } },
  { file: 'code/kestrel.ts', query: 'lang:typescript kestrel', expect: { reasonKind: 'code' } },
  // documents
  { file: 'docs/page.html', query: 'ferry timetable change', expect: { reasonKind: 'text' } },
  // §14.3: the unnamed WhatsApp photo gets the smart title "Photo · 3 Mar 2024, 10:11 · …" (EXIF date and camera)
  { file: 'misc/WhatsApp Image 2024-03-03 at 10.11.12.jpeg', query: 'is:unnamed type:photo', expect: { reasonKind: null, smartTitle: 'Photo · 3 Mar 2024, 10:11 · ' } },
];

const SKIPPED = [];
const ALL = [];
for (const e of manifest().entries.map((x) => ({ ...forEngine(x, 'web'), src: 'manifest' })).concat(EXTRA.map((x) => ({ ...x, src: 'extra' })))) {
  const no = NOT_WEB.find(([f]) => f(e));
  if (no) SKIPPED.push({ row: e, reason: no[1] }); else ALL.push(e);
}

// Kinds that differ from the manifest on purpose: a names-only PEM key without an extension is 'text' by content
// in both engines' deep detection (P08 notes); the manifest gives the name-only kind.
const KIND_OK = { 'private/id_ed25519': 'text' };

const near = (a, b, tol) => typeof a === 'number' && Math.abs(a - b) <= tol;
const nfc = (s) => String(s).normalize('NFC');
/** OCR boxes are approximate: the centre of the engine's box must fall inside the drawn text's box (+ margin). */
function boxCentreInside(got, want, margin = 0.03) {
  const cx = got[0] + got[2] / 2; const cy = got[1] + got[3] / 2;
  const [x, y, w, h] = want;
  return x - margin <= cx && cx <= x + w + margin && y - margin <= cy && cy <= y + h + margin;
}

/** Check one row against a search result. @returns {string|null} failure text */
function check(row, res) {
  if (row.mustNotMatch) {
    const bad = res.hits.filter((h) => nfc(h.relPath) === nfc(row.file));
    return bad.length ? `must not match but found ${row.file} (${JSON.stringify(bad[0].reason)})` : null;
  }
  const idx = res.hits.findIndex((h) => nfc(h.relPath) === nfc(row.file));
  const want = row.expect || {};
  if (idx >= 0 && row.kind && res.hits[idx].kind !== row.kind && !(KIND_OK[nfc(row.file)] === res.hits[idx].kind)) {
    return `kind ${res.hits[idx].kind} != ${row.kind}`;
  }
  if (want.reasonKind == null) {
    // Filter-only queries (is:, lang:, date:) have no relevance: their rows are ordered newest first (§6.1 tier rule),
    // so "top 5" would test the fixture dates, not the filter (is:unnamed matches 9 fixtures and the WhatsApp photo,
    // dated 2024-03-03 by EXIF, is the oldest). The fixture must be in the filter's result set.
    if (idx < 0) return `${row.file} not matched by the filter (${res.total} results: ${res.hits.map((h) => h.relPath).join(' | ') || 'none'})`;
    if (want.smartTitle && !String(res.hits[idx].smartTitle || '').startsWith(want.smartTitle)) {
      return `smart title ${JSON.stringify(res.hits[idx].smartTitle)} does not start with ${JSON.stringify(want.smartTitle)}`;
    }
    return null;
  }
  if (idx < 0 || idx >= 5) {
    return `${row.file} not in top 5 (rank ${idx < 0 ? '-' : idx + 1}; top: ${res.hits.slice(0, 5).map((h) => h.relPath).join(' | ') || 'none'})`;
  }
  const r = res.hits[idx].reason;
  if (want.reasonKind != null) {
    if (!r || r.kind !== want.reasonKind) return `reason ${r ? r.kind : 'null'} != ${want.reasonKind} (${JSON.stringify(r)})`;
    if (want.t != null && !near(r.t, want.t, 2)) return `t ${r.t} not within ±2 s of ${want.t}`;
    if (want.page != null && r.page !== want.page) return `page ${r.page} != ${want.page}`;
    if (want.line != null && r.line !== want.line) return `line ${r.line} != ${want.line}`;
    if (Array.isArray(want.box) && !(Array.isArray(r.box) && boxCentreInside(r.box, want.box))) {
      return `box ${JSON.stringify(r.box)} not on the drawn text ${JSON.stringify(want.box)}`;
    }
    if (!/<mark>/.test(r.snippetHtml || '')) return `snippet has no <mark>: ${r.snippetHtml}`;
  }
  return null;
}

async function addFolderThroughWelcome(page, { mode, fxDir }) {
  const snapshot = mode === 'snapshot';
  const sheet = page.locator('.sheet, [role="dialog"]').filter({ hasText: 'Choose a folder' }).first();
  await expect(sheet).toBeVisible({ timeout: 30000 });
  // the bundle checkbox appears once the model list arrives (speech + photo labels, computed size)
  const box = page.locator('.welcome-speech input[type="checkbox"]');
  await expect(box).toBeVisible({ timeout: 30000 });
  await expect(box).toBeChecked();
  const choose = page.getByRole('button', { name: 'Choose a folder' }).first();
  if (mode === 'drop') {
    // a real folder on disk dropped on the Welcome sheet: CDP drag events carry the path, the page gets a live File
    // System Access handle from DataTransferItem.getAsFileSystemHandle() (the same as a Finder drop in Chrome)
    const zone = await page.locator('.drop-zone').first().boundingBox();
    const cdp = await page.context().newCDPSession(page);
    const data = { items: [], files: [fxDir], dragOperationsMask: 1 };
    const at = { x: Math.round(zone.x + zone.width / 2), y: Math.round(zone.y + zone.height / 2) };
    for (const type of ['dragEnter', 'dragOver', 'drop']) await cdp.send('Input.dispatchDragEvent', { type, ...at, data });
    await cdp.detach();
  } else if (snapshot) {
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), choose.click()]);
    await chooser.setFiles(fxDir);
  } else {
    await choose.click();
  }
}

for (const mode of ['drop', 'fsa', 'snapshot']) {
  if (MODE !== 'all' && MODE !== mode) continue;
  test.describe(`web e2e (${mode})`, () => {
    test.describe.configure({ mode: 'serial' });
    let env;
    test.beforeAll(async () => { env = await setupSite(); });
    test.afterAll(async () => { if (env) await env.close(); });

    test(`every fixture is findable by its content (${mode})`, async ({ browser }, testInfo) => {
      test.setTimeout(25 * 60000);
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'allow' });
      const net = await guardNetwork(context, env.srv.origin);
      // test hook with no replacement modules: the real engine, plus the read-only `_query` used for diagnostics
      await context.addInitScript(() => { window.__SIFT_TEST__ = {}; });
      if (mode === 'snapshot') {
        await context.addInitScript(() => {
          // the Firefox/WebKit path: no File System Access, folders come from <input webkitdirectory>
          try { delete Window.prototype.showDirectoryPicker; } catch { /* */ }
          try { delete window.showDirectoryPicker; } catch { /* */ }
        });
      }
      const page = await context.newPage();
      const errors = collectErrors(page);
      const log = (s) => { console.log(`[${mode}] ${s}`); };
      try {
        await openRealApp(page, env.srv);
        const info = await page.evaluate(() => ({
          coi: globalThis.crossOriginIsolated, sw: Boolean(navigator.serviceWorker.controller),
          caps: globalThis.__sift.engine.capabilities,
        }));
        expect(info.sw, 'service worker controls the page').toBe(true);
        expect(info.coi, 'cross-origin isolated').toBe(true);
        expect(info.caps.snapshotRoots).toBe(mode === 'snapshot');
        if (mode === 'fsa') log(`OPFS folder: ${JSON.stringify(await fillOpfsFolder(page, 'Sift fixtures', env.files, env.fxDir))}`);

        await addFolderThroughWelcome(page, { mode, fxDir: env.fxDir });
        const idle = await waitIdle(page, { log, timeoutMs: Number(process.env.SIFT_E2E_IDLE_MS) || 15 * 60000 });
        log(`idle after ${(idle.ms / 1000).toFixed(1)} s; failedByReason ${JSON.stringify(idle.failedByReason)}`);
        expect(idle.timedOut, 'queue reached idle').toBeFalsy();
        const modelsReady = Object.fromEntries(idle.models.map((m) => [m.id, m.state]));
        log(`models: ${JSON.stringify(modelsReady)} (served: ${env.models.join(', ')})`);
        for (const id of ['moonshine-base', 'silero-vad']) expect(modelsReady[id], `${id} installed through the Welcome flow`).toBe('ready');
        expect(modelsReady['whisper-tiny.en'], 'the old speech model is not offered').toBeUndefined();
        if (env.models.includes('tinyclip-39m')) expect(modelsReady['tinyclip-39m'], 'photo search installed through the Welcome flow').toBe('ready');
        expect(idle.roots).toHaveLength(1);
        expect(idle.roots[0].fileCount).toBe(env.files.length);

        const codecs = await page.evaluate(async () => ({
          h264: Boolean(globalThis.VideoDecoder && (await VideoDecoder.isConfigSupported({ codec: 'avc1.42E01E', codedWidth: 640, codedHeight: 360 })).supported),
          aac: Boolean(globalThis.AudioDecoder && (await AudioDecoder.isConfigSupported({ codec: 'mp4a.40.2', sampleRate: 44100, numberOfChannels: 1 })).supported),
        }));
        log(`codecs: ${JSON.stringify(codecs)}`);
        const skipped = SKIPPED.map((x) => `skip ${x.row.query} -> ${x.row.file}: ${x.reason}`);
        const rows = ALL.filter((r) => {
          const c = NEEDS_CODEC(r);
          if (c && !codecs[c]) { skipped.push(`skip ${r.query} -> ${r.file}: this browser has no ${c} decoder (run with SIFT_PW_CHANNEL=chrome)`); return false; }
          return true;
        });
        const failures = [];
        const report = [];
        for (const row of rows) {
          const res = await runQuery(page, row.query, { limit: 200 });
          const fail = check(row, res);
          const hit = res.hits.find((h) => nfc(h.relPath) === nfc(row.file));
          const r = hit && hit.reason;
          const where = r ? `${r.kind}${r.t != null ? ` t=${r.t}` : ''}${r.page != null ? ` p${r.page}` : ''}${r.line != null ? ` L${r.line}` : ''}${r.box ? ' box' : ''}` : '-';
          report.push(`${fail ? 'FAIL' : 'ok  '} ${row.query} -> ${row.file} [${where}] ${res.ms} ms${fail ? ' :: ' + fail : ''}`);
          if (fail) failures.push({ row, fail, debug: await fileDebug(page, row.file) });
        }
        const perEngine = rows.filter((r) => r.perEngineWhy).map((r) => `per-engine ${JSON.stringify(r.manifestQuery)} -> ${JSON.stringify(r.query)} (${r.file}): ${r.perEngineWhy}`);
        for (const l of report.concat(skipped, perEngine)) log(l);
        for (const f of failures) log(`DEBUG ${f.row.query}: ${JSON.stringify(f.debug).slice(0, 1500)}`);
        // TEMPORARY (W3-SPEECH): what Chrome decoded for a speech row that failed, and what the model makes of it
        for (const f of failures.filter((x) => x.row.expect && x.row.expect.reasonKind === 'speech').slice(0, 1)) {
          const b64 = readFileSync(`${env.fxDir}/${f.row.file}`).toString('base64');
          const out = await page.evaluate(async (data) => {
            const at = (p) => new URL(p, location.href).href;
            const { decodeAudio } = await import(at('./engine/web/host.js'));
            const { spawnWorker } = await import(at('./engine/web/worker-boot.js'));
            const { createRpc } = await import(at('./engine/rpc.js'));
            const file = new File([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], 'x.m4a', { type: 'audio/mp4' });
            const { samples } = await decodeAudio({ file });
            const u8 = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
            let bin = '';
            for (let i = 0; i < u8.length; i += 8192) bin += String.fromCharCode(...u8.subarray(i, i + 8192));
            const w = createRpc(spawnWorker(at('./engine/web/ml/speech-worker.js'), { name: 'debug-speech' }));
            const texts = {};
            const say = async (name, pcm) => { texts[name] = (await w.call('transcribePcm', [pcm, { model: 'moonshine-base' }])).text; };
            const pad = (a, b) => { const o = new Float32Array(samples.length + (a + b) * 16000); o.set(samples, a * 16000); return o; };
            await say('as is', samples.slice());
            for (const [a, b] of [[0.25, 0], [0.25, 0.25], [0, 0.5], [0.5, 0.5]]) await say(`pad ${a} ${b}`, pad(a, b));
            await say('gain 0.5', samples.map((v) => v * 0.5));
            const { loadTransformers } = await import(at('./engine/web/ml/tf.js'));
            const { loadMoonshine } = await import(at('./engine/web/ml/moonshine.js'));
            const m = await loadMoonshine(await loadTransformers({ threads: 1 }));
            texts['1 thread, whole'] = await m.transcribe(samples.slice());
            return { pcm: btoa(bin), texts, cores: navigator.hardwareConcurrency };
          }, b64).catch((e) => ({ error: String(e) }));
          log(`SPEECH DEBUG ${JSON.stringify({ ...out, pcm: undefined })}`);
          if (out.pcm) writeFileSync(testInfo.outputPath('speech.f32'), Buffer.from(out.pcm, 'base64'));
        }
        await testInfo.attach(`findability-${mode}.txt`, { body: report.concat(skipped, perEngine).join('\n'), contentType: 'text/plain' });

        // why-it-matched in the real UI: the results row names the place (OCR line, transcript time, frame time)
        const ui = [
          ['wifi password', 'photos/IMG_4821.jpg', /^Text in photo$/],
          ['quota exceeded', 'Screenshots/Screenshot 2024-05-01 at 10.00.00.png', /^Text in screenshot$/],
          ['passport drawer', 'audio/voice note.webm', /^Said at 0:0[0-2]$/],
          ['disk quota', 'video/clip.webm', /^On screen at 0:(0[89]|1[0-2])$/],
          ['total vat', 'scans/scan0007.pdf', /^Page 1 \(scanned\)$/],
          ['security deposit', 'docs/Lease agreement - Draft 2.pdf', /^Page 2$/],
          ['symbol:render_kestrel', 'code/kestrel.ts', /In code/],
        ];
        for (const [q, file, label] of ui) {
          const id = (await runQuery(page, q)).hits.find((h) => h.relPath === file).id;
          const input = page.locator('#search-input');
          await input.fill('');
          for (let i = 0; i < 4; i++) await input.press('Backspace');      // pills of an earlier filter query
          await input.fill(q);
          await input.press('Enter');
          const listBtn = page.locator('.res [data-layout="list"]');
          if (await listBtn.getAttribute('aria-pressed') !== 'true') await listBtn.click();      // images-only results open as a grid
          const row = page.locator(`#results-list #hit-${id}`);
          await expect(row, `UI row for "${q}"`).toBeVisible({ timeout: 15000 });
          await expect(row.locator('.hit-rlabel'), `why-it-matched for "${q}"`).toHaveText(label);
        }

        expect(failures.map((f) => `${f.row.query} -> ${f.fail}`)).toEqual([]);
        // the models that ran: tesseract (OCR rows), Moonshine base over Silero VAD (speech rows) and TinyCLIP-39M (labels rows; its
        // labels are stored with the source 'mobileclip')
        const labelled = await page.evaluate(() => globalThis.__sift.engine._call('_query', [
          "SELECT f.rel_path AS file, l.label, round(l.confidence, 2) AS c FROM file_labels l JOIN files f ON f.id = l.file_id WHERE l.source = 'mobileclip' ORDER BY f.rel_path, l.confidence DESC"]));
        log(`TinyCLIP labels: ${JSON.stringify(labelled.map((x) => `${x.file}: ${x.label} ${x.c}`))}`);
        if (env.models.includes('tinyclip-39m')) {
          expect(labelled.length, 'TinyCLIP labelled some pictures').toBeGreaterThan(0);
          // both heavy models ran while this library was read, never at the same time
          const ml = await page.evaluate(() => globalThis.__sift.engine._call('_mlDebug', []));
          log(`model workers: ${JSON.stringify(ml)}`);
          expect(ml.ml.spawned, 'the vision model ran').toBeGreaterThan(0);
          expect(ml.speech.spawned, 'the speech model ran').toBeGreaterThan(0);
          expect(ml.heavyPeak, 'vision and speech loaded at the same time').toBe(1);
        }

        // only the deliberately corrupt fixtures (manifest is:unreadable rows) may end with a failed task
        const corrupt = new Set(ALL.filter((r) => r.query === 'is:unreadable').map((r) => nfc(r.file)));
        const failedTasks = (await pendingTasks(page)).filter((t) => t.state === 3);
        log(`failed tasks: ${JSON.stringify(failedTasks.map((t) => [t.file, t.stage, t.error]))}`);
        expect(failedTasks.filter((t) => !corrupt.has(nfc(t.file))), 'unexpected failed tasks').toEqual([]);
        expect(net.external(), 'requests that left the origin').toEqual([]);
        expect(errors).toEqual([]);
        log(`requests: ${net.count()} total, ${net.external().length} external`);
      } finally {
        await context.close();
      }
    });
  });
}
