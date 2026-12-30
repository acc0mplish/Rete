'use strict';
const assert = require('node:assert/strict');
const { chromium } = require('playwright');

const APP_URL = process.env.APP_URL;
assert.ok(APP_URL, 'APP_URL is required');
const app = new URL(APP_URL);
assert.ok(app.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(app.hostname),
  `APP_URL must be loopback http://127.0.0.1 or http://localhost, got ${app.protocol}//${app.hostname}`);

const WIDTHS = [320, 390, 561, 640, 767, 768, 1440];
const HEIGHTS = { 320: 568, 390: 844, 561: 800, 640: 800, 767: 800, 768: 800, 1440: 900 };
const LOCALES = ['ko-KR', 'en-US'];
const PATHS = { support: '/support/', customer: '/customer/' };
const urlFor = p => new URL(p, app.origin).href;
const norm = p => p.replace(/\/+$/, '');
const isLocal = u => { try { const h = new URL(u).hostname; return ['127.0.0.1', 'localhost'].includes(h); } catch { return false; } };
const safeHost = u => { try { return new URL(u).hostname; } catch { return 'invalid'; } };
const safePath = u => { try { return new URL(u).pathname; } catch { return 'invalid'; } };
const nextFrames = page => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
const fmt = b => b ? JSON.stringify({x:b.x, y:b.y, width:b.width, height:b.height}) : 'null';
const HANDOFF = { support: '[data-testid="open-customer-client"]', customer: '[data-testid="customer-return-support"]' };

async function verify(page, lang, route, width) {
  const s = await page.evaluate(({ route, HANDOFF }) => {
    const vis = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const st = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && st.display !== 'none' && st.visibility !== 'hidden';
    };
    const box = el => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height, right: r.right, bottom: r.bottom };
    };
    const first = sel => [...document.querySelectorAll(sel)].find(vis) || null;
    const btn = first(HANDOFF[route]);
    const fruits = [...document.querySelectorAll('.cc-fruit-grid .cc-fruit')].filter(vis);
    const grid = first('.cc-fruit-grid');
    let inner = 0;
    if (grid) {
      const st = getComputedStyle(grid);
      inner = grid.getBoundingClientRect().width - ['Left', 'Right'].reduce((n, k) =>
        n + parseFloat(st[`padding${k}`]) + parseFloat(st[`border${k}Width`]), 0);
    }
    const se = document.scrollingElement;
    const rpIcon = route === 'support' ? box(first('.rp-brand-icon')) : null;
    const rpName = route === 'support' ? box(first('.rp-brand-name')) : null;
    let ccImg = null;
    let ccWord = null;
    if (route === 'customer') {
      ccImg = box(first('.cc-brand img'));
      const wordEl = document.querySelector('.cc-brand-word');
      ccWord = { exists: !!wordEl, visible: vis(wordEl), box: box(wordEl) };
    }
    return {
      vw: innerWidth, vh: innerHeight, sw: se ? se.scrollWidth : 0, bodySw: document.body ? document.body.scrollWidth : 0,
      icon: rpIcon, name: rpName, ccImg, ccWord,
      handoff: box(btn), enabled: !!btn && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true',
      fruitCount: fruits.length, gridInner: inner, last: box(fruits[fruits.length - 1]),
    };
  }, { route, HANDOFF });
  const ctx = `[lang=${lang} route=${route} width=${width} inner=${s.vw}x${s.vh}]`;
  assert.ok(s.sw <= s.vw + 1 && s.bodySw <= s.vw + 1, `${ctx} horizontal page scroll scrollWidth=${s.sw}/${s.bodySw}`);
  if (route === 'support') {
    for (const [name, b] of [['.rp-brand-icon', s.icon], ['.rp-brand-name', s.name]]) {
      assert.ok(b && b.width > 0 && b.height > 0, `${ctx} ${name} not visible ${fmt(b)}`);
      assert.ok(b.x >= -1 && b.y >= -1 && b.right <= s.vw + 1 && b.bottom <= s.vh + 1, `${ctx} ${name} outside viewport ${fmt(b)}`);
    }
  } else {
    assert.ok(s.ccImg && s.ccImg.width > 0 && s.ccImg.height > 0, `${ctx} .cc-brand img not visible ${fmt(s.ccImg)}`);
    assert.ok(s.ccImg.x >= -1 && s.ccImg.y >= -1 && s.ccImg.right <= s.vw + 1 && s.ccImg.bottom <= s.vh + 1, `${ctx} .cc-brand img outside viewport ${fmt(s.ccImg)}`);
    assert.ok(s.ccWord && s.ccWord.exists, `${ctx} .cc-brand-word missing`);
    if (width >= 768 || s.ccWord.visible) {
      const b = s.ccWord.box;
      assert.ok(s.ccWord.visible && b && b.width > 0 && b.height > 0, `${ctx} .cc-brand-word not visible ${fmt(b)}`);
      assert.ok(b.x >= -1 && b.y >= -1 && b.right <= s.vw + 1 && b.bottom <= s.vh + 1, `${ctx} .cc-brand-word outside viewport ${fmt(b)}`);
    }
  }
  assert.ok(s.handoff && s.handoff.width > 0 && s.handoff.height > 0 && s.enabled, `${ctx} handoff not visible/enabled ${fmt(s.handoff)}`);
  assert.ok(s.handoff.x >= -1 && s.handoff.right <= s.vw + 1, `${ctx} handoff horizontally unreachable ${fmt(s.handoff)}`);
  if (route === 'customer') {
    assert.equal(s.fruitCount, 5, `${ctx} expected 5 visible fruit cards, got ${s.fruitCount}`);
    assert.ok(s.last && s.gridInner > 0, `${ctx} fruit grid/tile missing last=${fmt(s.last)} gridInner=${s.gridInner}`);
    if (width < 640) assert.ok(s.last.width >= s.gridInner - 4, `${ctx} orphan last tile last=${fmt(s.last)} gridInner=${s.gridInner}`);
  }
}

