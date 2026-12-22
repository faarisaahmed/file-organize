// Shared helpers of the screenshot runner (tests/e2e/screenshots.mjs) and its sets (tests/e2e/shots/<set>.mjs).
// Owner: W1-INFRA (docs/V2-PLAN.md §10). Not a set: the runner skips files whose name starts with '_'.
//
// Page helpers (the runner binds them to the set's page as t.search, t.selectHit, …):
//   search(page, q)              type q into an empty search field and press Enter (pills typed earlier are removed
//                                with Backspace); does not wait for results
//   selectHit(page, q, relPath)  engine.search(q), click that file's row, wait for the preview to finish loading
//   focusRow(page, q, relPath?)  click the row of relPath (or the first hit) and let the preview settle
//   closeAll(page)               close dialogs, menus, the large preview and the narrow slide-over
//   escapeDialogs(page, n)       press Escape while a dialog is visible (at most n times)
//   waitThumbs(page)             wait (≤ 30 s) until every visible result thumbnail has its image
//   dropFolder(context, page, dir, selector)   drop a real folder on an element through CDP (a live directory
//                                handle with real file dates, as a user's drag and drop gives)
//   videoRenders(page)           every video hit: thumbnail and frame through the engine, decoded size and time
//   probeCapabilities(page, mov) what this browser could do for heavier ML and media (read-only)
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fixturesDir, runQuery } from '../../web/e2e/setup.mjs';

export { runQuery };

export async function search(page, q) {
  const input = page.locator('#search-input');
  await input.click();
  await input.fill('');
  for (let i = 0; i < 4; i++) await input.press('Backspace');
  await input.fill(q);
  await input.press('Enter');
}

export async function selectHit(page, q, rel) {
  const res = await runQuery(page, q);
  const hit = res.hits.find((h) => h.relPath === rel);
  if (!hit) throw new Error(`${q}: ${rel} not found`);
  await page.locator(`#hit-${hit.id}`).click();
  await page.locator('.pv-loading').first().waitFor({ state: 'detached', timeout: 30000 }).catch(() => {});
  await page.waitForTimeout(1500);
  return hit;
}

export async function focusRow(page, q, rel) {
  const res = await runQuery(page, q);
  const hit = rel ? res.hits.find((h) => h.relPath === rel) : res.hits[0];
  if (!hit) throw new Error(`${q}: ${rel || 'first hit'} not found`);
  await page.locator(`#hit-${hit.id}`).click();
  await page.waitForTimeout(800);
  return hit;
}

export async function escapeDialogs(page, n = 3, waitMs = 250) {
  for (let i = 0; i < n && await page.locator('[role="dialog"]:visible').count().catch(() => 0); i++) {
    await page.keyboard.press('Escape');
    await page.waitForTimeout(waitMs);
  }
}

export async function closeAll(page) {
  for (let i = 0; i < 4 && await page.locator('[role="dialog"]:visible, [role="menu"]:visible').count(); i++) {
    await page.keyboard.press('Escape'); await page.waitForTimeout(250);
  }
  // the large preview (Space) and the narrow slide-over are not dialogs and cover the search field: close them too
  await page.evaluate(() => globalThis.__sift && globalThis.__sift.store.set({ popover: null, sheet: null, previewId: null }));
}

export async function waitThumbs(page, settleMs = 1000) {
  await page.waitForFunction(() => [...document.querySelectorAll('#results-list .thumb[data-thumb-id]')]
    .every((t) => t.classList.contains('has-img')), null, { timeout: 30000 }).catch(() => {});
  await page.waitForTimeout(settleMs);
}

export async function dropFolder(context, page, dir, selector = '.drop-zone') {
  const zone = await page.locator(selector).first().boundingBox();
  if (!zone) throw new Error(`dropFolder: ${selector} is not visible`);
  const cdp = await context.newCDPSession(page);
  const data = { items: [], files: [dir], dragOperationsMask: 1 };
  for (const type of ['dragEnter', 'dragOver', 'drop']) {
    await cdp.send('Input.dispatchDragEvent', { type, x: Math.round(zone.x + zone.width / 2), y: Math.round(zone.y + zone.height / 2), data });
  }
  await cdp.detach();
}

