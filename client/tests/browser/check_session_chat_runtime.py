"""Build and exercise the opt-in chat entry with synthetic peers and in-memory assets."""

import asyncio
import json
from pathlib import Path

from check_session_chat import CLIENT, ORIGIN, open_fixture

HTML = """<!doctype html><html lang="en"><meta charset="utf-8">
<link rel="icon" href="data:,"><main id="root"></main>
<script type="module" src="/fixture.js"></script>"""

BUNDLE = r"""
import assert from 'node:assert/strict';
import react from '@vitejs/plugin-react';
import { build } from 'vite';

const enabled = process.argv[1] === '1';
const { output } = await build({
  configFile: false, envDir: false, envFile: false, publicDir: false, logLevel: 'silent',
  define: {
    'import.meta.env.VITE_RETE_SESSION_CHAT': JSON.stringify(enabled ? '1' : '0'),
    'import.meta.env.VITE_RETE_LOCAL_SNIPPETS': '"0"',
  },
  plugins: [react()],
  build: {
    write: false, target: 'es2023', cssCodeSplit: true, modulePreload: false,
    rolldownOptions: {
      input: 'tests/browser/session-chat-runtime.js',
      output: { entryFileNames: 'fixture.js' },
    },
  },
});
const chunks = output.filter(item => item.type === 'chunk');
const implementation = [
  '/src/modules/entries/session-chat.tsx',
  '/src/components/SessionChat.tsx',
  '/src/lib/session-chat-runtime.ts',
  '/src/lib/session-chat.ts',
  '/src/lib/session-chat-history.ts',
];
for (const path of implementation) {
  const matches = chunks.filter(chunk => Object.keys(chunk.modules).some(id => id.endsWith(path)));
  assert.equal(matches.length > 0, enabled, path);
  assert.ok(matches.every(chunk => !chunk.isEntry), path + ' reached the initial chunk');
}
const entryChunk = chunks.find(chunk => chunk.isEntry);
assert.ok(entryChunk);
const lazyChunk = chunks.find(chunk => chunk.isDynamicEntry &&
  chunk.facadeModuleId?.endsWith(implementation[0]));
assert.equal(Boolean(lazyChunk), enabled);
if (lazyChunk) {
  assert.ok(entryChunk.dynamicImports.includes(lazyChunk.fileName));
}
const stylesheets = output.filter(item => item.type === 'asset' && item.fileName.endsWith('.css'));
assert.equal(stylesheets.some(item => String(item.source).includes('.session-chat__history')), enabled);
if (!enabled) {
  assert.equal(chunks.length, 1);
  assert.equal(stylesheets.length, 0);
}
process.stdout.write(JSON.stringify(Object.fromEntries(output.map(item =>
  ['/' + item.fileName, item.type === 'chunk' ? item.code : String(item.source)]))));
"""


async def bundle(enabled):
    process = await asyncio.create_subprocess_exec(
        "node", "--input-type=module", "--eval", BUNDLE, "1" if enabled else "0",
        cwd=CLIENT, stdout=asyncio.subprocess.PIPE,
    )
    try:
        stdout, _ = await asyncio.wait_for(process.communicate(), 30)
    finally:
        if process.returncode is None:
            process.kill()
            await process.wait()
    if process.returncode:
        raise RuntimeError("Chat profile bundle failed")
    content_types = {".js": "text/javascript", ".css": "text/css"}
    return {ORIGIN + "/": (HTML, "text/html")} | {
        ORIGIN + name: (body, content_types[Path(name).suffix])
        for name, body in json.loads(stdout).items()
    }


async def exercise(context, assets, enabled, expect):
    page, check_activity = await open_fixture(context, assets)
    await page.wait_for_function("window.sessionChatRuntimeFixture !== undefined")
    actual = await page.evaluate("window.sessionChatRuntimeFixture.enabled")
    if actual is not enabled:
        raise RuntimeError("Unexpected chat fixture build state")
    panels = page.locator(".session-chat")
    await expect(panels).to_have_count(2 if enabled else 0)
    if enabled:
        await exercise_peers(page, panels, expect)
    if await page.evaluate("[localStorage.length, sessionStorage.length]") != [0, 0]:
        raise RuntimeError("Unexpected chat browser storage")
    await check_activity()


async def exercise_peers(page, panels, expect):
    host = page.locator("#host")
    controller = page.locator("#controller")
    fixture = "window.sessionChatRuntimeFixture"
    for side, condition in [
        ("Host", "enabled"),
        ("Controller", "organizationAllows"),
        ("Host", "remoteSupportsChat"),
        ("Controller", "localSupportsChat"),
    ]:
        for sender, recipient, message in [
            (host, controller, "Synthetic host message"),
            (controller, host, "Synthetic controller message"),
        ]:
            await sender.locator("textarea").fill(message)
            await sender.locator('button[type="submit"]').click()
            await expect(recipient.get_by_text(message, exact=True)).to_be_visible()
            await sender.locator("textarea").fill("Discard this draft")
        await page.evaluate(f"{fixture}.saveEvents()")
        await page.evaluate(f"{fixture}.set{side}Access({{{condition}: false}})")
        await expect(panels).to_have_count(0)
        await page.evaluate(f"{fixture}.set{side}Access({{}})")
        await expect(panels).to_have_count(2)
        await page.evaluate(f"{fixture}.replayEvents()")
        for peer in [host, controller]:
            await expect(peer.locator("textarea")).to_have_value("")
            await expect(peer.locator('button[type="submit"]')).to_be_disabled()
            await expect(peer.get_by_role("log").locator("li")).to_have_count(0)
    for peer in [host, controller]:
        await peer.locator("textarea").fill("Draft before immediate restore")
    await page.evaluate(f"""() => {{
        const fixture = {fixture};
        fixture.saveEvents();
        fixture.setHostAccess({{tier: "other"}});
        fixture.setHostAccess({{}});
        fixture.replayEvents();
    }}""")
    for peer in [host, controller]:
        await expect(peer.locator("textarea")).to_have_value("")
        await expect(peer.get_by_role("log").locator("li")).to_have_count(0)
    await page.evaluate(f"{fixture}.close()")
    await expect(panels).to_have_count(0)


async def run():
    from playwright.async_api import async_playwright, expect

    builds = [(enabled, await bundle(enabled)) for enabled in [False, True]]
    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch(channel="chrome", args=[
            "--disable-background-networking", "--no-proxy-server",
            "--host-resolver-rules=MAP * ~NOTFOUND",
        ])
        try:
            for enabled, assets in builds:
                context = await browser.new_context(service_workers="block")
                try:
                    context.set_default_timeout(5000)
                    await exercise(context, assets, enabled, expect)
                finally:
                    await context.close()
        finally:
            await browser.close()


if __name__ == "__main__":
    asyncio.run(run())