async function handoff(page, from, to) {
  const sel = HANDOFF[from];
  const loc = page.locator(`${sel}:visible`).first();
  await loc.waitFor({ state: 'visible', timeout: 15000 });
  const b = await loc.boundingBox();
  assert.ok(b && b.x >= -1 && b.x + b.width <= page.viewportSize().width + 1, `[${from}->${to}] handoff unreachable ${fmt(b)}`);
  await loc.click({ timeout: 15000 });
  await page.waitForURL(u => isLocal(u.href) && norm(u.pathname) === norm(PATHS[to]), { timeout: 15000 });
  assert.ok(isLocal(page.url()), `[${from}->${to}] handoff left loopback: ${safePath(page.url())}`);
  if (to === 'customer') {
    await page.locator('.cc-fruit-grid:visible').first().waitFor({ timeout: 15000 });
    await page.locator('.cc-fruit-grid .cc-fruit:visible').nth(4).waitFor({ timeout: 15000 });
    assert.equal(await page.locator('.cc-fruit-grid .cc-fruit:visible').count(), 5, `[${from}->${to}] expected 5 visible fruit cards`);
  } else {
    await page.locator('.rp-brand-name:visible').first().waitFor({ timeout: 15000 });
    await page.locator(`${HANDOFF.support}:visible`).first().waitFor({ timeout: 15000 });
  }
}

async function runLocale(browser, lang) {
  const context = await browser.newContext({ locale: lang, viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  try {
    const external = [];
    const submits = [];
    await context.route('**/*', route => {
      const url = route.request().url();
      if (/^https?:/i.test(url) && !isLocal(url)) {
        external.push(url);
        return route.abort();
      }
      return route.continue();
    });
    const page = await context.newPage();
    page.on('request', req => {
      if (req.isNavigationRequest() && req.method() !== 'GET') submits.push(`${req.method()} ${safePath(req.url())}`);
    });
    await page.goto(urlFor(PATHS.support), { waitUntil: 'domcontentloaded' });
    await page.locator('.rp-brand-name:visible').first().waitFor({ timeout: 30000 });
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: HEIGHTS[width] });
      await nextFrames(page);
      await verify(page, lang, 'support', width);
    }
    await page.goto(urlFor(PATHS.customer), { waitUntil: 'domcontentloaded' });
    await page.locator('.cc-fruit-grid .cc-fruit:visible').nth(4).waitFor({ timeout: 30000 });
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: HEIGHTS[width] });
      await nextFrames(page);
      await verify(page, lang, 'customer', width);
    }
    await page.setViewportSize({ width: 390, height: HEIGHTS[390] });
    await nextFrames(page);
    await handoff(page, 'customer', 'support');
    await handoff(page, 'support', 'customer');
    await nextFrames(page);
    await verify(page, lang, 'customer', 390);
    assert.equal(external.length, 0, `[lang=${lang}] external requests attempted: ${external.map(safeHost).join(', ')}`);
    assert.equal(submits.length, 0, `[lang=${lang}] submit navigation detected: ${submits.join(', ')}`);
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
  console.log(`OK: ${LOCALES.length} locales x ${WIDTHS.length} widths x /support/ + /customer/ + handoff roundtrip`);
})().catch(error => {
  console.error(error && error.stack ? error.stack : error);
  process.exitCode = 1;
});
