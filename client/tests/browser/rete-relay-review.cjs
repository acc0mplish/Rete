const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.VITE_RETE_REDESIGN = '1';
const clientRoot = path.resolve(__dirname, '../..');
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rete-relay-review-'));
const outDir = path.join(tempRoot, 'build');
const originalServer = 'example.invalid:4040';
const initialFingerprint = 'a'.repeat(64);
const tcp443Address = 'tcp443://relay.example.invalid:443';
const udp443Address = 'relay.example.invalid:443';
const validPin = '0123456789abcdef'.repeat(4);
const malformedPins = ['g'.repeat(64), 'b'.repeat(63), 'b'.repeat(65)];
// Opt-in in-memory pre-transform used by tests/browser/rete-home-contract.cjs.
// "drop-on-saved" removes the SettingsView primary-server commit so the
// contract test can prove the save assertions actually fail.
const NEGATIVE = process.env.RETE_RELAY_REVIEW_NEGATIVE || '';
const NEGATIVE_TARGET = 'onSaved(await settings.set(server, fp));';
const NEGATIVES = ['drop-on-saved'];
if (NEGATIVE && !NEGATIVES.includes(NEGATIVE)) {
  throw new Error(`unknown RETE_RELAY_REVIEW_NEGATIVE: ${NEGATIVE}`);
}

