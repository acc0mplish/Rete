"""Build and inspect both App profiles, then exercise synthetic chat in Chrome."""
import asyncio
import base64
import json
import os
from mimetypes import guess_type
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

CLIENT, ORIGIN = Path(__file__).resolve().parents[2], "https://chat-host.invalid"
CSP = ("default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
       "frame-src 'self'; img-src 'self' data:; font-src 'self'; form-action 'none'; base-uri 'none'")
HTML = """<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/fixture.css">
<style>#root.fixture-broker {{ overflow: auto; }}
iframe {{ display: block; width: 320px; height: 560px; border: 0; }}</style></head>
<body data-role="{role}"><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>"""
BUNDLE = r"""
import assert from 'node:assert/strict';
import { build } from 'vite';
const { output } = await build({
  envDir: false, envFile: false, publicDir: false, logLevel: 'warn', cacheDir: process.argv[2],
  define: { 'import.meta.env.VITE_RETE_SESSION_CHAT': JSON.stringify(process.argv[1]) },
  plugins: [{
    name: 'chat-fixture-native-backend', enforce: 'pre',
    resolveId(id) { if (id === './backend/tauri') return '\0fixture-native-backend'; },
    load(id) {
      if (id === '\0fixture-native-backend') return `
        const listen = () => () => {};
        export const tauriBackend = () => ({
          kind: 'desktop', frame: null, loadDevices: async () => [], loadWallpaper: async () => 'smoke',
          appInfo: async () => ({ lang: document.documentElement.lang, server: 'synthetic' }),
          serverStatus: async () => ({ state: 'connecting' }),
          onServerStatus: listen, onHostOnline: listen, onLangChanged: listen, onWindowFullscreenExit: listen,
          watchDevices: listen,
        });
      `;
    },
  }],
  build: {
    write: false, modulePreload: false, cssCodeSplit: false,
    rolldownOptions: { input: 'tests/browser/chat-host.js',
      output: { entryFileNames: 'fixture.js', assetFileNames: 'fixture[extname]' } },
  },
});
const chunks = output.filter(item => item.type === 'chunk');
const byName = new Map(chunks.map(chunk => [chunk.fileName, chunk]));
const initial = new Set([byName.get('fixture.js')]);
for (const chunk of initial) {
  for (const dependency of chunk.imports) if (byName.has(dependency)) initial.add(byName.get(dependency));
}
const includes = (chunk, path) => chunk.moduleIds.some(id => id.split('?')[0].endsWith('/src/' + path));
assert.ok([...initial].some(chunk => includes(chunk, 'App.tsx')));
const enabled = process.argv[1] === '1';
for (const path of [
  'components/SessionChatHost.tsx', 'components/SessionChat.tsx', 'modules/entries/session-chat.tsx',
  'lib/session-chat-surface.ts', 'lib/session-chat-runtime.ts', 'lib/session-chat.ts',
  'lib/session-chat-history.ts', 'lib/session-chat-port.ts', 'lib/session-chat-policy.ts', 'lib/session-chat-channel.ts',
]) {
  assert.equal(chunks.some(chunk => includes(chunk, path)), enabled, path);
  assert.ok(![...initial].some(chunk => includes(chunk, path)), path + ' is eager');
}
for (const marker of ['.session-chat-host', '.session-chat__history']) {
  assert.equal(output.some(item => item.type === 'asset' && item.fileName.endsWith('.css') &&
    String(item.source).includes(marker)), enabled, marker);
}
assert.equal(chunks.some(chunk => chunk.code.includes('Chat is unavailable.')), enabled);
process.stdout.write(JSON.stringify(Object.fromEntries(output.map(item => [
  '/' + item.fileName, Buffer.from(item.type === 'chunk' ? item.code : item.source).toString('base64'),
]))));
"""

async def bundle(enabled, directory, env):
    process = await asyncio.create_subprocess_exec(
        "node", "--input-type=module", "--eval", BUNDLE, str(int(enabled)), directory,
        cwd=CLIENT, env=env, stdout=asyncio.subprocess.PIPE,
    )
    try:
        stdout, _ = await asyncio.wait_for(process.communicate(), 60)
    finally:
        if process.returncode is None:
            process.kill()
            await process.wait()
    assert process.returncode == 0 and stdout, "App chat fixture build failed"
    return {path: base64.b64decode(body) for path, body in json.loads(stdout).items()}

