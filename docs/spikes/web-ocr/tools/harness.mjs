// Shared Playwright harness for the spike.
//  - starts the GitHub-Pages-like static server
//  - launches a browser (chromium = Playwright's bundled Chromium, chrome = the installed Google Chrome
//    (has H.264/HEVC/AAC + GPU), webkit, firefox)
//  - records EVERY request (page, workers, service worker) and fails loudly on any that is not same-origin
//  - Chromium is additionally started with DNS disabled for everything except 127.0.0.1, so a library that
//    silently reaches for a CDN cannot succeed.
import { chromium, webkit, firefox } from 'playwright';
import { execSync } from 'node:child_process';
import { startServer } from './serve.mjs';

export async function open(browserName = 'chromium', { args = [], headless = true } = {}) {
  const srv = await startServer();
  const origin = new URL(srv.base).origin;
  const isCr = browserName === 'chromium' || browserName === 'chrome';
  const type = isCr ? chromium : browserName === 'webkit' ? webkit : firefox;
  const browser = await type.launch({
    headless, channel: browserName === 'chrome' ? 'chrome' : undefined,
    args: isCr ? ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', ...args] : args,
  });
  const context = await browser.newContext({ serviceWorkers: 'allow' });
  const requests = [];           // every URL the browser asked for
  const thirdParty = [];
  const note = url => { if (url.startsWith('data:') || url.startsWith('blob:')) return; requests.push(url); if (!url.startsWith(origin)) thirdParty.push(url); };
  context.on('request', r => note(r.url()));
  context.on('serviceworker', sw => sw.on?.('request', r => note(r.url())));
  const page = await context.newPage();
  const consoleLog = [];
  page.on('console', m => { const t = m.text(); consoleLog.push(t); if (process.env.VERBOSE) console.log('  [page]', t); });
  page.on('pageerror', e => { consoleLog.push('PAGEERROR ' + e.message); console.log('  [pageerror]', e.message); });
  page.on('worker', w => { /* worker requests arrive through context 'request' in Chromium */ });

  // OS-level memory of the browser's renderer processes (MB RSS) - includes WASM heaps of workers.
  let cdp = null;
  if (isCr) cdp = await browser.newBrowserCDPSession().catch(() => null);
  async function rendererRssMB() {
    if (!cdp) return null;
    const { processInfo } = await cdp.send('SystemInfo.getProcessInfo');
    let kb = 0;
    for (const p of processInfo.filter(p => p.type === 'renderer')) {
      try { kb += +execSync(`ps -o rss= -p ${p.id}`).toString().trim(); } catch {}
    }
    return Math.round(kb / 1024);
  }
  return {
    browser, context, page, base: srv.base, origin, requests, thirdParty, consoleLog, serverLog: srv.log, rendererRssMB,
    async close() { await browser.close(); srv.server.close(); },
    // summary of what was downloaded, by path, in MB (from the server's point of view)
    networkSummary() {
      const uniq = [...new Set(requests)];
      return { total: requests.length, unique: uniq.length, thirdParty: [...new Set(thirdParty)], sameOriginOnly: thirdParty.length === 0 };
    },
  };
}
