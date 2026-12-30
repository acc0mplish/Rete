'use strict';
const assert = require('node:assert/strict');
const { chromium } = require('playwright');

const APP_URL = process.env.APP_URL;
assert.ok(APP_URL, 'APP_URL is required');
const app = new URL(APP_URL);
assert.ok(app.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(app.hostname),
  `APP_URL must be loopback http://127.0.0.1 or http://localhost, got ${APP_URL}`);

const SIZES = [[1440, 900], [1240, 900], [1024, 900], [1023, 900], [981, 900], [980, 900], [861, 900], [860, 900], [780, 540]];
const SEEK = [...SIZES, ...SIZES.slice(0, -1).reverse()];
const MODES = ['pro', 'simple'];
const LOCALES = ['ko-KR', 'en-US'];
const nextFrames = page => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
const isLocal = url => { try { return ['127.0.0.1', 'localhost'].includes(new URL(url).hostname); } catch { return false; } };
const fmt = b => (b ? `[x=${b.x.toFixed(1)} y=${b.y.toFixed(1)} r=${b.right.toFixed(1)} b=${b.bottom.toFixed(1)}]` : 'null');

async function verify(page, lang, mode, width, height) {
  const snap = await page.evaluate(mode => {
    const vis = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
    };
    const pick = sel => [...document.querySelectorAll(sel)].find(vis) || null;
    const box = el => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom };
    };
    const sideSel = mode === 'pro' ? '.rete-side' : '.simple-home-devices';
    const connSel = mode === 'pro' ? '.compact-connect' : '.simple-home-connect';
    const inputs = [...document.querySelectorAll('.connect-card input[name="code"]')].filter(vis).map(box);
    const overflow = [];
    for (const sel of ['.rete-main', '.simple-home', '.connect-card']) {
      [...document.querySelectorAll(sel)].filter(vis).forEach((el, i) => {
        if (el.scrollWidth > el.clientWidth + 1) overflow.push({ sel, i, scrollWidth: el.scrollWidth, clientWidth: el.clientWidth });
      });
    }
    if (mode === 'simple') {
      [...document.querySelectorAll('.simple-home .devices .card-head')].filter(vis).forEach((head, i) => {
        const btn = [...head.children].find(el => el.matches('.ghost-btn[aria-haspopup="dialog"]') && vis(el));
        if (!btn) return;
        const title = [...head.querySelectorAll('.card-title, .title, [class*="title"], [data-testid*="title"], h1, h2, h3, h4, h5, h6')]
          .find(el => !btn.contains(el) && vis(el) && el.textContent.trim())
          || [...head.children].find(el => el !== btn && vis(el) && el.textContent.trim());
        if (!title) return;
        const range = document.createRange();
        range.selectNodeContents(title);
        const tr = range.getBoundingClientRect();
        const br = btn.getBoundingClientRect();
        const iw = Math.min(tr.right, br.right) - Math.max(tr.left, br.left);
        const ih = Math.min(tr.bottom, br.bottom) - Math.max(tr.top, br.top);
        if (iw > 1 && ih > 1) overflow.push({ sel: '.simple-home .devices .card-head title', i, title: title.textContent.trim(), intersectionWidth: iw, intersectionHeight: ih });
      });
    }
    return {
      vw: innerWidth, vh: innerHeight, pageLang: document.documentElement.lang || null,
      side: box(pick(sideSel)), connect: box(pick(connSel)), inputs, strip: box(pick('.rete-relay-strip')),
      footer: box(pick('.rete-relay-strip')),
      host: box(pick('.rete-col-host')), connectCol: box(pick('.rete-col-connect')), overflow,
    };
  }, mode);
  const ctx = `[lang=${lang} mode=${mode} size=${width}x${height} inner=${snap.vw}x${snap.vh} pageLang=${snap.pageLang}]`;
  assert.ok(snap.side && snap.connect, `${ctx} side/connect missing side=${fmt(snap.side)} connect=${fmt(snap.connect)}`);
  assert.ok(snap.side.right <= snap.connect.x + 1, `${ctx} side must be left of connect side=${fmt(snap.side)} connect=${fmt(snap.connect)}`);
  assert.ok(snap.inputs.length > 0, `${ctx} no visible .connect-card input[name=code]`);
  assert.ok(snap.strip, `${ctx} .rete-relay-strip not visible`);
  for (const input of snap.inputs) {
    assert.ok(input.x >= -1 && input.y >= -1 && input.right <= snap.vw + 1 && input.bottom <= snap.vh + 1, `${ctx} code input outside viewport input=${fmt(input)}`);
    assert.ok(input.bottom <= snap.strip.y + 1, `${ctx} code input not above relay strip input=${fmt(input)} strip=${fmt(snap.strip)}`);
  }
  assert.ok(snap.footer, `${ctx} footer not visible`);
  assert.ok(snap.footer.x >= -1 && snap.footer.y >= -1 && snap.footer.right <= snap.vw + 1 && snap.footer.bottom <= snap.vh + 1, `${ctx} footer outside viewport footer=${fmt(snap.footer)}`);
  assert.equal(snap.overflow.length, 0, `${ctx} horizontal overflow ${JSON.stringify(snap.overflow)}`);
  if (mode === 'pro') {
    assert.ok(snap.host && snap.connectCol, `${ctx} pro columns missing host=${fmt(snap.host)} connect=${fmt(snap.connectCol)}`);
    const rowOverlap = Math.min(snap.host.bottom, snap.connectCol.bottom) - Math.max(snap.host.y, snap.connectCol.y);
    const sideBySide = snap.host.right <= snap.connectCol.x + 1 || snap.connectCol.right <= snap.host.x + 1;
    assert.ok(rowOverlap >= Math.min(snap.host.h, snap.connectCol.h) * 0.5 && sideBySide, `${ctx} pro columns must share row host=${fmt(snap.host)} connect=${fmt(snap.connectCol)}`);
  }
}

async function runLocale(browser, lang) {
  const context = await browser.newContext({ locale: lang, viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  try {
    await context.route('**/*', route => {
      const url = route.request().url();
      return /^https?:/i.test(url) && !isLocal(url) ? route.abort() : route.continue();
    });
    const page = await context.newPage();
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await page.locator('[data-testid="app-ui-mode-pro"]').waitFor({ state: 'visible', timeout: 30000 });
    for (const mode of MODES) {
      await page.locator(`[data-testid="app-ui-mode-${mode}"]`).click();
      await page.locator('.connect-card input[name="code"]:visible').first().waitFor({ timeout: 30000 });
      await nextFrames(page);
      for (const [width, height] of SEEK) {
        await page.setViewportSize({ width, height });
        await nextFrames(page);
        await verify(page, lang, mode, width, height);
      }
    }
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
  console.log(`OK: ${LOCALES.length} locales x ${MODES.length} modes x ${SEEK.length} sizes`);
})().catch(error => {
  console.error(error && error.stack ? error.stack : error);
  process.exitCode = 1;
});
