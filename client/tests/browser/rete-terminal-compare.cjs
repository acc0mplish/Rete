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
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rete-compare-'));
    const entry = path.join(client, 'src/main.tsx');
    const vite = await import('vite');
    await vite.build({
      root: client, logLevel: 'error',
      plugins: [{name: 'rete-terminal-compare', enforce: 'pre', transform(code, id) { if (path.resolve(id) === entry) return code + '\n' + harness; }}],
      build: {outDir, emptyOutDir: true}
    });
    browser = await playwright.chromium.launch({channel: 'chrome'});
    const page = await browser.newPage({viewport: {width: 1280, height: 900}});
    page.setDefaultTimeout(6000); page.on('pageerror', e => console.error('pageerror:', e.message));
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
    await page.waitForFunction(() => { const r = window.__records; return r && r.current.term && r.other.term && document.querySelector('.xterm-helper-textarea'); });
    const select = page.getByTestId('terminal-compare-select'), output = page.getByTestId('terminal-compare-output');
    const sids = await page.evaluate(() => ({current: window.__records.current.sid, other: window.__records.other.sid}));
    const pickOther = () => page.evaluate(() => {
      const el = document.querySelector('[data-testid="terminal-compare-select"]');
      if (!el) return null;
      const opts = [...el.options].filter(o => o.value !== '');
      return opts.length ? opts[0].value : null;
    });
    const openPreview = async () => {
      await select.waitFor({state: 'visible'});
      const value = await pickOther();
      assert.ok(value !== null, 'an option for the other terminal exists');
      if (await select.inputValue() === value) {
        const blank = await select.evaluate(el => [...el.options].find(o => o.value === '')?.value);
        if (blank !== undefined) await select.selectOption(blank);
      }
      await select.selectOption(value);
      await output.waitFor({state: 'visible'});
    };
    const CUR = 'CURMARK77', TOKEN = 'OTHEROUT88', PAYLOAD = TOKEN + ' <img src=x onerror=window.__compareXss=1>';
    await page.evaluate(([key, data]) => window.__emit(key, data), ['current', CUR]);
    await page.waitForFunction(m => String(window.currentOutput || '').includes(m), CUR);
    await openPreview();
    await page.evaluate(([key, data]) => window.__emit(key, data), ['other', PAYLOAD]);
    await page.waitForFunction(t => { const el = document.querySelector('[data-testid="terminal-compare-output"]'); return !!el && String(el.value ?? el.textContent).includes(t); }, TOKEN);
    const shown = await output.evaluate(el => String(el.value ?? el.textContent));
    assert.ok(shown.includes(TOKEN), 'other output appears in preview');
    assert.ok(shown.includes('<img') && shown.includes('onerror=window.__compareXss=1>'), 'output rendered as literal text');
    assert.equal(await output.locator('img').count(), 0, 'preview does not parse markup');
    assert.equal(await page.evaluate(() => window.__compareXss), undefined, 'preview does not execute markup');
    const leak = await page.evaluate(([cur, tok]) => {
      const out = String(window.currentOutput || '');
      const cmds = window.__commands.filter(c => c.sid === window.__records.current.sid);
      return {located: out.includes(cur) ? 1 : 0, shown: out.includes(tok), dispatched: cmds.some(c => JSON.stringify(c).includes(tok))};
    }, [CUR, TOKEN]);
    assert.ok(leak.located > 0, 'current terminal is rendered');
    assert.equal(leak.shown, false, 'other output is not written to the current terminal');
    assert.equal(leak.dispatched, false, 'other output is not sent through the current transport');
    const beforePaste = await page.evaluate(() => window.__commands.length), PASTE = 'PASTE_CUR_99';
    await page.evaluate(t => window.__records.current.session.paste(t), PASTE);
    await page.waitForFunction(([b, t]) => window.__commands.slice(b).filter(c => c.cmd === 'terminalInput').map(c => String(c.data || '')).join('').includes(t), [beforePaste, PASTE]);
    const pasted = await page.evaluate(b => {
      const inputs = window.__commands.slice(b).filter(c => c.cmd === 'terminalInput');
      return {sids: [...new Set(inputs.map(c => c.sid))], allCurrent: inputs.every(c => c.sid === window.__records.current.sid), other: inputs.some(c => c.sid === window.__records.other.sid)};
    }, beforePaste);
    assert.deepEqual(pasted.sids, [sids.current], 'paste reaches only active sid');
    assert.ok(pasted.allCurrent && !pasted.other, 'paste never reaches the other sid');
    await page.getByTestId('terminal-compare-close').click();
    await output.waitFor({state: 'hidden'});
    const alive = await page.evaluate(() => {
      const r = window.__records;
      return {both: !!(r.current.session && r.other.session && r.current.term && r.other.term), closeCmds: window.__commands.filter(c => /close|disconnect|delete/i.test(String(c.cmd))).length};
    });
    assert.ok(alive.both, 'both sessions remain after closing preview');
    assert.equal(alive.closeCmds, 0, 'closing preview does not close either session');
    assert.ok(await pickOther() !== null, 'other terminal still available after closing preview');
    await openPreview();
    await page.evaluate(() => window.__records.other.session.setTabHidden(true));
    await output.waitFor({state: 'hidden'});
    console.log('PASS terminal compare preview');
  } finally {
    if (browser) await browser.close();
    if (outDir) fs.rmSync(outDir, {recursive: true, force: true});
  }
})().catch(e => { console.error(e); process.exitCode = 1; });
