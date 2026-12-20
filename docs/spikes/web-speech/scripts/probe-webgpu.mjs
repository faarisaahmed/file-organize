// Can any headless browser on this Mac give us a WebGPU adapter?
import { startServer } from './serve.mjs';
import './lib.mjs';
const { chromium, firefox, webkit } = await import('playwright');
const srv = await startServer();
const tries = [
  ['chromium headless-shell', () => chromium.launch()],
  ['chromium headless-shell +flags', () => chromium.launch({ args: ['--enable-unsafe-webgpu', '--enable-gpu', '--use-angle=metal'] })],
  ['chromium new-headless +flags', () => chromium.launch({ channel: 'chromium', args: ['--enable-unsafe-webgpu', '--enable-gpu', '--use-angle=metal'] })],
  ['chrome (real) headless', () => chromium.launch({ channel: 'chrome' })],
  ['chrome (real) headless +flags', () => chromium.launch({ channel: 'chrome', args: ['--enable-unsafe-webgpu', '--enable-gpu', '--use-angle=metal'] })],
  ['firefox', () => firefox.launch()],
  ['webkit', () => webkit.launch()],
];
for (const [name, mk] of tries) {
  try {
    const b = await mk(); const p = await b.newPage(); await p.goto(srv.url + 'bench.html');
    const r = await p.evaluate(async () => {
      if (!navigator.gpu) return 'navigator.gpu missing';
      const a = await navigator.gpu.requestAdapter(); if (!a) return 'no adapter';
      const i = a.info ?? {}; return `adapter: ${i.vendor} ${i.architecture} ${i.description || ''} fallback=${a.isFallbackAdapter ?? i.isFallbackAdapter} f16=${a.features.has('shader-f16')}`;
    });
    console.log(name.padEnd(34), b.version(), '->', r); await b.close();
  } catch (e) { console.log(name.padEnd(34), 'launch failed:', String(e.message).split('\n')[0].slice(0, 120)); }
}
await srv.close();
