// Playwright 1.57.0 configuration (docs/SPEC.md §14). Owner: P00.
// Browser specs live in tests/web/** (*.spec.mjs) and tests/e2e/web-*.mjs; tests/js/** is node --test only.
// Each spec starts its own static server through tests/web/lib.mjs (startServer), so no webServer block here.
// SIFT_PW_CHANNEL=chrome uses installed Google Chrome (H.264/AAC media fixtures, §13.5 web-e2e).
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, devices } from 'playwright/test';

const channel = process.env.SIFT_PW_CHANNEL || undefined;

// The pinned test build of Chromium 143 aborts the whole browser process (FATAL "Detected dangling raw_ptr in
// unretained", partition_alloc_support.cc) now and then when a page with OPFS handles or workers closes; every later
// test in that worker then fails with "Target page, context or browser has been closed". That check is Chromium's own
// debugging aid (release Chrome only reports it), so it is turned off here. The last --disable-features wins, so
// Playwright's own list is repeated.
function disabledFeatures() {
  const file = path.join(path.dirname(fileURLToPath(import.meta.url)), 'node_modules/playwright-core/lib/server/chromium/chromiumSwitches.js');
  const flag = '--disable-features=';
  const own = createRequire(import.meta.url)(file).chromiumSwitches().find((s) => s.startsWith(flag));
  if (!own) throw new Error('playwright.config: Playwright no longer passes --disable-features; review this workaround');
  return `${own},PartitionAllocUnretainedDanglingPtr`;
}

export default defineConfig({
  testDir: 'tests',
  testMatch: ['web/**/*.spec.mjs', 'e2e/web-*.mjs'],
  outputDir: 'test-results',
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never', outputFolder: 'playwright-report' }]] : 'list',
  use: { trace: 'retain-on-failure', serviceWorkers: 'allow' },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'], channel, launchOptions: { args: [disabledFeatures()] } } },
  ],
});
