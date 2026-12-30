'use strict';
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const APP_URL = process.env.APP_URL;
assert.ok(APP_URL, 'APP_URL is required');
const app = new URL(APP_URL);
assert.ok(app.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(app.hostname),
  `APP_URL must be loopback http://127.0.0.1 or http://localhost, got ${APP_URL}`);
const isLocal = url => { try { return ['127.0.0.1', 'localhost'].includes(new URL(url).hostname); } catch { return false; } };
const COLOR_SCHEMES = ['dark', 'light'], VIEWPORTS = [{ width: 780, height: 540 }, { width: 1440, height: 900 }];
const nextFrames = page => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
const normalizeColor = (page, selector, prop) => page.evaluate(([sel, p]) => {
  const el = document.querySelector(sel);
  if (!el) return null;
  const cs = getComputedStyle(el);
  const raw = p.startsWith('--') ? cs.getPropertyValue(p).trim() : cs[p];
  const probe = document.createElement('div');
  probe.style.backgroundColor = raw;
  document.body.appendChild(probe);
  const out = getComputedStyle(probe).backgroundColor;
  probe.remove();
  return { raw, rgb: out };
}, [selector, prop]);

async function openSettings(page) {
  const btn = page.locator('button.title-btn[title="설정"]');
  await btn.waitFor({ state: 'visible', timeout: 15000 });
  await btn.click();
  await page.locator('.settings').waitFor({ state: 'visible', timeout: 15000 });
  await page.locator('.settings').evaluate(el => Promise.all(el.getAnimations({ subtree: true }).filter(a => a.effect?.getComputedTiming().endTime < Infinity).map(a => a.finished.catch(() => {}))));
  await nextFrames(page);
}

async function closeSettings(page) {
  await page.locator('.settings-back').click();
  await page.locator('.settings').waitFor({ state: 'hidden', timeout: 15000 });
  await nextFrames(page);
}

async function pickDifferentChoice(page, choicesSelector, tag) {
  const group = page.locator(choicesSelector).first();
  await group.waitFor({ state: 'visible', timeout: 10000 });
  const target = group.locator('input:enabled:not(:checked) + span').first();
  assert.ok((await target.count()) >= 1, `${tag}: no different enabled option in ${choicesSelector}`);
  const info = await group.evaluate(el => {
    const inputs = Array.from(el.querySelectorAll('input'));
    const targetSpan = el.querySelector('input:enabled:not(:checked) + span');
    return { prevIdx: inputs.findIndex(i => i.checked), targetIdx: targetSpan ? inputs.indexOf(targetSpan.previousElementSibling) : -1 };
  });
  assert.ok(info.prevIdx >= 0, `${tag}: no previously selected option in ${choicesSelector}`);
  assert.ok(info.targetIdx >= 0 && info.targetIdx !== info.prevIdx, `${tag}: invalid target option in ${choicesSelector}: ${JSON.stringify(info)}`);
  const prevColor = await group.evaluate((el, idx) => {
    const input = Array.from(el.querySelectorAll('input'))[idx], span = input && input.nextElementSibling;
    return span ? { bg: getComputedStyle(span).backgroundColor, color: getComputedStyle(span).color } : null;
  }, info.prevIdx);
  assert.ok(prevColor, `${tag}: previous selection has no span in ${choicesSelector}`);
  await target.locator('..').click();
  await nextFrames(page);
  const state = await group.evaluate((el, args) => {
    const inputs = Array.from(el.querySelectorAll('input'));
    const styleOf = k => {
      const input = inputs[k], span = input && input.nextElementSibling;
      if (!span) return null;
      const cs = getComputedStyle(span);
      return { bg: cs.backgroundColor, color: cs.color };
    };
    return {
      checkedIdx: inputs.map((i, k) => (i.checked ? k : -1)).filter(k => k >= 0),
      clickedChecked: !!(inputs[args.targetIdx] && inputs[args.targetIdx].checked),
      clickedStyle: styleOf(args.targetIdx),
      prevStyle: styleOf(args.prevIdx)
    };
  }, { targetIdx: info.targetIdx, prevIdx: info.prevIdx });
  return { info, prevColor, state };
}

