"""Exercise the Windows readiness panel in Chrome with synthetic callbacks."""

import asyncio
import json
import os
import re
from contextlib import suppress
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

CLIENT = Path(__file__).resolve().parents[2]
ORIGIN = "http://readiness-fixture.test"
BUNDLE = """
import { build } from "vite";
const result = await build({
  configFile: false, envFile: false, publicDir: false,
  cacheDir: process.argv[1], logLevel: "error",
  css: { postcss: { plugins: [] } },
  oxc: { jsx: { runtime: "automatic" } },
  build: {
    write: false, modulePreload: false, cssCodeSplit: false,
    assetsInlineLimit: () => true,
    rolldownOptions: {
      input: "tests/browser/windows-local-readiness.js",
      output: { codeSplitting: false, entryFileNames: "fixture.js", assetFileNames: "fixture[extname]" },
    },
  },
});
console.log(JSON.stringify(Object.fromEntries(result.output.map((item) => [
  "/" + item.fileName, item.type === "chunk" ? item.code : item.source,
]))));
"""
HTML = """<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" href="data:,"><link rel="stylesheet" href="/fixture.css">
<div id="root"></div><script type="module" src="/fixture.js"></script>"""
CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src data:; font-src data:"
SYSTEM = dict(install="system", service="running", tray="running", console="current", agent="connected")
USER = dict(install="user", service="not-applicable", tray="running", console="current", agent="not-applicable")
UNKNOWN = dict.fromkeys(SYSTEM, "unknown")
STOPPED = {**SYSTEM, "service": "stopped", "agent": "disconnected"}
DIFFERENT = {**SYSTEM, "console": "different", "agent": "unknown"}


async def exercise(context, files, lang, width):
    errors = []
    async def serve(route):
        url = route.request.url
        path = url.removeprefix(ORIGIN)
        if route.request.method != "GET" or url != ORIGIN + path or path not in files:
            errors.append(f"Unexpected request: {url}")
            await route.abort()
            return
        body, content_type = files[path]
        await route.fulfill(body=body, content_type=content_type, headers={"Content-Security-Policy": CSP})
    async def reject_socket(socket):
        errors.append("Unexpected WebSocket")
        await socket.close()


    await context.route("**/*", serve)
    await context.route_web_socket("**/*", reject_socket)
    context.set_default_timeout(5_000)
    page = await context.new_page()
    page.on("pageerror", lambda error: errors.append(str(error)))

    await page.clock.install()
    await page.goto(ORIGIN + "/")
    await expect(page.locator("html")).to_have_attribute("lang", lang)
    button = page.get_by_test_id("windows-readiness-check")
    region = page.get_by_test_id("windows-readiness")
    expired = page.get_by_test_id("windows-readiness-expired")
    error = page.get_by_test_id("windows-readiness-error")
    rows = {key: page.get_by_test_id(f"windows-readiness-{key}") for key in SYSTEM}
    readable = re.compile("[가-힣]" if lang == "ko" else "[A-Za-z]")
    calls = 0

    async def assert_calls():
        assert await page.evaluate("readinessFixture.calls") == calls

    async def no_result():
        for row in rows.values():
            await expect(row).to_be_hidden()

    async def start():
        nonlocal calls
        await button.click()
        calls += 1
        await expect(button).to_be_disabled()
        await no_result()
        await button.evaluate("(button) => button.click()")
        await assert_calls()

    async def finish(**outcome):
        await page.evaluate("(outcome) => readinessFixture.finish(outcome)", outcome)

    async def show(value):
        await finish(value=value)
        await expect(region).to_be_visible()
        for key, raw in value.items():
            row = region.get_by_test_id(f"windows-readiness-{key}")
            await expect(row).to_be_visible()
            await expect(row).to_have_attribute("data-value", raw)
            await expect(row).to_contain_text(readable)
        await expect(button).to_be_in_viewport()
        assert await page.evaluate(
            """width => innerWidth === width && document.documentElement.scrollWidth <= width""", width
        )

    await expect(button).to_contain_text(readable)
    await page.evaluate("window.dispatchEvent(new Event('focus'))")
    await page.clock.fast_forward(46_000)
    await no_result()
    await assert_calls()

    for value in (USER, UNKNOWN, STOPPED, DIFFERENT, SYSTEM):
        await start()
        await show(value)

    await start()
    await finish(fail=True)
    await expect(error).to_be_visible()
    await expect(error).to_contain_text(readable)
    await no_result()

    await start()
    await page.clock.fast_forward(30_000)
    await show(SYSTEM)
    await page.clock.fast_forward(15_000)
    await expect(expired).to_be_visible()
    await expect(expired).to_contain_text(readable)
    await no_result()
    await assert_calls()

    await start()
    await show(USER)
    await page.clock.set_system_time(await page.evaluate("Date.now() + 46_000"))
    await page.evaluate("window.dispatchEvent(new Event('focus'))")
    await expect(expired).to_be_visible()
    await no_result()
    await assert_calls()

    await start()
    await page.clock.fast_forward(46_000)
    await finish(value=SYSTEM)
    await expect(expired).to_be_visible()
    await expect(button).to_be_enabled()
    await no_result()
    await assert_calls()
    assert not errors, errors


async def run():
    if not __debug__:
        raise SystemExit("Run this fixture without Python optimization; assertions are required.")
    with TemporaryDirectory(prefix="rete-windows-readiness-") as directory:
        env = dict.fromkeys(("HOME", "USERPROFILE", "TMPDIR"), directory)
        env["PATH"] = os.environ.get("PATH", os.defpath)
        process = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", BUNDLE, directory,
            cwd=CLIENT, env=env, stdout=asyncio.subprocess.PIPE,
        )
        try:
            output, _ = await asyncio.wait_for(process.communicate(), 30)
            if process.returncode != 0:
                raise RuntimeError(f"Fixture build failed ({process.returncode})")
            bundle = json.loads(output)
        finally:
            if process.returncode is None:
                with suppress(ProcessLookupError):
                    process.kill()
                await process.wait()
        files = {"/": (HTML, "text/html"), "/fixture.js": (bundle["/fixture.js"], "text/javascript"),
                 "/fixture.css": (bundle["/fixture.css"], "text/css")}
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(
                channel="chrome", headless=True, env=env,
                args=["--disable-background-networking", "--disable-component-update", "--disable-sync",
                      "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND"],
            )
            try:
                for lang, locale, width in (("en", "en-US", 320), ("ko", "ko-KR", 1280),
                                            ("ko", "ko-KR", 320), ("en", "en-US", 1280)):
                    context = await browser.new_context(
                        locale=locale, viewport={"width": width, "height": 800}, service_workers="block",
                    )
                    try:
                        await exercise(context, files, lang, width)
                    finally:
                        await context.close()
            finally:
                await browser.close()

if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: English/Korean synthetic Windows local readiness")
