const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.VITE_RETE_REDESIGN = '1';

const root = path.resolve(__dirname, '../..');
const mainFile = path.join(root, 'src', 'main.tsx');
const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rete-device-library-'));
const fixture = `
import {store as deviceTest} from './lib/store';
window.uiFixture=(which)=>{const server=deviceTest.get().selectedServer;const item=(code,lastUsed)=>({server,code,alias:null,name:'Same Name',os:'windows',resume:null,lastUsed,quality:null});deviceTest.setDevices(which===0?[]:which===1?[item('645123',2000)]:[item('645123',2000),item('789231',1000),{...item('645123',3000),server:'other.invalid'}],false)};
`;

(async () => {
  let browser;
  try {
    const { build } = await import('vite');
    await build({
      root,
      logLevel: 'error',
      plugins: [{
        name: 'check-saved-devices',
        enforce: 'pre',
        transform(code, id) {
          return path.resolve(id.split('?')[0]) === mainFile ? code + fixture : null;
        },
      }],
      build: { outDir, emptyOutDir: true },
    });
    browser = await chromium.launch({ channel: 'chrome' });
    for (const locale of ['ko-KR', 'en-US']) {
      for (const width of [390, 1440]) {
        const page = await browser.newPage({ locale, viewport: { width, height: 900 } });
        page.setDefaultTimeout(5000);
        page.on('pageerror', (error) => console.error(error.message));
        await page.route('**/*', (route) => {
          const url = new URL(route.request().url());
          if (url.hostname !== '127.0.0.1') return route.abort();
          const file = path.join(outDir, '.' + url.pathname + (url.pathname.endsWith('/') ? 'index.html' : ''));
          if (file.startsWith(outDir + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) {
            return route.fulfill({ path: file });
          }
          return route.abort();
        });
        if (page.routeWebSocket) await page.routeWebSocket(/.*/, () => {});
        const storedCodes = () => page.evaluate(() =>
          /789231|645123/.test(JSON.stringify(localStorage) + JSON.stringify(sessionStorage)));
        try {
          await page.goto('http://127.0.0.1:18523/');
          await page.getByTestId('pro-navigation').waitFor();
          await page.evaluate(() => window.uiFixture(2));
          const fav = page.locator('.dl-fav');
          const search = page.locator('input[name=devices]');
          const chip = page.locator('.dl-chip');
          await page.waitForFunction(() => document.querySelectorAll('.dl-fav').length === 2);
          assert.equal(await page.locator('.devices-redesign').count(), 1);
          await fav.first().waitFor({ state: 'visible' });
          assert.equal(await fav.first().isVisible(), true);
          assert.equal(await page.locator('.device-item').count(), 2);
          assert.deepEqual(await page.locator('.device-name').allInnerTexts(), ['Same Name', 'Same Name']);
          await search.fill('789231');
          await page.waitForFunction(() => document.querySelectorAll('.dl-fav').length === 1);
          await fav.first().waitFor({ state: 'visible' });
          assert.equal(await fav.first().isVisible(), true);
          assert.match(await page.locator('.device-item').innerText(), /789\s*231/);
          await fav.first().press('Space');
          await page.waitForFunction(() => document.querySelector('.dl-fav')?.getAttribute('aria-pressed') === 'true');
          assert.equal(await storedCodes(), false);
          await search.fill('');
          await page.waitForFunction(() => document.querySelectorAll('.dl-fav').length === 2);
          await chip.nth(4).click();
          await page.waitForFunction(() => document.querySelectorAll('.dl-fav').length === 1);
          await fav.first().waitFor({ state: 'visible' });
          assert.equal(await fav.first().isVisible(), true);
          assert.match(await page.locator('.device-item').innerText(), /789\s*231/);
          await page.evaluate(() => window.uiFixture(1));
          await fav.first().waitFor({ state: 'detached' });
          assert.equal(await page.locator('.device-item').count(), 0);
          assert.equal(await storedCodes(), false);
          await chip.nth(2).click();
          await page.locator('.device-item').waitFor();
          assert.equal(await page.locator('.device-item').count(), 1);
          await fav.first().waitFor({ state: 'visible' });
          assert.equal(await fav.first().isVisible(), true);
          assert.match(await page.locator('.device-item').innerText(), /645\s*123/);
          assert.equal(await fav.first().getAttribute('aria-pressed'), 'false');
          console.log('PASS', width, locale, 'same-name, other relay, search, favorite, deleted target, no codes persisted');
        } finally {
          await page.close();
        }
      }
    }
  } finally {
    await browser?.close();
    fs.rmSync(outDir, { recursive: true, force: true });
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
