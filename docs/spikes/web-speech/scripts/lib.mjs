// Shared helpers for the Playwright scripts: browser launch, request recording, RSS sampling, WER.
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import os from 'node:os';

// must be set BEFORE playwright is imported (ES imports hoist), hence the dynamic import below
process.env.PLAYWRIGHT_BROWSERS_PATH ||= new URL('../../_playwright', import.meta.url).pathname;
const { chromium, firefox, webkit } = await import('playwright');

export async function launch(kind = 'chromium', { args = [], headless = true } = {}) {
  if (kind === 'chrome') return chromium.launch({ channel: 'chrome', headless, args }); // the real Google Chrome (has AAC/H.264 + maybe WebGPU)
  return ({ chromium, firefox, webkit })[kind].launch({ headless, args });
}

/** Records every request the context makes (page, workers, service worker) and flags non-same-origin ones. */
export function recordRequests(context, origin) {
  const all = [];
  const add = (req) => {
    const url = req.url();
    if (url.startsWith('data:') || url.startsWith('blob:')) return; // not network
    all.push({ url, type: req.resourceType(), sw: !!req.serviceWorker?.() });
  };
  context.on('request', add);
  return {
    all,
    thirdParty: () => all.filter((r) => !r.url.startsWith(origin + '/')),
    summary: () => ({ total: all.length, sameOrigin: all.filter((r) => r.url.startsWith(origin + '/')).length, thirdParty: all.filter((r) => !r.url.startsWith(origin + '/')).map((r) => r.url) }),
  };
}

/**
 * Peak resident memory (MB) and CPU seconds of the busiest renderer process (= our page + its
 * dedicated worker). Renderer pids and CPU time come from CDP SystemInfo.getProcessInfo (Chromium
 * only), RSS from `ps`. CPU seconds matter because this Mac was heavily loaded by other jobs while
 * the spike ran: wall-clock is pessimistic; CPU time is closer to what an idle machine would take
 * (for single-threaded runs).
 */
export async function procSampler(browser, everyMs = 500) {
  let cdp; try { cdp = await browser.newBrowserCDPSession(); } catch { return { stop: async () => ({}) }; }
  const info = async () => (await cdp.send('SystemInfo.getProcessInfo')).processInfo.filter((p) => p.type === 'renderer');
  const before = new Map((await info()).map((p) => [p.id, p.cpuTime]));
  let peak = 0;
  const sample = async () => {
    try {
      const pids = (await info()).map((p) => p.id); if (!pids.length) return;
      const out = execSync(`ps -o rss= -p ${pids.join(',')}`, { encoding: 'utf8' });
      for (const l of out.split('\n')) if (l.trim()) peak = Math.max(peak, +l / 1024);
    } catch {}
  };
  await sample();
  const t = setInterval(sample, everyMs);
  return { stop: async () => {
    clearInterval(t); await sample();
    let cpu = 0; for (const p of await info()) cpu = Math.max(cpu, p.cpuTime - (before.get(p.id) ?? 0));
    await cdp.detach().catch(() => {});
    return { peakRssMb: Math.round(peak), cpuSec: +cpu.toFixed(1) };
  } };
}

export const loadavg = () => +os.loadavg()[0].toFixed(1);

// ---- rough word error rate against the reference passage ---------------------------------------
const NUM = { zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12, fifteenth: 15, fifteen: 15, eighteen: 18, twenty: 20, thirty: 30, forty: 40, ninety: 90 };
export function normalize(text) {
  let t = ' ' + text.toLowerCase() + ' ';
  t = t.replace(/[$]/g, ' ').replace(/%/g, ' percent ').replace(/wi-fi|wi fi/g, 'wifi').replace(/\bmister\b|\bmr\./g, 'mr')
    .replace(/(\d),(\d{3})/g, '$1$2').replace(/(\d)(st|nd|rd|th)\b/g, '$1').replace(/(\d)[:.](\d\d)\b/g, '$1 $2').replace(/(\d)-(\d)/g, '$1 $2')
    .replace(/[^a-z0-9. ]+/g, ' ').replace(/\.(?!\d)/g, ' ').replace(/\bdollars\b/g, ' ');
  return t.split(/\s+/).filter(Boolean);
}
// the reference written the way Whisper normally renders numbers
export const REF_NORMALIZED = `Good morning everyone and welcome to the quarterly planning meeting My name is Margaret Okafor and I am joined today by Daniel Whitaker and Priya Raman from the Seattle office
First the numbers Revenue for the third quarter was 4.7 million up 12 percent from last year We shipped 342 orders in September alone
Second the schedule The new warehouse in Portland opens on October 15 2026 Please send your travel receipts to Daniel before Friday at 5 30
Third a reminder about the kitchen renovation The contractor Mr Alvarez quoted 18500 for the cabinets and the granite countertop
Finally the password for the guest wifi network is blue giraffe 99 If you have questions about the budget spreadsheet or the photosynthesis experiment for the school science fair call me at 555 0142
Thank you all and have a wonderful weekend`;
export function wer(hypText, refText = REF_NORMALIZED) {
  const r = normalize(refText), h = normalize(hypText);
  const d = Array.from({ length: r.length + 1 }, (_, i) => [i, ...new Array(h.length).fill(0)]);
  for (let j = 0; j <= h.length; j++) d[0][j] = j;
  for (let i = 1; i <= r.length; i++) for (let j = 1; j <= h.length; j++)
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (r[i - 1] === h[j - 1] ? 0 : 1));
  return +(d[r.length][h.length] / r.length).toFixed(3);
}
// names / numbers a search user would actually type
export const KEYWORDS = ['margaret', 'okafor', 'whitaker', 'priya', 'raman', 'seattle', '4.7', '12', '342', 'september', 'portland', 'october', '2026', 'alvarez', '18500', 'granite', 'giraffe', '99', 'spreadsheet', 'photosynthesis', '0142'];
export function keywordHits(text) {
  const h = new Set(normalize(text));
  const missing = KEYWORDS.filter((k) => !h.has(k));
  return { hits: KEYWORDS.length - missing.length, of: KEYWORDS.length, missing };
}
