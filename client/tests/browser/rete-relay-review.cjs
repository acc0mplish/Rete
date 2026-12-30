const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.VITE_RETE_REDESIGN = '1';
const clientRoot = path.resolve(__dirname, '../..');
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rete-relay-review-'));
const outDir = path.join(tempRoot, 'build');

const fixtureSource = `
import { createRoot as fixtureRoot } from 'react-dom/client';
import { ServerForm } from './components/SettingsView';
import { api as fixtureAPI } from './lib/api';
import './styles.css';
import './lib/theme';
{
  const original = 'example.invalid:4040';
  window.calls = [];
  const cfg = {
    server: original,
    fingerprint: 'a'.repeat(64),
    defaultServer: original,
    defaultFingerprint: 'a'.repeat(64),
    relays: [],
  };
  fixtureAPI.serverSettings = {
    get: async () => cfg,
    set: async () => {
      window.calls.push('set');
      throw Error('unavailable');
    },
  };
  const host = document.createElement('dialog');
  document.body.appendChild(host);
  host.showModal();
  const fixture = fixtureRoot(host);
  fixture.render(
    <ServerForm
      original={original}
      onCancel={() => { window.calls.push('cancel'); fixture.unmount(); }}
      onSaved={() => window.calls.push('saved')}
    />,
  );
}
`;

(async () => {
  let browser;
  try {
    const { build } = await import('vite');
    await build({
      root: clientRoot,
      logLevel: 'error',
      plugins: [{
        name: 'relay-review-fixture',
        enforce: 'pre',
        transform(code, id) {
          if (id.endsWith('/components/SettingsView.tsx')) return code + '\nexport {ServerForm};';
          if (id === path.join(clientRoot, 'src/main.tsx')) return code + '\n' + fixtureSource;
        },
      }],
      build: { outDir, emptyOutDir: true },
    });

    browser = await chromium.launch({ channel: 'chrome' });
    for (const locale of ['en-US', 'ko-KR']) {
      for (const colorScheme of ['light', 'dark']) {
        for (const width of [390, 1440]) {
          const page = await browser.newPage({
            locale,
            colorScheme,
            viewport: { width, height: 900 },
          });
          page.setDefaultTimeout(5000);
          page.on('pageerror', error => console.error('pageerror:', error.message));
          await page.route('**/*', route => {
            const url = new URL(route.request().url());
            if (url.hostname !== '127.0.0.1') return route.abort();
            const pathname = decodeURIComponent(url.pathname);
            const relative = pathname.endsWith('/') ? pathname + 'index.html' : pathname;
            const file = path.resolve(outDir, '.' + relative);
            if (!file.startsWith(outDir + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
              return route.abort();
            }
            return route.fulfill({ path: file });
          });
          await page.routeWebSocket('**/*', ws => ws.close());
          try {
            await page.goto('http://127.0.0.1:18523/');
            await page.evaluate(theme => {
              document.documentElement.dataset.theme = theme;
            }, colorScheme);
            const fingerprint = page.locator('textarea[name=fingerprint]');
            const confirm = page.getByTestId('relay-trust-confirm');
            const save = page.locator('dialog button[type=submit]');
            const waitReviewState = checked => page.waitForFunction(value => {
              const box = document.querySelector('[data-testid=relay-trust-confirm]');
              const button = document.querySelector('dialog button[type=submit]');
              return Boolean(box && button) && box.checked === value && button.disabled === !value;
            }, checked);

            await fingerprint.fill('b'.repeat(64));
            await confirm.waitFor();
            assert.equal(await page.locator('.rete-relay-review').isVisible(), true, 'redrawn relay review must be visible');
            await waitReviewState(false);
            assert.equal(await confirm.isChecked(), false);
            assert.equal(await save.isDisabled(), true);

            await confirm.check();
            await waitReviewState(true);
            assert.equal(await save.isEnabled(), true);

            await fingerprint.fill('c'.repeat(64));
            await waitReviewState(false);
            assert.equal(await confirm.isChecked(), false, 'new replacement resets confirmation');
            assert.equal(await save.isDisabled(), true, 'save locked again after replacement');

            await page.locator('.form-actions .ghost-btn').click();
            assert.deepEqual(await page.evaluate(() => window.calls), ['cancel'], 'cancel must not write settings');
            console.log('PASS', width, locale, colorScheme);
          } finally {
            await page.close();
          }
        }
      }
    }
  } finally {
    if (browser) await browser.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
