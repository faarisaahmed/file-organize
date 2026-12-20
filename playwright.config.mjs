// Playwright 1.57.0 configuration (docs/SPEC.md §14). Owner: P00.
// Browser specs live in tests/web/** (*.spec.mjs) and tests/e2e/web-*.mjs; tests/js/** is node --test only.
// Each spec starts its own static server through tests/web/lib.mjs (startServer), so no webServer block here.
// SIFT_PW_CHANNEL=chrome uses installed Google Chrome (H.264/AAC media fixtures, §13.5 web-e2e).
import { defineConfig, devices } from 'playwright/test';

const channel = process.env.SIFT_PW_CHANNEL || undefined;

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
    { name: 'chromium', use: { ...devices['Desktop Chrome'], channel } },
  ],
});
