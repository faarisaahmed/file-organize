// "Open with" through the page on the real Mac engine: macOS' own list and icons, a pick, "Always use", the plain Open. Started by
// tests/e2e/test_mac_openwith.py with SIFT_OPENWITH_PAGE={port, cookie, out}; the test app it picks writes down which files it got.
import path from 'node:path';
import { test, expect } from 'playwright/test';

const MAC = process.env.SIFT_OPENWITH_PAGE ? JSON.parse(process.env.SIFT_OPENWITH_PAGE) : null;
const APP = 'Sift Test Receiver';

test('Mac engine: open with', async ({ page, context }) => {
  test.skip(!MAC, 'needs the Mac app: tests/e2e/test_mac_openwith.py');
  test.setTimeout(120000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const [name, value] = MAC.cookie.split('=');
  await context.addCookies([{ name, value, domain: '127.0.0.1', path: '/', httpOnly: true, sameSite: 'Strict' }]);
  await page.goto(`http://127.0.0.1:${MAC.port}/`);
  await page.waitForFunction(() => globalThis.__sift && globalThis.__sift.ready === true, null, { timeout: 30000 });
  await page.evaluate(() => globalThis.__sift.store.set({ sheet: null }));
  const shoot = async (what) => {
    for (const colorScheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme });
      await page.waitForTimeout(300);
      await page.screenshot({ path: path.join(MAC.out, `${what}-${colorScheme}.png`) });
    }
  };
  await page.fill('#search-input', 'harbour');
  await page.press('#search-input', 'Enter');
  const row = page.locator('#results-list [role=option]').filter({ hasText: 'page.txt' });
  const menu = page.locator('.ctx-menu:not(.ow-menu)');
  const sub = page.locator('.ow-menu');
  const app = sub.locator('.menu-item').filter({ hasText: APP });
  await row.click();
  await expect(page.locator('.pv-openwith')).toBeVisible();

  await row.click({ button: 'right' });
  await menu.getByRole('menuitem', { name: 'Open with' }).hover();
  await expect(app).toBeVisible();
  await expect(sub.locator('.menu-item').first()).toContainText('(default)');
  await expect(sub.locator('.ow-icon img').first()).toBeVisible({ timeout: 20000 });
  await expect(sub).not.toContainText('.app');
  await expect(sub.locator('[data-act="other"]')).toHaveCount(0);                     // --headless has no window for the dialog
  await sub.locator('.menu-item').nth(1).hover();
  await shoot('menu');
  await sub.getByRole('menuitemcheckbox').click();
  await app.click();
  await expect(page.locator('#view-toasts .toast').last()).toContainText(`Sift now opens .txt files with ${APP}.`, { timeout: 40000 });

  await page.locator('.pv-openwith').click();
  await expect(sub.locator('.menu-item').first()).toContainText(`${APP}(default)`);
  await expect(sub.locator('.ow-icon img').first()).toBeVisible();
  await shoot('preview');
  await page.keyboard.press('Escape');
  await page.locator('.pv-open').click();                                             // the plain Open follows the choice
  await page.evaluate(() => globalThis.__sift.store.set({ sheet: 'settings', sheetArgs: { section: 'opening' } }));
  await expect(page.locator('.open-rule')).toContainText(`.txt files open in ${APP}`);
  await shoot('settings');
});
