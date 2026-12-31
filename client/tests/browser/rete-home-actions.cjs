'use strict';
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const APP_URL = process.env.APP_URL;
assert.ok(APP_URL, 'APP_URL is required');
const app = new URL(APP_URL);
assert.ok(app.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(app.hostname),
  `APP_URL must be loopback http://127.0.0.1 or http://localhost, got ${APP_URL}`);
const LOCALES = ['ko-KR', 'en-US'], MOBILE_WIDTHS = [390, 759];
// Opt-in negative control used by tests/browser/rete-home-contract.cjs.
// It injects a desktop-only web control after DOMContentLoaded so the
// "web should lack ..." assertions must fail for the selected reason.
const NEGATIVE = process.env.RETE_HOME_ACTIONS_NEGATIVE || '';
const NEGATIVES = ['unsupported-web-control'];
if (NEGATIVE && !NEGATIVES.includes(NEGATIVE)) {
  throw new Error(`unknown RETE_HOME_ACTIONS_NEGATIVE: ${NEGATIVE}`);
}
const nextFrames = page => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
const isLocal = url => { try { return ['127.0.0.1', 'localhost'].includes(new URL(url).hostname); } catch { return false; } };
const modeBtn = (page, mode) => page.locator(`[data-testid="app-ui-mode-${mode}"]`);
const sideState = page => page.evaluate(() => {
  const el = document.getElementById('rete-side-scroll');
  if (!el) return null;
  const r = el.getBoundingClientRect(), s = getComputedStyle(el), cls = String(el.className || '');
  const collapsed = s.display === 'none' || s.visibility === 'hidden' || !r.width || !r.height || r.right <= 0 || r.left >= innerWidth
    || el.hidden || el.getAttribute('aria-hidden') === 'true' || el.dataset.collapsed === 'true' || el.dataset.open === 'false' || /collaps|closed|hidden/i.test(cls);
  return { collapsed, w: r.width, h: r.height, x: r.x, y: r.y, cls };
});

async function verifyPairing(page, scope, name) {
  const btn = page.locator(scope).locator('button').filter({ hasText: /페어링|pairing/i }).first();
  await btn.waitFor({ state: 'visible', timeout: 15000 });
  const visible = () => page.locator('input[name="pairing"]:visible');
  const aria = () => btn.getAttribute('aria-expanded');
  const exp = await aria();
  assert.ok(exp === 'true' || exp === 'false', `${name}: toggle needs boolean aria-expanded, got ${exp}`);
  if (exp === 'true') await btn.click();
  assert.equal(await aria(), 'false', `${name}: toggle should start collapsed`);
  await visible().first().waitFor({ state: 'hidden', timeout: 5000 });
  await btn.click(); assert.equal(await aria(), 'true', `${name}: toggle should expand`);
  const input = visible().first();
  await input.waitFor({ state: 'visible', timeout: 5000 });
  await input.fill('a1'); assert.ok((await input.inputValue()).length > 0, `${name}: synthetic value not accepted`);
  await btn.click(); assert.equal(await aria(), 'false', `${name}: toggle should collapse`);
  await input.waitFor({ state: 'hidden', timeout: 5000 });
  const vals = await page.locator('input[name="pairing"]').evaluateAll(els => els.map(e => e.value));
  assert.ok(vals.every(v => v === ''), `${name}: pairing input not cleared on hide`);
  await btn.click(); assert.equal(await aria(), 'true', `${name}: toggle should reopen`);
  await input.waitFor({ state: 'visible', timeout: 5000 });
  assert.ok((await input.inputValue()) === '', `${name}: reopened pairing input should be empty`);
  await btn.click(); assert.equal(await aria(), 'false', `${name}: toggle should close again`);
}

