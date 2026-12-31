'use strict';
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const APP_URL = process.env.APP_URL; assert.ok(APP_URL, 'APP_URL is required');
const app = new URL(APP_URL);
assert.ok(app.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(app.hostname), `APP_URL must be loopback http://127.0.0.1 or http://localhost, got ${app.protocol}//${app.hostname}`);
const SUPPORT_PATH = `${app.pathname.replace(/\/+$/, '').replace(/\/support$/, '')}/support/`;
const SUPPORT_URL = new URL(SUPPORT_PATH, app.origin).href;
const ARCH = '[data-testid="download-arch-select"]', CHANNEL = '[data-testid="download-channel-select"]';
const WIN_BTN = '[data-testid="download-btn-windows"]', WIN_RELEASE = '[data-testid="download-release-windows"]';
const LOCALES = ['ko-KR', 'en-US'];
const VIEWPORTS = [{ width: 320, height: 568 }, { width: 390, height: 844 }, { width: 1440, height: 900 }];
const HASH = 'a'.repeat(64), SIGNATURE = Buffer.alloc(64).toString('base64'), KEY_ID = 'test', SCRIPT_ID = 'rete-customer-release-metadata';
const isLocal = u => { try { return ['127.0.0.1', 'localhost'].includes(new URL(u).hostname); } catch { return false; } };
const metadata = role => JSON.stringify({ schema: 'rete.support.customer-releases.v1', releases: [{ role, version: '1.2.3', platform: 'windows', arch: 'x64', channel: 'stable', url: '/downloads/client.msi', sha256: HASH, signature: { algorithm: 'ed25519', keyId: KEY_ID, value: SIGNATURE } }] });
const isSupportDoc = url => { try { const u = new URL(url); return u.origin === app.origin && (u.pathname === SUPPORT_PATH || u.pathname === `${SUPPORT_PATH}index.html`); } catch { return false; } };
const frames = page => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
async function pick(page, arch, channel) {
  await page.selectOption(ARCH, arch);
  await page.selectOption(CHANNEL, channel);
  await frames(page);
}
async function newHarness(browser, lang) {
  const context = await browser.newContext({ locale: lang, viewport: VIEWPORTS[2], serviceWorkers: 'block' }), external = [], downloads = [], state = { json: null };
  await context.route('**/*', async route => {
    const req = route.request(), url = req.url();
    if (/^https?:/i.test(url) && !isLocal(url)) { external.push(url); return route.abort(); }
    const { pathname } = new URL(url);
    if (pathname.startsWith('/downloads/')) { downloads.push(pathname); return route.abort(); }
    if (state.json !== null && req.resourceType() === 'document' && isSupportDoc(url)) {
      const response = await route.fetch(), html = await response.text();
      assert.ok(/<\/head>/i.test(html), `support HTML has no </head>: ${pathname}`);
      const tag = `<script id="${SCRIPT_ID}" type="application/json">${state.json}</script>`;
      return route.fulfill({ response, body: html.replace(/<\/head>/i, m => `${tag}${m}`) });
    }
    return route.continue();
  });
  const page = await context.newPage();
  return { context, page, state, external, downloads };
}
async function loaded(page) {
  await page.locator(ARCH).waitFor({ state: 'visible', timeout: 30000 });
  await pick(page, 'x64', 'stable');
}
async function assertEnabled(page, ctx) {
  const b = await page.locator(WIN_BTN).evaluate(el => ({ tag: el.tagName, href: el.getAttribute('href'), resolved: el.href, download: el.getAttribute('download'), disabled: el.disabled === true || el.getAttribute('aria-disabled') === 'true' }));
  assert.ok(b.tag === 'A' && !b.disabled && b.href === '/downloads/client.msi' && b.resolved === `${app.origin}/downloads/client.msi` && b.download === 'client.msi', `${ctx} download-btn-windows is not a correct anchor: ${JSON.stringify(b)}`);
}
async function assertDisabled(page, ctx) {
  const b = await page.locator(WIN_BTN).evaluate(el => ({ tag: el.tagName, href: el.getAttribute('href'), disabled: el.disabled === true || el.getAttribute('aria-disabled') === 'true' }));
  assert.ok(b.tag === 'BUTTON' && b.disabled && b.href === null, `${ctx} download-btn-windows is not disabled: ${JSON.stringify(b)}`);
  assert.equal(await page.locator(WIN_RELEASE).count(), 0, `${ctx} release details shown while disabled`);
  await page.locator('[data-testid="download-reason-windows"]').waitFor({ state: 'visible', timeout: 5000 });
}
async function runLocale(browser, lang) {
  const h = await newHarness(browser, lang), { page, state } = h;
  state.json = metadata('customer');
  await page.goto(SUPPORT_URL, { waitUntil: 'domcontentloaded' });
  await loaded(page);
  assert.equal(await page.evaluate(() => document.documentElement.lang), lang.startsWith('ko') ? 'ko' : 'en', `[lang=${lang}] html lang mismatch`);
  await page.locator(WIN_RELEASE).waitFor({ state: 'visible', timeout: 10000 });
  await assertEnabled(page, `[lang=${lang}] customer`);
  for (const vp of VIEWPORTS) {
    await page.setViewportSize(vp); await frames(page);
    const ctx = `[lang=${lang} width=${vp.width}]`;
    await page.locator(`${WIN_RELEASE} details`).evaluate(d => { d.open = false; }); await page.locator(`${WIN_RELEASE} summary`).click(); await frames(page);
    const s = await page.evaluate(sel => {
      const details = document.querySelector(sel).querySelector('details');
      return { open: details.open, codes: [...details.querySelectorAll('code')].map(c => c.textContent), vw: innerWidth, sw: document.scrollingElement.scrollWidth, bw: document.body.scrollWidth };
    }, WIN_RELEASE);
    const missing = [HASH, SIGNATURE, KEY_ID, 'client.msi', 'ed25519'].filter(v => !s.codes.includes(v));
    assert.ok(s.open && missing.length === 0, `${ctx} disclosure open=${s.open}, missing full values ${JSON.stringify(missing)}`);
    assert.ok(s.sw <= s.vw + 1 && s.bw <= s.vw + 1, `${ctx} horizontal overflow with disclosure open: ${JSON.stringify(s)}`);
  }
  for (const [arch, channel, label] of [['arm64', 'stable', 'arch mismatch'], ['x64', 'beta', 'channel mismatch']]) { await pick(page, arch, channel); await assertDisabled(page, `[lang=${lang}] ${label}`); }
  await pick(page, 'x64', 'stable'); await assertEnabled(page, `[lang=${lang}] restored`);
  state.json = metadata('agent'); await page.reload({ waitUntil: 'domcontentloaded' });
  await loaded(page); await assertDisabled(page, `[lang=${lang}] role=agent`);
  state.json = null; await page.reload({ waitUntil: 'domcontentloaded' });
  await loaded(page); await assertDisabled(page, `[lang=${lang}] absent metadata`);
  assert.equal(h.external.length, 0, `[lang=${lang}] external requests attempted: ${h.external.join(', ')}`);
  assert.equal(h.downloads.length, 0, `[lang=${lang}] download artifact requested: ${h.downloads.join(', ')}`);
  await h.context.close();
}
(async () => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    for (const lang of LOCALES) await runLocale(browser, lang);
  } finally {
    await browser.close();
  }
  console.log(`OK: ${LOCALES.length} locales x ${VIEWPORTS.length} viewports: customer release metadata, mismatches, role=agent, absent metadata`);
})().catch(error => { console.error(error && error.stack ? error.stack : error); process.exitCode = 1; });
