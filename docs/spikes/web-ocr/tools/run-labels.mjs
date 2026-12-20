// Image-label benchmark driver:  node tools/run-labels.mjs [chromium|chrome|webkit|firefox] [quick]
import fs from 'node:fs';
import { open } from './harness.mjs';
const browserName = process.argv[2] || 'chromium'; const quick = process.argv.includes('quick');
const gpuArgs = process.argv.includes('gpu') ? ['--enable-unsafe-webgpu', '--enable-gpu', '--use-angle=metal', '--enable-features=Vulkan'] : [];
const h = await open(browserName, { args: gpuArgs });
const { page } = h;
await page.goto(h.base + 'demos/labels.html'); await page.waitForFunction('window.ready');
const call = (fn, ...a) => page.evaluate(([fn, a]) => window.api[fn](...a), [fn, a]);
const out = { browser: browserName, env: await call('env'), webgpu: await call('webgpuInfo').catch(e => String(e)), runs: {}, rssMB: {} };
console.log(JSON.stringify(out.env), 'webgpu adapter:', JSON.stringify(out.webgpu));
const only = (process.argv.find(a => a.startsWith('only=')) || '').slice(5);
const run = async (key, fn, arg) => {
  if (only && !key.includes(only)) return;
  try { const r = await call(fn, arg); const table = r.table; delete r.table; out.runs[key] = r; out.rssMB[key] = await h.rendererRssMB();
    console.log(`\n${key}: load ${r.loadMs} ms, per image ${JSON.stringify(r.msPerImage)} ms` + (r.top1 != null ? `, top1 ${r.top1} top3 ${r.top3} top5 ${r.top5}` : `, searchHitTop5 ${r.searchHitTop5}`) + ` rss ${out.rssMB[key]} MB`);
    if (r.missesTop5?.length) console.log('   misses:', r.missesTop5.join(' | ')); if (r.search && Object.keys(r.search).length) console.log('   search:', JSON.stringify(r.search));
    return table;
  } catch (e) { out.runs[key] = { error: e.message.split('\n')[0].slice(0, 400) }; console.log(`\n${key}: ERROR ${out.runs[key].error}`); }
};
const S0 = 'Xenova/mobileclip_s0', B32 = 'Xenova/clip-vit-base-patch32', TINY = 'onnx-community/TinyCLIP-ViT-8M-16-Text-3M-YFCC15M-ONNX', MNV4 = 'onnx-community/mobilenetv4_conv_small.e2400_r224_in1k';
const QUERIES = ['a dog running on grass', 'paperwork from a shop', 'something to eat', 'big cats', 'outer space', 'vacation by the sea'];

// 1. build-time step: label-embedding table from the fp32 text tower (saved under site/models/labels/)
const table = await run('mobileclip_s0 vision=q8 text=fp32 (builds label table)', 'clip', { model: S0, vision: 'q8', text: 'fp32', saveTable: true, queries: QUERIES });
if (table) { fs.mkdirSync(new URL('../site/models/labels/', import.meta.url), { recursive: true }); fs.writeFileSync(new URL('../site/models/labels/mobileclip_s0.json', import.meta.url), JSON.stringify(table)); console.log('   wrote site/models/labels/mobileclip_s0.json', JSON.stringify(table).length, 'bytes'); }
// 2. the recommended runtime path
await run('DIRECT ort-web: mobileclip_s0 vision q8 + precomputed label table', 'direct', { vision: S0 + '/onnx/vision_model_quantized.onnx', table: 'labels/mobileclip_s0.json' });
if (!quick) {
  await run('DIRECT ort-web: mobileclip_s0 vision fp32 + precomputed label table', 'direct', { vision: S0 + '/onnx/vision_model.onnx', table: 'labels/mobileclip_s0.json' });
  await run('DIRECT ort-web: mobileclip_s0 vision fp16 + precomputed label table', 'direct', { vision: S0 + '/onnx/vision_model_fp16.onnx', table: 'labels/mobileclip_s0.json' });
  await run('mobileclip_s0 vision=q8 text=q8', 'clip', { model: S0, vision: 'q8', text: 'q8', queries: QUERIES });
  await run('mobileclip_s0 vision=fp32 text=fp32', 'clip', { model: S0, vision: 'fp32', text: 'fp32' });
  await run('mobileclip_s0 vision=fp16 text=q8', 'clip', { model: S0, vision: 'fp16', text: 'q8' });
  await run('clip-vit-base-patch32 vision=q8 text=q8', 'clip', { model: B32, vision: 'q8', text: 'q8', queries: QUERIES });
  await run('tinyclip-8M-16 combined q8', 'tinyclip', { model: TINY, dtype: 'q8' });
  await run('tinyclip-8M-16 combined fp32', 'tinyclip', { model: TINY, dtype: 'fp32' });
  await run('mobilenetv4_conv_small imagenet q8', 'imagenet', { model: MNV4, dtype: 'q8' });
  await run('mobilenetv4_conv_small imagenet fp32', 'imagenet', { model: MNV4, dtype: 'fp32' });
}
if (out.webgpu && out.webgpu !== 'no adapter' && typeof out.webgpu === 'object') {
  await run('WEBGPU mobileclip_s0 vision=fp32 text=fp32', 'clip', { model: S0, vision: 'fp32', text: 'fp32', device: 'webgpu' });
  await run('WEBGPU mobileclip_s0 vision=fp16 text=fp32', 'clip', { model: S0, vision: 'fp16', text: 'fp32', device: 'webgpu' });
  await run('WEBGPU mobilenetv4_conv_small imagenet fp32', 'imagenet', { model: MNV4, dtype: 'fp32', device: 'webgpu' });
  await run('WEBGPU clip-vit-base-patch32 q8', 'clip', { model: B32, vision: 'q8', text: 'q8', device: 'webgpu' });
}
out.cspViolations = await page.evaluate(() => api.violations);
out.network = h.networkSummary(); out.requestedPaths = [...new Set(h.requests)].map(u => u.replace(h.origin, ''));
console.log('\nCSP violations:', out.cspViolations, 'network:', JSON.stringify(out.network));
fs.writeFileSync(new URL(`../results/labels-${browserName}${process.argv.includes('gpu') ? '-gpu' : ''}${quick ? '-quick' : ''}${only ? '-' + only.replace(/\W+/g, '_') : ''}.json`, import.meta.url), JSON.stringify(out, null, 1));
await h.close();
