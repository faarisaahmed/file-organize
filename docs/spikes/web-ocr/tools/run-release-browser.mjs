// Measure a browser Playwright cannot drive (release Firefox): serve the site, open demos/selfcheck.html in a
// headless instance with a throwaway profile inside the spike dir, collect results from the server log.
// node tools/run-release-browser.mjs
import fs from 'node:fs'; import { spawn } from 'node:child_process';
import { startServer } from './serve.mjs';
const log = []; const srv = await startServer(0, log);
const prof = new URL('../.ff-profile/', import.meta.url).pathname; fs.rmSync(prof, { recursive: true, force: true }); fs.mkdirSync(prof);
fs.writeFileSync(prof + 'user.js', 'user_pref("browser.shell.checkDefaultBrowser", false);\nuser_pref("datareporting.policy.dataSubmissionEnabled", false);\nuser_pref("toolkit.telemetry.enabled", false);\nuser_pref("app.update.enabled", false);\nuser_pref("network.dns.disableIPv6", true);\n');
const ff = spawn('/Applications/Firefox.app/Contents/MacOS/firefox', ['--headless', '--no-remote', '--profile', prof, srv.base + 'demos/selfcheck.html'], { stdio: 'ignore' });
const seen = new Set(); const results = [];
await new Promise(res => {
  const to = setTimeout(() => { clearInterval(t); console.log('timeout'); res(); }, 400000);
  const t = setInterval(() => {
    for (const p of log) if (p.includes('/__result/') && !seen.has(p)) { seen.add(p); const r = JSON.parse(decodeURIComponent(p.split('/__result/')[1])); results.push(r); console.log(JSON.stringify(r)); if (r.step === 'done') { clearInterval(t); clearTimeout(to); res(); } }
  }, 200);
});
ff.kill(); srv.server.close();
const nonSpike = log.filter(p => !p.startsWith('/file-organize/'));
console.log('requests outside /file-organize/:', nonSpike);
fs.writeFileSync(new URL('../results/ocr-release-firefox.json', import.meta.url), JSON.stringify({ results, requests: log.filter(p => !p.includes('__result')) }, null, 1));
