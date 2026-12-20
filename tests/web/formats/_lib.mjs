// Node-side helpers for the P08 specs: serve the harness (fixtures/) at <app>/__p08__/ and the generated fixture
// tree (tests/_generated/fixtures, tools/make_fixtures.py) at <app>/__p08__/fx/. Owner: P08.
import { readFileSync, existsSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, '../../..');
export const LOCAL = path.join(HERE, 'fixtures');
export const FX = path.join(ROOT, 'tests/_generated/fixtures');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };

/** Generate tests/_generated/fixtures when missing (venv python). */
export function ensureFixtures() {
  if (existsSync(path.join(FX, 'manifest.json'))) return;
  const py = path.join(ROOT, '.venv/bin/python');
  execFileSync(existsSync(py) ? py : 'python3', [path.join(ROOT, 'tools/make_fixtures.py')], { cwd: ROOT, stdio: 'inherit' });
}

export function fixtureManifest() { return JSON.parse(readFileSync(path.join(FX, 'manifest.json'), 'utf8')); }

export async function routeHarness(context) {
  await context.route(/\/app\/__p08__\/(.+?)(\?.*)?$/, (route) => {
    const rel = decodeURIComponent(new URL(route.request().url()).pathname.split('/__p08__/')[1]);
    const file = rel.startsWith('fx/') ? path.join(FX, rel.slice(3)) : path.join(LOCAL, rel);
    const base = rel.startsWith('fx/') ? FX : LOCAL;
    if (!file.startsWith(base + path.sep) || !existsSync(file) || !statSync(file).isFile()) return route.fulfill({ status: 404, body: 'missing' });
    return route.fulfill({ status: 200, contentType: TYPES[path.extname(file)] || 'application/octet-stream', body: readFileSync(file) });
  });
}

export async function openHarness(page, srv) {
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  const requests = [];
  page.on('request', (r) => requests.push(r.url()));
  await page.goto(srv.appUrl + '__p08__/harness.html');
  await page.waitForFunction(() => window.__p08ready === true);
  return { errors, requests };
}