async def check_chat(page):
    frames = [page.frame_locator(f'iframe[title="{role}"]') for role in ("host", "controller")]
    slots = host, controller = [frame.locator(".app .session-chat-host") for frame in frames]
    async def send(sender, receiver, message):
        await sender.locator("textarea").fill(message)
        await sender.locator('button[type="submit"]').click()
        await expect(receiver.get_by_role("log").get_by_text(message, exact=True)).to_be_visible()
    def click(label):
        return page.get_by_role("button", name=label, exact=True).click()
    async def check_empty():
        for slot in slots:
            await expect(slot.locator("textarea")).to_have_value("")
            await expect(slot.get_by_role("log").locator("li")).to_have_count(0)
    for frame in frames:
        await expect(frame.locator("#root[data-ready=true] .app > main.main")).to_be_visible()
    await click("Connect")
    for slot in slots:
        await expect(slot).to_have_count(0)
    await click("Approve")
    for frame, slot, lang in zip(frames, slots, ("en", "ko")):
        await expect(slot).to_have_attribute("lang", lang)
        assert await frame.locator("html").evaluate("(html) => innerWidth === 320 && html.scrollWidth === 320")
    await send(host, controller, "Synthetic host question")
    await send(controller, host, "\ud569\uc131 \ub2f5\uc7a5")
    for slot in slots:
        await slot.locator("textarea").fill("Old identity draft")
    await click("Replace identity")
    await check_empty()
    await send(controller, host, "Replacement reply")
    for slot in slots:
        await slot.locator("textarea").fill("Revoked draft")
    await click("Revoke")
    for slot, message in zip(slots, ("Chat is unavailable.", "\ucc44\ud305\uc744 \uc0ac\uc6a9\ud560 \uc218 \uc5c6\uc2b5\ub2c8\ub2e4.")):
        await expect(slot.get_by_role("status")).to_have_text(message)
        await expect(slot.locator("textarea, [role=log]")).to_have_count(0)
        assert not await slot.evaluate("() => localStorage.length + sessionStorage.length")
    await click("Reconnect")
    await check_empty()
    await click("Close host")
    await expect(controller.get_by_role("status")).to_be_visible()
    await click("Reload host")
    await expect(frames[0].locator("#root[data-ready=true] .app > main.main")).to_be_visible()
    await click("Reconnect")
    await check_empty()
    await click("Navigate host")
    await expect(controller.get_by_role("status")).to_be_visible()

async def exercise(browser, assets, enabled):
    context = await browser.new_context(service_workers="block", offline=True, viewport={"width": 320, "height": 720})
    context.set_default_timeout(5000)
    unexpected_requests = []
    async def serve(route):
        if route.request.url.startswith(ORIGIN + "/") and route.request.method == "GET":
            path = route.request.url[len(ORIGIN):]
            if path in ("/", "/host", "/controller", "/closed"):
                body = "<!doctype html><title>Closed</title>" if path == "/closed" else HTML.format(role=path[1:])
                return await route.fulfill(body=body, content_type="text/html", headers={"Content-Security-Policy": CSP})
            if path == "/favicon.ico":
                return await route.fulfill(status=204)
            if path == "/icon.svg":
                return await route.fulfill(body=(CLIENT / "public/icon.svg").read_bytes(), content_type="image/svg+xml")
            if path in assets:
                mime = "text/javascript" if path.endswith(".js") else guess_type(path)[0]
                return await route.fulfill(body=assets[path], content_type=mime)
        unexpected_requests.append(route.request.url)
        await route.abort()
    try:
        await context.route("**/*", serve)
        await context.route_web_socket("**/*", lambda socket: socket.close())
        page = await context.new_page()
        first_error = asyncio.get_running_loop().create_future()
        page.on("pageerror", lambda error: not first_error.done() and first_error.set_result(error))
        async def check():
            await page.goto(ORIGIN)
            if enabled:
                await check_chat(page)
            else:
                await expect(page.locator('.pill-btn.server[aria-label$=" · synthetic"]')).to_be_visible()
                await expect(page.locator("#root > .app > main.main > .home")).to_be_visible()
                await expect(page.locator(".session-chat-host")).to_have_count(0)
            assert not unexpected_requests, f"Unexpected fixture requests: {unexpected_requests}"
        checks = asyncio.create_task(check())
        try:
            await asyncio.wait((checks, first_error), return_when=asyncio.FIRST_COMPLETED)
            if first_error.done():
                raise AssertionError(f"First pageerror (chat enabled={enabled}): {first_error.result()}")
            await checks
        finally:
            first_error.cancel()
            checks.cancel()
            await asyncio.gather(checks, return_exceptions=True)
    finally:
        await context.close()

async def run():
    with TemporaryDirectory(prefix="rete-chat-host-") as directory:
        env = {"HOME": directory, "USERPROFILE": directory, "TMPDIR": directory,
               "PATH": os.environ.get("PATH", os.defpath), "TAURI_ENV_PLATFORM": "macos"}
        variants = [(enabled, await bundle(enabled, directory, env)) for enabled in (False, True)]
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(channel="chrome", env=env, args=[
                "--disable-background-networking", "--disable-component-update", "--disable-sync",
                "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND",
            ])
            try:
                for enabled, assets in variants:
                    await asyncio.wait_for(exercise(browser, assets, enabled), 60)
            finally:
                await browser.close()

if __name__ == "__main__":
    asyncio.run(run())
