'use strict';
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const APP_URL = process.env.APP_URL;
assert.ok(APP_URL, 'APP_URL is required');
const app = new URL(APP_URL);
assert.ok(app.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(app.hostname),
  `APP_URL must be loopback http://127.0.0.1 or http://localhost, got ${APP_URL}`);
const LOCALES = ['ko-KR', 'en-US'], MOBILE_WIDTHS = [390, 759];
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
  const recent = page.locator('.rete-side button:visible, .rete-side a:visible, .rete-side [role="button"]:visible, .rete-side [role="tab"]:visible, .rete-side [role="menuitem"]:visible').filter({ hasText: /최근|recent/i }).first();
  await recent.waitFor({ state: 'visible', timeout: 10000 });
  await recent.click();
  await page.waitForFunction(() => { const el = document.getElementById('rete-recent'), a = document.activeElement; return !!el && !!a && (a === el || el.contains(a)); }, null, { timeout: 10000 });
  const recentDestination = page.locator('#rete-recent.pro-destination[data-page="recent"]');
  await recentDestination.waitFor({ state: 'visible', timeout: 10000 });
  assert.equal(await page.locator('.rete-main-grid').count(), 0, 'recent destination should hide dashboard grid');
  await page.locator('.pro-nav-item[href="#rete-groups"]').click();
  const groupsDestination = page.locator('#rete-groups.pro-destination');
  await groupsDestination.waitFor({ state: 'visible', timeout: 10000 });
  assert.equal(await page.locator('.rete-main-grid').count(), 0, 'groups destination should hide dashboard grid');
  const navModes = page.locator('.pro-nav-mode');
  const navModeCount = await navModes.count();
  assert.ok(navModeCount > 0, 'expected at least one .pro-nav-mode control');
  for (let i = 0; i < navModeCount; i++) {
    const mode = navModes.nth(i);
    await mode.click();
    await nextFrames(page);
    assert.equal(await mode.getAttribute('aria-current'), 'page', `.pro-nav-mode[${i}] should be active after click`);
    assert.equal(await page.locator('.rete-main-grid').count(), 0, `.pro-nav-mode[${i}] should hide dashboard grid`);
    const connect = page.locator('.pro-destination[data-page="connect"] .compact-connect');
    await connect.first().waitFor({ state: 'visible', timeout: 10000 });
  }
  await page.locator('.home-tab').click();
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
