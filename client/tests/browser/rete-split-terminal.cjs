'use strict';
process.env.VITE_RETE_REDESIGN = '1';
const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os');
const path = require('node:path');
const client = path.resolve(__dirname, '../..');
const playwright = require('playwright');
const harness = `
import {store as __store} from './lib/store';
import {loadModuleEntry as __load} from './modules/runtime';
window.__commands = [];
window.__view = () => __store.get().view;
window.__start = async () => {
  const {Session} = await __load('terminal');
  const spec = {other: {code: '345621', sid: 551, number: 1}, current: {code: '345622', sid: 552, number: 2}};
  const records = {};
  const make = key => {
    const r = {key, ...spec[key], term: null, deliver: null, commands: []};
    const link = {
      async connect(code, opts, v, event) {
        r.deliver = event;
        event({type: 'terminalAvailable', terminals: []});
        return {sid: r.sid, hostName: 'Fixture-' + key, hostOs: 'Linux', resume: [r.number], hostKey: 'fixture-' + key, safety: ''};
      },
      async command(c) {
        const entry = {sid: r.sid, ...c};
        window.__commands.push(entry);
        r.commands.push(entry);
        if (c.cmd === 'terminalOpen') {
          r.term = c.term;
          queueMicrotask(() => r.deliver({type: 'terminalOpened', term: c.term, token: 'fixture-' + key, number: r.number, offset: 0, replay: 0, resumed: false}));
        }
      }
    };
    r.session = new Session({server: 'test.invalid', link}, r.code);
    records[key] = r;
    return r;
  };
  const other = make('other'), current = make('current');
  await other.session.open(); __store.add(other.session);
  await current.session.open(); __store.add(current.session);
  window.__records = records;
  window.currentOutput = '';
  records.current.session.observeOutputPreview(lines => { window.currentOutput = lines.join(' '); });
  window.__emit = (key, data) => { const r = records[key]; r.deliver({type: 'terminalOutput', term: r.term, number: r.number, sid: r.sid, token: 'fixture-' + key, bytes: new TextEncoder().encode(data).length, data}); };
};
`;
(async () => {
  let outDir, browser;
  try {
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rete-split-terminal-'));
    const entry = path.join(client, 'src/main.tsx');
    const vite = await import('vite');
    await vite.build({
      root: client, logLevel: 'error',
      plugins: [{name: 'rete-split-terminal', enforce: 'pre', transform(code, id) { if (path.resolve(id) === entry) return code + '\n' + harness; }}],
      build: {outDir, emptyOutDir: true}
    });
    browser = await playwright.chromium.launch({channel: 'chrome'});
    const page = await browser.newPage({viewport: {width: 1280, height: 900}});
    page.setDefaultTimeout(6000);
    page.on('pageerror', e => console.error('pageerror:', e.message));
    await page.routeWebSocket('**/*', () => {});
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.hostname !== '127.0.0.1') return route.abort();
      let rel = decodeURIComponent(url.pathname);
      if (rel.endsWith('/')) rel += 'index.html';
      const file = path.resolve(outDir, '.' + rel);
      if (!file.startsWith(outDir + path.sep) || !fs.existsSync(file)) return route.abort();
      return route.fulfill({path: file});
    });
    await page.goto('http://127.0.0.1:18523/');
    await page.getByTestId('pro-navigation').waitFor();
    await page.evaluate(() => window.__start());
    await page.waitForFunction(() => {
      const r = window.__records;
      return r && r.current.term && r.other.term && r.current.session && r.other.session;
    });
    const sids = await page.evaluate(() => ({current: window.__records.current.sid, other: window.__records.other.sid}));
    assert.notEqual(sids.current, sids.other, 'fixture sessions have distinct sids');

    const homeTab = page.locator('.home-tab, [data-testid="home-tab"]').first();
    const navTerminal = page.locator('.client-nav-terminal, [data-testid="client-nav-terminal"]').first();
    const workspace = page.locator('[data-testid="quad-terminal-workspace"]');
    const live = workspace.locator('[data-testid="split-live-terminal"]');
    const openButtons = workspace.locator('.split-open-interactive');

    await homeTab.waitFor({state: 'visible'});
    await homeTab.click();
    await navTerminal.waitFor({state: 'visible'});
    await navTerminal.click();
    await workspace.waitFor({state: 'visible'});
    await page.waitForFunction(() => document.querySelectorAll('.split-open-interactive').length === 2);
    assert.equal(await openButtons.count(), 2, 'two terminal panes offer interactive open');

    const readPanes = () => page.evaluate(() => {
      const r = window.__records;
      const byId = {};
      for (const k of Object.keys(r)) byId[r[k].session.id] = {key: k, sid: r[k].sid};
      return [...document.querySelectorAll('.split-pane')].map((pane, index) => {
        const sel = pane.querySelector('select');
        const id = sel ? sel.value : '';
        const known = id && byId[id] ? byId[id] : null;
        return {
          index, id,
          key: known ? known.key : null,
          sid: known ? known.sid : null,
          open: !!pane.querySelector('.split-open-interactive'),
        };
      });
    });

    const initialPanes = (await readPanes()).filter(p => p.open);
    assert.equal(initialPanes.length, 2, 'two panes are populated with sessions');
    assert.deepEqual(initialPanes.map(p => p.sid).sort((a, b) => a - b), [sids.other, sids.current].sort((a, b) => a - b), 'both fixture sessions occupy the panes');
    assert.notEqual(initialPanes[0].sid, initialPanes[1].sid, 'the two panes use different sids');

    await page.getByTestId('terminal-layout-1').click();
    await page.waitForFunction(() => document.querySelectorAll('.split-pane').length === 1);
    assert.equal(await workspace.locator('.split-pane').count(), 1, 'layout 1 renders one split pane');
    await page.getByTestId('terminal-layout-2').click();
    await page.waitForFunction(() => document.querySelectorAll('.split-pane').length === 2);
    assert.equal(await workspace.locator('.split-pane').count(), 2, 'layout 2 renders two split panes');
    await page.getByTestId('terminal-layout-4').click();
    await page.waitForFunction(() => document.querySelectorAll('.split-pane').length === 4);
    assert.equal(await workspace.locator('.split-pane').count(), 4, 'layout 4 renders four split panes');
    assert.deepEqual((await readPanes()).filter(p => p.open).map(p => p.id), initialPanes.map(p => p.id), 'expanding to layout 4 preserves the initial pane order');

    const typeAndAssert = async (text, expectedSid, otherSid) => {
      const before = await page.evaluate(() => window.__commands.length);
      await page.keyboard.type(text, {delay: 20});
      await page.waitForFunction(
        ([b, t]) => window.__commands.slice(b).filter(c => c.cmd === 'terminalInput').map(c => String(c.data || '')).join('') === t,
        [before, text]
      );
      const sent = await page.evaluate(b => window.__commands.slice(b)
        .filter(c => c.cmd === 'terminalInput')
        .map(c => ({sid: c.sid, data: String(c.data || '')})), before);
      const sentSids = [...new Set(sent.map(c => c.sid))];
      assert.deepEqual(sentSids, [expectedSid], 'terminalInput reaches only the focused pane target sid');
      assert.ok(sent.every(c => c.sid === expectedSid), 'no terminalInput for any other sid');
      assert.ok(!sent.some(c => c.sid === otherSid), 'the other pane sid receives no terminalInput');
      assert.equal(sent.map(c => c.data).join(''), text, 'typed synthetic text was delivered');
      return sent;
    };

    const openPaneAndFocus = async pane => {
      await live.waitFor({state: 'visible'});
      const focusBtn = live.locator('.split-live-focus');
      await focusBtn.waitFor({state: 'visible'});
      await page.waitForFunction(id => window.__view() === id, pane.id);
      await live.locator('.xterm-helper-textarea').first().waitFor({state: 'attached'});
      await focusBtn.click();
      await page.waitForFunction(() => !!document.activeElement && document.activeElement.classList.contains('xterm-helper-textarea'));
    };

    const assertRestored = async () => {
      await page.waitForFunction(() => document.querySelectorAll('.split-open-interactive').length === 2 && !document.querySelector('.split-live-terminal'));
      assert.equal(await openButtons.count(), 2, 'both panes offer interactive open again');
      assert.equal(await workspace.locator('.split-live-focus').count(), 0, 'interactive focus control is gone after return');
      assert.equal(await page.getByTestId('split-return').count(), 0, 'split-return is hidden after return');
      const panes = (await readPanes()).filter(p => p.open);
      assert.deepEqual(panes.map(p => p.id), initialPanes.map(p => p.id), 'panes restored in their original slots');
      const alive = await page.evaluate(() => {
        const r = window.__records;
        return {both: !!(r.current.session && r.other.session && r.current.term && r.other.term), closeCmds: window.__commands.filter(c => /close|disconnect|delete/i.test(String(c.cmd))).length};
      });
      assert.ok(alive.both, 'both sessions remain alive after returning to split');
      assert.equal(alive.closeCmds, 0, 'returning to split does not close either session');
    };

    // First pane: open interactive, focus, type, then return via the split header button.
    const firstTarget = initialPanes[0];
    await openButtons.first().click();
    await openPaneAndFocus(firstTarget);
    await typeAndAssert('ab', firstTarget.sid, initialPanes[1].sid);
    await page.getByTestId('split-return').click();
    await assertRestored();

    // Second pane: different sid, focus, type, then explicit return via the live pane button.
    const restored = (await readPanes()).filter(p => p.open);
    const secondTarget = restored[1];
    assert.equal(secondTarget.sid, initialPanes[1].sid, 'second pane keeps its own session');
    assert.notEqual(secondTarget.sid, firstTarget.sid, 'second pane targets a different sid');
    await openButtons.nth(1).click();
    await openPaneAndFocus(secondTarget);
    await typeAndAssert('cd', secondTarget.sid, firstTarget.sid);
    await live.locator('.split-live-return').click();
    await assertRestored();

    // Header Home navigation exits the split terminal workspace without closing sessions.
    await homeTab.click();
    await workspace.waitFor({state: 'hidden'});
    assert.equal(await page.locator('.split-pane:visible').count(), 0, 'split panes are gone after leaving via Home');
    assert.equal(await page.locator('[data-testid="split-live-terminal"]:visible').count(), 0, 'no live split terminal remains');
    const ended = await page.evaluate(() => {
      const r = window.__records;
      return {both: !!(r.current.session && r.other.session && r.current.term && r.other.term), closeCmds: window.__commands.filter(c => /close|disconnect|delete/i.test(String(c.cmd))).length};
    });
    assert.ok(ended.both, 'both sessions remain alive after Home navigation');
    assert.equal(ended.closeCmds, 0, 'Home navigation does not close either session');
    console.log('PASS split terminal interactive input');
  } finally {
    if (browser) await browser.close();
    if (outDir) fs.rmSync(outDir, {recursive: true, force: true});
  }
})().catch(e => { console.error(e); process.exitCode = 1; });