async function verifySidebar(page) {
  const resize = async w => {
    await page.setViewportSize({ width: w, height: 900 });
    await page.waitForFunction(expected => {
      const el = document.querySelector('[data-testid="library-toggle"]');
      return !!el && el.getAttribute('aria-expanded') === expected;
    }, w >= 760 ? 'true' : 'false', { timeout: 3000 });
    await nextFrames(page);
    return sideState(page);
  };
  let st = await resize(1240);
  assert.ok(st && !st.collapsed, `1240px #rete-side-scroll should be expanded: ${JSON.stringify(st)}`);
  const navIds = ['home', 'devices', 'multiview', 'sessions', 'terminal', 'support', 'history', 'modules'];
  for (const hidden of ['title-lock', 'client-nav-otp-vault', 'tailscale-accounts'])
    assert.equal(await page.getByTestId(hidden).count(), 0, `web should lack ${hidden}`);
  for (const id of navIds) {
    const navButton = page.getByTestId(`client-nav-${id}`);
    await navButton.waitFor({ state: 'visible', timeout: 10000 });
    if (id === 'home') continue;
    await navButton.click();
    await page.locator(`.pro-destination[data-page="${id}"]`).waitFor({ state: 'visible', timeout: 10000 });
    assert.equal(await page.locator('.rete-main-grid').count(), 0, `${id} destination should hide dashboard grid`);
    if (id === 'devices') {
      for (const view of ['devices-view-grid', 'devices-view-list']) {
        const toggle = page.getByTestId(view);
        await toggle.waitFor({ state: 'visible', timeout: 10000 });
        await toggle.click();
        await nextFrames(page);
      }
    }
    if (id === 'multiview') await page.getByTestId('quad-desktop-workspace').waitFor({ state: 'visible', timeout: 10000 });
    if (id === 'terminal') await page.getByTestId('quad-terminal-workspace').waitFor({ state: 'visible', timeout: 10000 });
    if (id === 'terminal' || id === 'multiview') for (const n of [1, 2, 4]) {
      await page.getByTestId((id === 'terminal' ? 'terminal-layout-' : 'desktop-split-') + n).click();
      await nextFrames(page);
      assert.equal(await page.locator('.split-pane').count(), n, `${id} layout ${n} should render ${n} split panes`);
    }
    if (id === 'modules') await page.getByTestId('module-catalog').waitFor({ state: 'visible', timeout: 10000 });
    if (id === 'support') {
      await page.getByTestId('open-customer-portal-from-desk').click();
      await page.getByTestId('customer-support-portal').waitFor({ state: 'visible', timeout: 10000 });
      await page.getByTestId('open-customer-client').first().click();
      await page.getByTestId('customer-client-view').waitFor({ state: 'visible', timeout: 10000 });
      assert.ok(await page.getByTestId('customer-client-copy-code').isDisabled(), 'customer copy code should be disabled');
      await page.getByTestId('customer-return-support').click();
      await page.getByTestId('customer-support-portal').waitFor({ state: 'visible', timeout: 10000 });
    }
  }
  for (const [testid, pageName] of [['client-sidebar-support-portal', 'portal'], ['client-sidebar-customer-client', 'customer']]) {
    const button = page.getByTestId(testid);
    await button.waitFor({ state: 'visible', timeout: 10000 });
    await button.click();
    await page.locator(`.pro-destination[data-page="${pageName}"]`).waitFor({ state: 'visible', timeout: 10000 });
    assert.equal(await page.locator('.rete-main-grid').count(), 0, `${pageName} destination should hide dashboard grid`);
  }
  await page.getByTestId('client-nav-home').click();
  await page.locator('.rete-main-grid').first().waitFor({ state: 'visible', timeout: 10000 });
  assert.equal(await page.locator('.pro-destination').count(), 0, 'home tab should hide pro destinations');
  for (const width of MOBILE_WIDTHS) {
    st = await resize(width);
    assert.ok(st && st.collapsed, `${width}px #rete-side-scroll should start collapsed: ${JSON.stringify(st)}`);
    const toggle = page.locator('#library-toggle:visible, [data-testid="library-toggle"]:visible, .library-toggle:visible, [aria-controls="rete-side-scroll"]:visible').first();
    await toggle.waitFor({ state: 'visible', timeout: 10000 });
    const b = await toggle.boundingBox();
    assert.ok(b && b.x >= -1 && b.y >= -1 && b.x + b.width <= width + 1 && b.y + b.height <= 901, `${width}px library-toggle unreachable: ${JSON.stringify(b)}`);
    if (width === 759) {
      await toggle.click(); await nextFrames(page);
      st = await sideState(page);
      assert.ok(st && !st.collapsed, `${width}px #rete-side-scroll should open via library-toggle: ${JSON.stringify(st)}`);
    }
  }
  st = await resize(1240);
  assert.ok(st && !st.collapsed, `1240px #rete-side-scroll should be restored: ${JSON.stringify(st)}`);
}

async function runLocale(browser, lang) {
  const context = await browser.newContext({ locale: lang, viewport: { width: 1240, height: 900 }, serviceWorkers: 'block' });
  try {
    await context.route('**/*', route => { const url = route.request().url(); return /^https?:/i.test(url) && !isLocal(url) ? route.abort() : route.continue(); });
    if (NEGATIVE === 'unsupported-web-control') {
      await context.addInitScript(() => {
        document.addEventListener('DOMContentLoaded', () => {
          const button = document.createElement('button');
          button.type = 'button';
          button.dataset.testid = 'tailscale-accounts';
          button.textContent = 'Tailscale accounts';
          document.body.appendChild(button);
        });
      });
    }
    const page = await context.newPage();
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await modeBtn(page, 'pro').waitFor({ state: 'visible', timeout: 30000 });
    await verifyPairing(page, '.compact-head', `${lang} pro .compact-head`);
    await verifySidebar(page);
    await modeBtn(page, 'simple').click();
    await page.locator('.simple-home .connect-heading').first().waitFor({ state: 'visible', timeout: 30000 });
    await nextFrames(page);
    await verifyPairing(page, '.simple-home .connect-heading', `${lang} simple .connect-heading`);
    await modeBtn(page, 'pro').click();
    await page.locator('.compact-head').first().waitFor({ state: 'visible', timeout: 30000 });
    await verifyPairing(page, '.compact-head', `${lang} pro mode restored`);
  } finally {
    await context.close();
  }
}

(async () => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    for (const lang of LOCALES) await runLocale(browser, lang);
  } finally {
    await browser.close();
  }
  console.log(`OK: ${LOCALES.length} locales x pairing/mode/sidebar checks`);
})().catch(error => {
  console.error(error && error.stack ? error.stack : error);
  process.exitCode = 1;
});