export async function videoRenders(page, log = () => {}) {
  const out = [];
  for (const hit of (await runQuery(page, 'type:video')).hits) {
    const d = await page.evaluate(async (id) => {
      const e = globalThis.__sift.engine;
      // decoded size of the render (the app's CSP allows blob: images, not fetch of blob: URLs)
      const size = (u) => (u ? new Promise((r) => { const im = new Image(); im.onload = () => r(`${im.naturalWidth}x${im.naturalHeight}`); im.onerror = () => r('undecodable'); im.src = u; }) : null);
      const t0 = performance.now();
      const thumb = await size(await e.thumbnailUrl(id, { size: 256 }));
      const t1 = performance.now();
      const frame = await size(await e.frameUrl(id, 1));
      return { thumb, thumbMs: Math.round(t1 - t0), frame, frameMs: Math.round(performance.now() - t1) };
    }, hit.id);
    out.push({ relPath: hit.relPath, ...d });
    log(`video render ${hit.relPath} ${JSON.stringify(d)}`);
  }
  return out;
}

/** The fixture .mov as base64 (for probeCapabilities), or null when the fixtures are not generated. */
export function fixtureMovBase64() {
  try { return readFileSync(path.join(fixturesDir(), 'video/Screen Recording 2024-06-02.mov')).toString('base64'); } catch { return null; }
}

/**
 * What this browser could do for heavier ML and media (docs/v2-audit/web-power.md): isolation, threads, JSPI, WebNN,
 * WebGPU adapter + a 512x512 f32 matmul timing (in the page and whether a worker sees an adapter), media decode
 * support, and whether the fixture .mov plays when its blob is labelled video/quicktime vs video/mp4. Read-only:
 * touches no Sift state; the .mov bytes come from the generated fixtures.
 */
