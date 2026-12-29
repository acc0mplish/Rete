"""Render the lazy clipboard surfaces in isolated Chrome with synthetic grants."""
import asyncio
import json
from pathlib import Path
from tempfile import TemporaryDirectory

CLIENT = Path(__file__).resolve().parents[2]
ORIGIN = "https://rete-clipboard.invalid"
BUNDLE = """
import { build } from "vite";
const result = await build({
  configFile: false, envFile: false, publicDir: false, logLevel: "error",
  cacheDir: process.argv[1], css: { postcss: { plugins: [] } },
  oxc: { jsx: { runtime: "automatic" } },
  build: { write: false, modulePreload: false, cssCodeSplit: false, rolldownOptions: {
    input: "tests/browser/clipboard-access.js",
    output: { codeSplitting: false, entryFileNames: "fixture.js", assetFileNames: "fixture[extname]" },
  } },
});
console.log(JSON.stringify(Object.fromEntries(result.output.map((item) =>
  ["/" + item.fileName, String(item.type === "chunk" ? item.code : item.source)]
))));
"""
PAGE = """<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" href="data:,"><link rel="stylesheet" href="/fixture.css">
<div id="root" style="--klic-component-block-color-text:rgb(19, 37, 53)"></div>
<script type="module" src="/fixture.js"></script>"""


async def bundle():
    with TemporaryDirectory(prefix="rete-clipboard-") as cache:
        process = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", BUNDLE, cache, cwd=CLIENT,
            stdout=asyncio.subprocess.PIPE,
        )
        try:
            output, _ = await asyncio.wait_for(process.communicate(), 30)
            assert process.returncode == 0, "Could not bundle clipboard fixture"
        finally:
            if process.returncode is None:
                process.kill()
                await process.wait()
    files = json.loads(output)
    assert set(files) == {"/fixture.css", "/fixture.js"}, "Unexpected clipboard fixture assets"
    return {
        ORIGIN + "/": ("text/html", PAGE),
        ORIGIN + "/fixture.css": ("text/css", files["/fixture.css"]),
        ORIGIN + "/fixture.js": ("text/javascript", files["/fixture.js"]),
    }


async def exercise(context, assets):
    from playwright.async_api import expect

    errors = []

    async def route_asset(route):
        asset = assets.get(route.request.url) if route.request.method == "GET" else None
        if asset is None:
            errors.append("Unexpected HTTP request")
            await route.abort()
            return
        content_type, body = asset
        await route.fulfill(body=body, content_type=content_type, headers={
            "Content-Security-Policy": "default-src 'none'; script-src 'self'; "
            "style-src 'self' 'unsafe-inline'; img-src data:; form-action 'none'",
            "Permissions-Policy": "clipboard-read=(), clipboard-write=()",
        })

    async def reject_socket(socket):
        errors.append("Unexpected WebSocket")
        await socket.close()

    await context.route("**/*", route_asset)
    await context.route_web_socket("**/*", reject_socket)
    page = await context.new_page()
    page.on("pageerror", lambda error: errors.append(str(error)))
    await page.add_init_script("""
        window.clipboardReads = 0;
        Object.defineProperty(navigator, 'clipboard', {
            get() { window.clipboardReads++; throw new Error('Unexpected OS clipboard access'); },
        });
    """)
    await page.goto(ORIGIN + "/")
    text = page.get_by_test_id("clipboard-access-text")
    files = page.get_by_test_id("clipboard-access-file")

    async def cell(name, label, status):
        locator = page.get_by_test_id("clipboard-" + name)
        await expect(locator).to_have_text(label)
        await expect(locator).to_have_attribute("data-status", status)

    for width in (720, 320):
        await page.set_viewport_size({"width": width, "height": 600})
        await page.evaluate("clipboardFixture.show('en', 'web')")
        await expect(text).to_have_accessible_name("Clipboard access")
        await cell("file-to-host", "Paste to offer", "allowed")
        await cell("file-to-controller", "Download manually", "allowed")
        await cell("text-to-host", "Text sync", "allowed")
        await cell("image-to-controller", "Unavailable", "unavailable")

        await page.evaluate("clipboardFixture.show('ko', 'android-host')")
        await expect(files).to_have_accessible_name("클립보드 접근")
        await expect(text).to_have_attribute("lang", "ko")
        await cell("text-to-host", "텍스트 받기", "allowed")
        await cell("text-to-controller", "사용 불가", "unavailable")
        await cell("file-to-controller", "사용 불가", "unavailable")

        await page.evaluate("clipboardFixture.show('ko', 'android-controller')")
        await cell("file-to-host", "파일 공유", "allowed")
        await cell("file-to-controller", "알림에서 저장", "allowed")
        await page.evaluate("clipboardFixture.revoke('android-controller')")
        await cell("file-to-host", "차단됨", "denied")
        await cell("text-to-controller", "차단됨", "denied")
        await page.evaluate("clipboardFixture.clear()")
        await cell("text-to-host", "사용 불가", "unavailable")

        for table in (text, files):
            await expect(table).to_have_css("color", "rgb(19, 37, 53)")
            assert await table.evaluate("(el) => el.scrollWidth <= el.clientWidth")
        assert await page.evaluate("document.documentElement.scrollWidth === innerWidth")
        await expect(page.locator("#root :is(button, input, a, select, textarea, [tabindex])")).to_have_count(0)
    assert await page.evaluate("clipboardReads === 0 && clipboardFixture.prepares() === 0")
    assert not errors, errors


async def main():
    from playwright.async_api import async_playwright

    assets = await bundle()
    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch(
            channel="chrome", headless=True,
            args=["--disable-background-networking", "--disable-component-update",
                  "--disable-sync", "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND"],
        )
        try:
            context = await browser.new_context(service_workers="block")
            await asyncio.wait_for(exercise(context, assets), 30)
        finally:
            await browser.close()
    print("PASS: clipboard access in English and Korean at 720px and 320px")


if __name__ == "__main__":
    asyncio.run(main())
