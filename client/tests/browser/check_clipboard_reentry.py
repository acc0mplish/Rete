"""Exercise clipboard reentry in isolated Chrome with synthetic files."""
import asyncio
import json
from pathlib import Path
from tempfile import TemporaryDirectory

CLIENT = Path(__file__).resolve().parents[2]
ORIGIN = "https://rete-clipboard-reentry.invalid"
BUNDLE = """
import { build } from "vite";
const result = await build({
  configFile: false, envFile: false, publicDir: false, logLevel: "error",
  cacheDir: process.argv[1], css: { postcss: { plugins: [] } },
  oxc: { jsx: { runtime: "automatic" } },
  build: { write: false, modulePreload: false, cssCodeSplit: false, rolldownOptions: {
    input: "tests/browser/clipboard-reentry.js",
    output: { codeSplitting: false, entryFileNames: "fixture.js", assetFileNames: "fixture[extname]" },
  } },
});
console.log(JSON.stringify(Object.fromEntries(result.output.map((item) =>
  ["/" + item.fileName, String(item.type === "chunk" ? item.code : item.source)]
))));
"""
PAGE = """<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" href="/favicon.svg"><link rel="stylesheet" href="/fixture.css">
<div id="root" style="--klic-component-block-color-text:rgb(19, 37, 53)"></div>
<button type="button"></button><p role="status"></p>
<script type="module" src="/fixture.js"></script>"""


async def bundle():
    with TemporaryDirectory(prefix="rete-clipboard-reentry-") as cache:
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
        ORIGIN + "/favicon.svg": ("image/svg+xml", '<svg xmlns="http://www.w3.org/2000/svg"/>'),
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
            "style-src 'self' 'unsafe-inline'; img-src 'self'; form-action 'none'; connect-src 'none'",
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
    page.on("download", lambda _: errors.append("Unexpected real download"))
    page.on("console", lambda message: errors.append(message.text) if message.type == "error" else None)
    await page.goto(ORIGIN + "/")

    for lang, width, heading, run, outcome in (
        ("en", 720, "Clipboard access", "Check clipboard transfer", "Transfer checks passed"),
        ("ko", 320, "클립보드 접근", "클립보드 전송 확인", "전송 확인 통과"),
    ):
        await page.set_viewport_size({"width": width, "height": 600})
        await page.evaluate("(lang) => window.showClipboardReentry(lang)", lang)
        await expect(page.locator("html")).to_have_attribute("lang", lang)
        await expect(page.get_by_role("table", name=heading, exact=True)).to_have_count(2)
        for name, permission in (
            ("text-to-host", "allowed"),
            ("image-to-host", "unavailable"),
            ("file-to-host", "unavailable"),
            ("file-to-controller", "unavailable"),
        ):
            await expect(page.get_by_test_id("clipboard-" + name)).to_have_attribute("data-status", permission)
        assert await page.evaluate("document.documentElement.scrollWidth === innerWidth")
        control = page.get_by_role("button", name=run, exact=True)
        await control.focus()
        await control.press("Enter")
        await expect(page.get_by_role("status")).to_have_text(outcome)
    assert await page.evaluate("clipboardReads === 0")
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
            context = await browser.new_context(service_workers="block", accept_downloads=False)
            await asyncio.wait_for(exercise(context, assets), 30)
        finally:
            await browser.close()
    print("PASS: clipboard reentry in English and Korean")


if __name__ == "__main__":
    asyncio.run(main())