const fixtureSource = `
import { createRoot as fixtureRoot } from 'react-dom/client';
import { ServerForm } from './components/SettingsView';
import { api as fixtureAPI } from './lib/api';
import './styles.css';
import './lib/theme';
{
  const original = ${JSON.stringify(originalServer)};
  window.calls = [];
  window.saved = [];
  let cfg = {
    server: original,
    fingerprint: ${JSON.stringify(initialFingerprint)},
    defaultServer: original,
    defaultFingerprint: ${JSON.stringify(initialFingerprint)},
    relays: [],
  };
  fixtureAPI.serverSettings = {
    get: async () => cfg,
    set: async (server, fingerprint) => {
      window.calls.push('set');
      window.saved.push({ server, fingerprint });
      cfg = { ...cfg, server, fingerprint };
      return cfg;
    },
    setRelays: async (relays) => {
      window.calls.push('setRelays');
      window.saved.push({ relays });
      cfg = { ...cfg, relays };
      return cfg;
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
          if (id.endsWith('/components/SettingsView.tsx')) {
            let next = code;
            if (NEGATIVE === 'drop-on-saved') {
              if (!next.includes(NEGATIVE_TARGET)) {
                throw new Error(`relay-review negative control target not found: ${NEGATIVE_TARGET}`);
              }
              next = next.replace(NEGATIVE_TARGET, '');
              if (next.includes(NEGATIVE_TARGET)) {
                throw new Error(`relay-review negative control left target in place: ${NEGATIVE_TARGET}`);
              }
            }
            return next + '\nexport {ServerForm};';
          }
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
            const serverInput = page.locator('input[name=server]');
            const fingerprint = page.locator('textarea[name=fingerprint]');
            const confirm = page.getByTestId('relay-trust-confirm');
            const save = page.locator('dialog button[type=submit]');
            const waitReviewState = checked => page.waitForFunction(value => {
              const box = document.querySelector('[data-testid=relay-trust-confirm]');
              const button = document.querySelector('dialog button[type=submit]');
              return Boolean(box && button) && box.checked === value && button.disabled === !value;
            }, checked);
            const waitFormState = expected => page.waitForFunction(state => {
              const address = document.querySelector('input[name=server]');
              const fp = document.querySelector('textarea[name=fingerprint]');
              const button = document.querySelector('dialog button[type=submit]');
              const box = document.querySelector('[data-testid=relay-trust-confirm]');
              if (!address || !fp || !button) return false;
              if (state.address !== undefined && address.value !== state.address) return false;
              if (state.fingerprint !== undefined && fp.value !== state.fingerprint) return false;
              if (state.invalid !== undefined && (fp.getAttribute('aria-invalid') === 'true') !== state.invalid) return false;
              if (state.saveDisabled !== undefined && button.disabled !== state.saveDisabled) return false;
              if (state.confirm !== undefined && (!box || box.checked !== state.confirm)) return false;
              return true;
            }, expected);
            const waitSaved = async count => {
              try {
                await page.waitForFunction(expected => (
                  window.saved.length === expected &&
                  window.calls.filter(call => call === 'saved').length === expected &&
                  !document.querySelector('input[name=server]').disabled
                ), count);
              } catch (error) {
                throw new Error(`waitSaved(${count}) failed: saved settings were not committed or acknowledged (${error && error.message ? error.message : error})`);
              }
            };
            const attemptBlockedSave = async () => {
              await serverInput.press('Enter');
              await fingerprint.press('Enter');
              await page.locator('dialog form').evaluate(form => form.requestSubmit());
              await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 0)));
            };
            const transportState = () => page.evaluate(() => ({ calls: window.calls, saved: window.saved }));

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

            await page.reload();
            await page.waitForFunction(({ server, pin }) => {
              const address = document.querySelector('input[name=server]');
              const fp = document.querySelector('textarea[name=fingerprint]');
              return Boolean(address && fp) && address.value === server && fp.value === pin;
            }, { server: originalServer, pin: initialFingerprint });
            await page.evaluate(theme => {
              document.documentElement.dataset.theme = theme;
            }, colorScheme);
            assert.deepEqual(await transportState(), { calls: [], saved: [] }, 'reload must start with an idle fixture transport');

            await serverInput.fill(tcp443Address);
            await waitFormState({ address: tcp443Address, fingerprint: '', invalid: true, saveDisabled: true });
            assert.equal(await save.isDisabled(), true, 'tcp443 relay missing its pin must block save');
            await attemptBlockedSave();
            assert.deepEqual(await transportState(), { calls: [], saved: [] }, 'missing tcp443 pin must never reach transport');

            for (const malformed of malformedPins) {
              await fingerprint.fill(malformed);
              await waitFormState({ fingerprint: malformed, invalid: true, saveDisabled: true });
              assert.equal(await fingerprint.getAttribute('aria-invalid'), 'true', `malformed pin ${malformed} must be flagged`);
              await attemptBlockedSave();
              assert.deepEqual(await transportState(), { calls: [], saved: [] }, `malformed pin ${malformed} must never reach transport`);
            }

            await fingerprint.fill(validPin);
            await waitFormState({ fingerprint: validPin, invalid: false, saveDisabled: true });
            await confirm.waitFor({ state: 'visible' });
            assert.equal(await page.locator('.rete-relay-review').isVisible(), true, 'tcp443 replacement must show the trust review');
            assert.equal(await confirm.isChecked(), false, 'trust confirmation starts unchecked');
            assert.equal(await save.isDisabled(), true, 'valid pin alone must wait for trust confirmation');
            await confirm.check();
            await waitReviewState(true);
            assert.equal(await save.isEnabled(), true, 'valid lowercase pin and trust confirmation enable save');
            await save.click();
            await waitSaved(1);
            assert.deepEqual(await page.evaluate(() => window.saved), [
              { server: tcp443Address, fingerprint: validPin },
            ], 'saved tcp443 address must retain its exact scheme and pin');

            await serverInput.fill(udp443Address);
            await waitFormState({ address: udp443Address, fingerprint: '', invalid: false, saveDisabled: true });
            await confirm.waitFor({ state: 'visible' });
            assert.equal(await page.locator('.rete-relay-review').isVisible(), true, 'UDP 443 replacement must show the trust review');
            assert.equal(await confirm.isChecked(), false, 'address change resets trust confirmation');
            assert.equal(await save.isDisabled(), true);
            await confirm.check();
            await waitReviewState(true);
            assert.equal(await save.isEnabled(), true, 'normal UDP 443 must be accepted without a pin once trust is confirmed');
            await save.click();
            await waitSaved(2);
            assert.deepEqual(await page.evaluate(() => window.saved), [
              { server: tcp443Address, fingerprint: validPin },
              { server: udp443Address, fingerprint: '' },
            ], 'saved address must keep tcp443 exact/pinned while UDP 443 saves unpinned');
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
