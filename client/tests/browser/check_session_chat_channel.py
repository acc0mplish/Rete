"""Build and exercise the dedicated chat port with isolated synthetic browser frames."""

import asyncio
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

CLIENT = Path(__file__).resolve().parents[2]
ORIGIN = "http://session-chat-channel.invalid"
CSP = ("default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
       "frame-src 'self'; img-src 'self'; form-action 'none'; base-uri 'none'")
HTML = """<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" href="/favicon.ico"><link rel="stylesheet" href="/fixture.css">
<style>
body { margin: 0; }
iframe { display: block; width: 100%; height: 320px; border: 0; }
main { --well: var(--klic-component-block-color-surface); --text: var(--klic-component-block-color-text); }
.session-chat button {
  min-block-size: var(--klic-component-button-size-sm-height);
  padding-inline: var(--klic-component-field-spacing-internal);
  border: 1px solid var(--klic-component-block-color-control-border);
  border-radius: var(--klic-component-card-radius-default);
}
</style>
<main id="root" class="rete-ms"></main><script type="module" src="/fixture.js"></script>"""
BUNDLE = r"""
import assert from 'node:assert/strict';
import react from '@vitejs/plugin-react';
import { build } from 'vite';

const enabled = process.argv[1] === '1';
const { output } = await build({
  configFile: false, envDir: false, envFile: false, publicDir: false, logLevel: 'silent',
  cacheDir: process.argv[2],
  define: {
    'import.meta.env.VITE_RETE_SESSION_CHAT': JSON.stringify(enabled ? '1' : '0'),
    'import.meta.env.VITE_RETE_LOCAL_SNIPPETS': '"0"',
  },
  plugins: [react()],
  build: {
    write: false, target: 'es2023', modulePreload: false, cssCodeSplit: false,
    rolldownOptions: {
      input: 'tests/browser/session-chat-channel.js',
      output: { entryFileNames: 'fixture.js', assetFileNames: 'fixture[extname]' },
    },
  },
});
const chunks = output.filter(item => item.type === 'chunk');
for (const path of [
  'modules/entries/session-chat.tsx', 'components/SessionChat.tsx', 'lib/session-chat.ts',
  'lib/session-chat-channel.ts', 'lib/session-chat-port.ts', 'lib/session-chat-runtime.ts',
]) {
  const matches = chunks.filter(chunk => Object.keys(chunk.modules).some(id => id.endsWith('/src/' + path)));
  assert.equal(matches.length > 0, enabled, path);
  assert.ok(matches.every(chunk => !chunk.isEntry), path + ' reached the initial chunk');
}
assert.equal(chunks.find(chunk => chunk.isEntry).dynamicImports.length, Number(enabled));
assert.equal(output.some(item => item.type === 'asset' && item.fileName.endsWith('.css') &&
  String(item.source).includes('.session-chat__history')), enabled);
process.stdout.write(JSON.stringify(Object.fromEntries(output.map(item =>
  ['/' + item.fileName, item.type === 'chunk' ? item.code : String(item.source)]))));
"""


async def bundle(enabled, directory, env):
    process = await asyncio.create_subprocess_exec(
        "node", "--input-type=module", "--eval", BUNDLE, "1" if enabled else "0", directory,
        cwd=CLIENT, env=env, stdout=asyncio.subprocess.PIPE,
    )
    try:
        stdout, _ = await asyncio.wait_for(process.communicate(), 30)
    finally:
        if process.returncode is None:
            process.kill()
            await process.wait()
    assert process.returncode == 0 and stdout, "Chat channel fixture build failed"
    return json.loads(stdout)


async def send(frame, message):
    await frame.locator("textarea").fill(message)
    await frame.locator('button[type="submit"]').click()


