// Shared Playwright helpers for the spike runners.
import { chromium, firefox, webkit } from 'playwright';
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
export const here = path.dirname(fileURLToPath(import.meta.url));
export const spike = path.resolve(here, '..');
export const BROWSERS = { chromium, firefox, webkit };

// Start tools/server.mjs (the GitHub-Pages mimic) and resolve when it listens.
export function startServer(port, extra = []) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [path.join(spike, 'tools/server.mjs'), String(port), ...extra], { stdio: ['ignore', 'pipe', 'inherit'] });
    p.stdout.on('data', d => { if (String(d).includes('serving')) resolve({ base: `http://127.0.0.1:${port}/file-organize/`, origin: `http://127.0.0.1:${port}`, stop: () => p.kill() }); });
    p.on('error', reject); p.on('exit', c => reject(new Error('server exited ' + c + ' (port in use?)')));
  });
}
// A second origin that must NEVER be reached; counts the hits it gets.
export function startEvil(port) {
  const s = { hits: 0 };
  s.server = http.createServer((req, res) => { s.hits++; res.writeHead(200, { 'Access-Control-Allow-Origin': '*' }); res.end('evil'); }).listen(port, '127.0.0.1');
  s.url = `http://127.0.0.1:${port}/x`; s.stop = () => s.server.close();
  return s;
}
// Record every request a context makes; report the ones that are not same-origin.
export function recordRequests(context, origin) {
  const all = [];
  context.on('request', r => all.push({ url: r.url(), type: r.resourceType() }));
  return { all, thirdParty: () => all.filter(r => !r.url.startsWith(origin + '/') && !r.url.startsWith('blob:') && !r.url.startsWith('data:')) };
}
export async function waitResult(page, timeout = 600000) {
  await page.waitForFunction(() => window.__result !== undefined, null, { timeout, polling: 250 });
  return page.evaluate(() => window.__result);
}
export const save = (name, data) => { fs.mkdirSync(path.join(spike, 'results'), { recursive: true }); fs.writeFileSync(path.join(spike, 'results', name), JSON.stringify(data, null, 2)); };
