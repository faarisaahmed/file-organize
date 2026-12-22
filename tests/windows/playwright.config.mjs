// Playwright configuration of the Windows runs (.github/workflows/windows.yml). Owner: WINDOWS.
//   npx playwright test -c tests/windows/playwright.config.mjs [files]
//   SIFT_PW_CHANNEL=msedge   installed Microsoft Edge; unset: Playwright's Chromium
// The same settings as the main configuration, with two differences: the browser keeps its own user agent (the
// "Desktop Chrome" device pretends to be Chrome on Windows everywhere, which would hide a wrong platform check), and
// tests/windows/** is part of the run.
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import base from '../../playwright.config.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const [project] = base.projects;
const { userAgent, ...use } = project.use;

export default {
  ...base,
  testDir: path.join(ROOT, 'tests'),
  testMatch: [...base.testMatch, 'windows/**/*.spec.mjs'],
  outputDir: path.join(ROOT, 'test-results'),
  reporter: process.env.CI ? [['list'], ['html', { open: 'never', outputFolder: path.join(ROOT, 'playwright-report') }]] : 'list',
  projects: [{ ...project, use }],
};