async def check_peers(page):
    broker = "globalThis.chatChannelBroker"
    fixture = "globalThis.chatChannelFixture"
    await page.wait_for_function(f"{broker}.ready()")
    host, controller = [next(frame for frame in page.frames if frame.url == ORIGIN + "/" + role)
                        for role in ("host", "controller")]
    await page.evaluate(f"{broker}.connect(false, true)")
    for frame in (host, controller):
        assert not await frame.evaluate(f"{fixture}.state().available")
        await expect(frame.locator(".session-chat")).to_have_count(0)
    await host.evaluate(f"{fixture}.approve(true)")
    for frame, lang in ((host, "en"), (controller, "ko")):
        await expect(frame.locator(f".session-chat[lang={lang}] h2")).to_be_visible()
        assert await frame.evaluate("innerWidth === 320 && document.documentElement.scrollWidth === 320")
    for sender, receiver in ((host, controller), (controller, host)):
        await send(sender, "First synthetic message")
        await send(sender, "Second synthetic message")
        await expect(receiver.get_by_role("log").locator("li p").filter(
            has_text="synthetic message")).to_have_count(4 if sender == controller else 2)
        assert await receiver.evaluate(f"{fixture}.state().messages.filter(m => m.direction === 'received')"
                                       ".map(m => m.text)") == [
            "First synthetic message", "Second synthetic message",
        ]
    for actor, withdraw in (
        (host, "approve(false)"),
        (controller, "setAccess({organizationAllows: false})"),
        (host, "close()"),
    ):
        for frame in (host, controller):
            await frame.locator("textarea").fill("Draft to discard")
        await actor.evaluate(f"{fixture}.{withdraw}")
        for frame in (host, controller):
            await expect(frame.locator(".session-chat")).to_have_count(0)
            assert await frame.evaluate(f"{fixture}.state().messages.length") == 0
            assert await frame.evaluate("localStorage.length + sessionStorage.length") == 0
        if withdraw != "close()":
            await page.evaluate(f"{broker}.connect(true, true)")
            for frame in (host, controller):
                await expect(frame.locator("textarea")).to_have_value("")
                await expect(frame.get_by_role("log").locator("li")).to_have_count(0)


async def exercise(browser, assets, enabled):
    context = await browser.new_context(
        service_workers="block", offline=True, viewport={"width": 320, "height": 720},
    )
    context.set_default_timeout(5000)
    errors = []

    async def serve(route):
        path = route.request.url.removeprefix(ORIGIN)
        if route.request.method == "GET" and path in ("/", "/host", "/controller"):
            await route.fulfill(body=HTML, content_type="text/html", headers={"Content-Security-Policy": CSP})
        elif route.request.method == "GET" and path == "/favicon.ico":
            await route.fulfill(status=204)
        elif route.request.method == "GET" and path in assets:
            mime = "text/css" if path.endswith(".css") else "text/javascript"
            await route.fulfill(body=assets[path], content_type=mime)
        else:
            errors.append("Unexpected fixture request")
            await route.abort()

    async def reject_socket(socket):
        errors.append("Unexpected fixture socket")
        await socket.close()

    try:
        await context.route("**/*", serve)
        await context.route_web_socket("**/*", reject_socket)
        page = await context.new_page()
        page.on("pageerror", lambda error: errors.append(str(error)))
        await page.goto(ORIGIN + "/")
        await page.wait_for_function("typeof globalThis.chatChannelBuildEnabled === 'boolean'")
        assert await page.evaluate("globalThis.chatChannelBuildEnabled") is enabled
        if enabled:
            await check_peers(page)
        else:
            assert len(page.frames) == 1
        assert not errors, errors
    finally:
        await context.close()


async def run():
    with TemporaryDirectory(prefix="rete-chat-channel-") as directory:
        env = {"HOME": directory, "USERPROFILE": directory, "TMPDIR": directory,
               "PATH": os.environ.get("PATH", os.defpath), "PYTHONDONTWRITEBYTECODE": "1"}
        variants = [(enabled, await bundle(enabled, directory, env)) for enabled in (False, True)]
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(channel="chrome", env=env, args=[
                "--disable-background-networking", "--disable-component-update", "--disable-sync",
                "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND",
            ])
            try:
                for enabled, assets in variants:
                    await asyncio.wait_for(exercise(browser, assets, enabled), 45)
            finally:
                await browser.close()


if __name__ == "__main__":
    asyncio.run(run())