async function runScheme(browser, colorScheme) {
  const context = await browser.newContext({ locale: 'ko-KR', colorScheme, viewport: VIEWPORTS[0], serviceWorkers: 'block' });
  try {
    await context.route('**/*', route => { const url = route.request().url(); return /^https?:/i.test(url) && !isLocal(url) ? route.abort() : route.continue(); });
    await context.addInitScript(mode => localStorage.setItem('rete.theme', mode), colorScheme);
    const page = await context.newPage();
    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await page.locator('.rete-pro').waitFor();
    assert.equal(await page.locator('.rete-bottombar-settings, .rete-relay-strip button').count(), 0);
    assert.equal(await page.locator('button.title-btn[title="설정"]:visible').count(), 1);
    await page.locator('[data-testid="app-ui-mode-simple"]').click();
    const home = page.locator('.simple-home');
    await home.waitFor({ state: 'visible', timeout: 30000 });
    assert.equal(await page.locator('html').getAttribute('data-theme'), colorScheme);
    await page.locator('.home.rete-next').waitFor({ state: 'visible', timeout: 15000 });
    await nextFrames(page);

    for (const vp of VIEWPORTS) {
      await page.setViewportSize(vp);
      await nextFrames(page);
      const tag = `${colorScheme} ${vp.width}x${vp.height}`;
      const bg = await normalizeColor(page, '.simple-home', 'backgroundColor');
      const rh = await normalizeColor(page, '.home.rete-next', '--rh-bg');
      assert.ok(bg && rh && rh.rgb && rh.rgb !== 'rgba(0, 0, 0, 0)', `${tag}: missing --rh-bg on .home.rete-next (${JSON.stringify(rh)})`);
      assert.equal(bg.rgb, rh.rgb, `${tag}: .simple-home background ${bg.rgb} != --rh-bg ${rh.rgb}`);

      assert.equal(await page.locator('.rete-relay-strip button').count(), 0, `${tag}: expected 0 .rete-relay-strip buttons in Simple mode`);
      assert.equal(await page.locator('button.title-btn[title="설정"]:visible').count(), 1, `${tag}: expected a single visible button.title-btn[title="설정"]`);

      for (const choicesSelector of ['.simple-home .choices.modes', '.simple-home .choices.presets']) {
        const { info, prevColor, state } = await pickDifferentChoice(page, choicesSelector, tag);
        assert.ok(state.clickedChecked, `${tag}: clicked option not checked in ${choicesSelector}: ${JSON.stringify(state)}`);
        assert.deepEqual(state.checkedIdx, [info.targetIdx], `${tag}: checked option does not match clicked option in ${choicesSelector}: ${JSON.stringify({ info, state })}`);
        assert.ok(state.clickedStyle, `${tag}: clicked option span missing in ${choicesSelector}`);
        assert.equal(state.clickedStyle.bg, 'rgb(245, 200, 75)', `${tag}: clicked option span background not yellow in ${choicesSelector}: ${JSON.stringify(state.clickedStyle)}`);
        assert.equal(state.clickedStyle.color, 'rgb(26, 20, 5)', `${tag}: clicked option span color mismatch in ${choicesSelector}: ${JSON.stringify(state.clickedStyle)}`);
        assert.ok(state.prevStyle, `${tag}: previous option span missing in ${choicesSelector}`);
        assert.notEqual(state.prevStyle.bg, 'rgb(245, 200, 75)', `${tag}: previous option still yellow background in ${choicesSelector}: ${JSON.stringify({ prevColor, prevStyle: state.prevStyle })}`);
      }

      const before = await normalizeColor(page, '.simple-home', '--simple-blue');
      await openSettings(page);
      const layout = await page.evaluate(() => {
        const set = document.querySelector('.settings'), r = set.getBoundingClientRect(), cs = getComputedStyle(set);
        return { bg: cs.backgroundColor, rect: { x: r.x, y: r.y, w: r.width, h: r.height }, vw: innerWidth, vh: innerHeight };
      });
      assert.match(layout.bg, /^rgb\(/, `${tag}: .settings background not opaque: ${layout.bg}`);
      assert.ok(layout.rect.x >= -1 && layout.rect.y >= -1 && layout.rect.x + layout.rect.w <= layout.vw + 1 && layout.rect.y + layout.rect.h <= layout.vh + 1,
        `${tag}: .settings out of viewport: ${JSON.stringify(layout)}`);

      const opts = page.locator('.theme-option');
      assert.equal(await opts.count(), 3, `${tag}: expected 3 .theme-option elements`);
      const tops = await opts.evaluateAll(els => els.map(e => Math.round(e.getBoundingClientRect().top)));
      assert.ok(Math.max(...tops) - Math.min(...tops) <= 2, `${tag}: theme-options not on one row: ${tops}`);

      for (const sel of [
        '.theme-option.active',
        '.settings-page:has(.theme-picker) .segmented button[aria-checked=true]',
        '.appearance-palette button[aria-pressed=true]'
      ]) {
        const deadline = Date.now() + 3000;
        let lastStyles = null;
        for (;;) {
          lastStyles = await page.evaluate(s => Array.from(document.querySelectorAll(s)).map(el => {
            const cs = getComputedStyle(el);
            return { bg: cs.backgroundColor, color: cs.color };
          }), sel);
          if (lastStyles.length > 0 && lastStyles.every(st => st.bg === 'rgb(245, 200, 75)' && st.color === 'rgb(26, 20, 5)')) break;
          if (Date.now() >= deadline) {
            assert.fail(`${tag}: ${sel} not yellow text within 3s: ${JSON.stringify(lastStyles)}`);
          }
          await page.waitForTimeout(50);
        }
      }
      assert.equal(await page.locator('.appearance-palette button').count(), 6, `${tag}: expected 6 .appearance-palette button swatches`);
      assert.equal(await page.locator('[data-testid="tailscale-accounts"]').count(), 0, `${tag}: unexpected tailscale-accounts on web`);

      const scrolled = await page.evaluate(() => {
        const body = document.querySelector('.settings-body');
        if (!body) return null;
        const cs = getComputedStyle(body);
        if (cs.overflowY === 'visible') return { overflow: cs.overflowY, scrollHeight: body.scrollHeight, clientHeight: body.clientHeight };
        body.scrollTop = body.scrollHeight;
        return { overflow: cs.overflowY, scrollHeight: body.scrollHeight, clientHeight: body.clientHeight, scrollTop: body.scrollTop };
      });
      assert.ok(scrolled && (scrolled.scrollHeight <= scrolled.clientHeight
        || scrolled.scrollTop + scrolled.clientHeight >= scrolled.scrollHeight - 2),
        `${tag}: .settings-body cannot scroll to bottom: ${JSON.stringify(scrolled)}`);

      if (vp === VIEWPORTS[0]) {
        const picker = page.locator('.rete-appearance-picker select').first();
        await picker.waitFor({ state: 'visible', timeout: 5000 });
        await picker.selectOption('violet');
        await page.locator('[data-testid="appearance-apply"]').click();
        await closeSettings(page);
        await nextFrames(page);
        const violet = await normalizeColor(page, '.simple-home', '--simple-blue');
        assert.ok(before && before.raw, `${tag}: missing --simple-blue before apply: ${JSON.stringify(before)}`);
        assert.ok(violet && violet.raw && violet.raw !== (before && before.raw), `${tag}: --simple-blue did not change after apply: ${JSON.stringify({ before, violet })}`);
        assert.equal(violet.rgb, 'rgb(109, 40, 217)', `${tag}: --simple-blue violet rgb mismatch: ${JSON.stringify(violet)}`);

        await openSettings(page);
        await page.locator('.rete-appearance-picker select').first().selectOption('ocean');
        const cancel = page.locator('[data-testid="appearance-cancel"]').first();
        if (await cancel.count()) await cancel.click();
        else await page.locator('.settings button').filter({ hasText: /취소|cancel/i }).first().click();
        await nextFrames(page);
        await closeSettings(page);
        await nextFrames(page);
        const persisted = await normalizeColor(page, '.simple-home', '--simple-blue');
        assert.equal(persisted.raw, violet.raw, `${tag}: --simple-blue reverted after cancel: ${persisted.raw} != ${violet.raw}`);

        await openSettings(page);
        const val = await page.locator('.rete-appearance-picker select').first().inputValue();
        assert.equal(val, 'violet', `${tag}: picker did not persist violet: ${val}`);
        await closeSettings(page);
      } else {
        await closeSettings(page);
      }
    }
  } finally {
    await context.close();
  }
}

(async () => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    for (const scheme of COLOR_SCHEMES) await runScheme(browser, scheme);
  } finally {
    await browser.close();
  }
  console.log(`OK: ${COLOR_SCHEMES.length} color schemes x ${VIEWPORTS.length} viewports theme checks`);
})().catch(error => {
  console.error(error && error.stack ? error.stack : error);
  process.exitCode = 1;
});