export async function probeCapabilities(page, mov = fixtureMovBase64()) {
  return page.evaluate(async (movB64) => {
    const r = { ua: navigator.userAgent, isolated: globalThis.crossOriginIsolated === true, cores: navigator.hardwareConcurrency,
      deviceMemory: navigator.deviceMemory ?? null, jspi: typeof WebAssembly.Suspending === 'function', webnn: 'ml' in navigator };
    const withTimeout = (p, ms) => Promise.race([p, new Promise((res) => setTimeout(() => res('timeout'), ms))]);
    // WebGPU
    r.webgpu = { api: Boolean(navigator.gpu) };
    if (navigator.gpu) {
      try {
        const ad = await withTimeout(navigator.gpu.requestAdapter({ powerPreference: 'high-performance' }), 10000);
        if (ad && ad !== 'timeout') {
          const info = ad.info || {};
          r.webgpu.adapter = { vendor: info.vendor, architecture: info.architecture, description: info.description, isFallback: Boolean(info.isFallbackAdapter || ad.isFallbackAdapter) };
          r.webgpu.features = [...ad.features].sort();
          r.webgpu.limits = { maxBufferSize: ad.limits.maxBufferSize, maxStorageBufferBindingSize: ad.limits.maxStorageBufferBindingSize, maxComputeWorkgroupStorageSize: ad.limits.maxComputeWorkgroupStorageSize };
          const dev = await ad.requestDevice();
          const N = 512; const bytes = N * N * 4;
          const mk = (usage) => dev.createBuffer({ size: bytes, usage });
          const S = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
          const a = mk(S); const b = mk(S); const c = mk(S);
          const rb = dev.createBuffer({ size: bytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
          const ones = new Float32Array(N * N).fill(1);
          dev.queue.writeBuffer(a, 0, ones); dev.queue.writeBuffer(b, 0, ones);
          const code = `@group(0) @binding(0) var<storage, read> A: array<f32>; @group(0) @binding(1) var<storage, read> B: array<f32>;
            @group(0) @binding(2) var<storage, read_write> C: array<f32>;
            @compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) g: vec3<u32>) {
              let n = ${N}u; if (g.x >= n || g.y >= n) { return; } var s = 0.0;
              for (var k = 0u; k < n; k++) { s += A[g.y * n + k] * B[k * n + g.x]; } C[g.y * n + g.x] = s; }`;
          const pipe = dev.createComputePipeline({ layout: 'auto', compute: { module: dev.createShaderModule({ code }), entryPoint: 'main' } });
          const bg = dev.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [a, b, c].map((buffer, i) => ({ binding: i, resource: { buffer } })) });
          const run = async (reps) => {
            const enc = dev.createCommandEncoder();
            for (let i = 0; i < reps; i++) { const p = enc.beginComputePass(); p.setPipeline(pipe); p.setBindGroup(0, bg); p.dispatchWorkgroups(N / 8, N / 8); p.end(); }
            enc.copyBufferToBuffer(c, 0, rb, 0, bytes); dev.queue.submit([enc.finish()]);
            await rb.mapAsync(GPUMapMode.READ); const v = new Float32Array(rb.getMappedRange())[0]; rb.unmap(); return v;
          };
          await run(1);
          const t0 = performance.now(); const v = await run(20); const ms = performance.now() - t0;
          r.webgpu.matmul512 = { ok: v === N, msPer: +(ms / 20).toFixed(2), gflops: +((2 * N ** 3 * 20) / (ms / 1000) / 1e9).toFixed(1) };
          dev.destroy();
        } else r.webgpu.adapter = ad === 'timeout' ? 'timeout' : null;
      } catch (e) { r.webgpu.error = String(e && e.message || e).slice(0, 200); }
      try {
        const src = 'self.onmessage = async () => { let a = null; try { a = navigator.gpu ? await navigator.gpu.requestAdapter() : null; } catch {} self.postMessage({ api: Boolean(navigator.gpu), adapter: Boolean(a) }); };';
        const w = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
        r.webgpu.worker = await withTimeout(new Promise((res) => { w.onmessage = (e) => res(e.data); w.onerror = (e) => res({ error: String(e.message || 'worker error') }); w.postMessage(0); }), 10000);
        w.terminate();
      } catch (e) { r.webgpu.worker = { error: String(e && e.message || e).slice(0, 200) }; }
    }
    // media
    const v = document.createElement('video');
    r.canPlayType = Object.fromEntries(['video/quicktime', 'video/mp4', 'video/mp4; codecs="avc1.640028,mp4a.40.2"', 'video/mp4; codecs="hvc1.1.6.L93.B0"',
      'video/mp4; codecs="av01.0.05M.08"', 'video/webm; codecs="vp9"', 'video/x-matroska', 'audio/flac', 'audio/ogg; codecs="opus"', 'audio/x-caf', 'audio/aiff']
      .map((t) => [t, v.canPlayType(t)]));
    r.videoDecoder = {};
    if (typeof VideoDecoder !== 'undefined') {
      for (const [k, codec] of Object.entries({ h264: 'avc1.640028', hevc: 'hvc1.1.6.L93.B0', av1: 'av01.0.05M.08', vp9: 'vp09.00.10.08', prores: 'apch' })) {
        try { r.videoDecoder[k] = (await VideoDecoder.isConfigSupported({ codec, codedWidth: 1280, codedHeight: 720 })).supported; } catch { r.videoDecoder[k] = false; }
      }
    }
    if (movB64) {
      const bin = atob(movB64); const u8 = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
      const tryPlay = (type) => new Promise((res) => {
        const el = document.createElement('video'); el.muted = true; const url = URL.createObjectURL(new Blob([u8], { type }));
        const done = (x) => { URL.revokeObjectURL(url); el.removeAttribute('src'); res(x); };
        el.onloadeddata = () => done({ ok: true, w: el.videoWidth, h: el.videoHeight, dur: +el.duration.toFixed(2) });
        el.onerror = () => done({ ok: false, error: el.error && el.error.code, message: el.error && el.error.message });
        setTimeout(() => done({ ok: false, error: 'timeout' }), 8000);
        el.src = url;
      });
      r.movPlayback = { asQuicktime: await tryPlay('video/quicktime'), asMp4: await tryPlay('video/mp4'), untyped: await tryPlay('') };
    }
    try { const e = await navigator.storage.estimate(); r.storageQuotaGB = +(e.quota / 1e9).toFixed(1); } catch { r.storageQuotaGB = null; }
    return r;
  }, mov);
}
