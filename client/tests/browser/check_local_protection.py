"""Check the synthetic protection panel in offline Korean and English Chrome."""

import asyncio
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

CLIENT = Path(__file__).resolve().parents[2]
ORIGIN = "http://protection-fixture.test"
BUNDLE = """
import { build } from "vite";
const result = await build({
  configFile: false, envFile: false, publicDir: false, logLevel: "error",
  cacheDir: process.argv[1], css: { postcss: { plugins: [] } },
  oxc: { jsx: { runtime: "automatic" } },
  build: {
    write: false, modulePreload: false, cssCodeSplit: false, assetsInlineLimit: 0,
    rolldownOptions: {
      input: "tests/browser/local-protection.js",
      output: { codeSplitting: false, entryFileNames: "fixture.js", assetFileNames: "fixture[extname]" },
    },
  },
});
process.stdout.write(JSON.stringify(Object.fromEntries(result.output.map((item) => [
  "/" + item.fileName, item.type === "chunk" ? item.code : item.source,
]))));
"""
HTML = """<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" href="/favicon.svg"><link rel="stylesheet" href="/fixture.css">
</head><body class="rete-ms"><div id="root"></div>
<script type="module" src="/fixture.js"></script></body></html>"""
ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16"/></svg>'
CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; base-uri 'none'"
COPY = {
    "en": (
        "Simulated session protection", "Approve and request protection",
        "Run simulated sensitive action", "Protection requested. Waiting for confirmation.",
        "Required protections confirmed.", "Release onsite", "Protection was released onsite.",
        "End session", "Approve simulated lock and end session", "Session disconnected.",
        "Waiting for release confirmation.", "Release confirmed.", "Late response received during cleanup.",
        "Simulated exit lock allowed.", "Simulated exit lock blocked.", "Exit lock decision awaits release confirmation.",
    ),
    "ko": (
        "모의 세션 보호", "보호 승인 및 요청", "모의 민감 작업 실행",
        "보호를 요청했습니다. 확인을 기다리는 중입니다.", "필수 보호를 모두 확인했습니다.",
        "현장 해제", "현장에서 보호를 해제했습니다.", "세션 종료", "모의 잠금 승인 후 세션 종료",
        "세션 연결이 종료되었습니다.", "해제 확인을 기다리는 중입니다.", "해제를 확인했습니다.",
        "해제 중 늦은 응답을 받았습니다.", "모의 종료 잠금이 허용되었습니다.",
        "모의 종료 잠금이 차단되었습니다.", "해제가 확인되면 종료 잠금 여부를 판정합니다.",
    ),
}


async def exercise(context, files, lang, approve_lock):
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
    context.set_default_timeout(5000)
    page = await context.new_page()
    page.on("pageerror", lambda error: errors.append(str(error)))
    await page.goto(ORIGIN + "/")
    await expect(page.locator("html")).to_have_attribute("lang", lang)
    assert await page.evaluate("innerWidth === 320 && navigator.onLine === false")
    (title, request, action, pending, confirmed, onsite, onsite_status, end, approve, disconnected,
     cleanup_pending, cleanup_confirmed, late, allowed, blocked, waiting) = COPY[lang]
    panel = page.get_by_role("region", name=title)
    status = panel.get_by_role("status")
    def button(label):
        return panel.get_by_role("button", name=label, exact=True)

    async def reject_scripted_click(label):
        before = await page.evaluate("protectionFixture.snapshot()")
        await button(label).evaluate("button => button.click()")
        assert await page.evaluate("protectionFixture.snapshot()") == before

    async def assert_fit():
        assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth")

    async def confirm_release():
        for resource in ("pressed", "occupied"):
            await expect(status).to_contain_text(cleanup_pending)
            assert await page.evaluate("resource => protectionFixture.release(resource)", resource)
        await expect(status).to_contain_text(cleanup_confirmed)

    await assert_fit()
    await expect(button(action)).to_be_disabled()
    await expect(button(approve)).to_have_count(0)
    failures = {
        "en": ("A required protection is unsupported.", "A required protection was denied."),
        "ko": ("필수 보호 중 지원되지 않는 항목이 있습니다.", "필수 보호 중 거부된 항목이 있습니다."),
    }
    for signal, message in zip(("unsupported", "denied"), failures[lang]):
        await button(request).click()
        await page.evaluate("(signal) => protectionFixture.reply('screen', signal)", signal)
        await expect(status).to_contain_text(message)
        await expect(button(action)).to_be_disabled()
        await expect(button(request)).to_be_disabled()
        await confirm_release()

    await reject_scripted_click(request)
    await button(request).click()
    await expect(status).to_contain_text(pending)
    await page.evaluate("protectionFixture.reply('screen')")
    await expect(button(action)).to_be_disabled()
    await page.evaluate("protectionFixture.allowLock()")
    if approve_lock:
        await page.evaluate("protectionFixture.reply('input')")
        await expect(status).to_contain_text(confirmed)
        await button(action).click()
        assert await page.evaluate("protectionFixture.resources()") == {"pressed": True, "occupied": True}
        await reject_scripted_click(approve)
        await button(approve).click()
        await expect(status).to_contain_text(waiting)
    else:
        await button(onsite).click()
        await expect(status).to_contain_text(onsite_status)
        await button(end).click()
        await expect(status).to_contain_text(blocked)
        await page.evaluate("protectionFixture.reply('input')")
        await expect(status).to_contain_text(late)
        assert await page.evaluate("protectionFixture.resources()") == {"pressed": False, "occupied": True}

    await expect(status).to_contain_text(disconnected)
    await expect(button(action)).to_be_disabled()
    await expect(button(request)).to_be_disabled()
    await expect(button(end)).to_have_count(0)
    await confirm_release()
    await expect(status).to_contain_text(allowed if approve_lock else blocked)
    assert await page.evaluate("protectionFixture.resources()") == {"pressed": False, "occupied": False}
    assert not await page.evaluate("protectionFixture.reply('input')")
    await assert_fit()
    assert not errors, errors

async def run():
    with TemporaryDirectory(prefix="rete-local-protection-") as directory:
        env = dict.fromkeys(("HOME", "USERPROFILE", "TMPDIR"), directory)
        env["PATH"] = os.environ.get("PATH", os.defpath)
        process = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", BUNDLE, directory,
            cwd=CLIENT, env=env, stdout=asyncio.subprocess.PIPE,
        )
        try:
            output, _ = await asyncio.wait_for(process.communicate(), 30)
            if process.returncode or not output:
                raise RuntimeError("Could not bundle the synthetic protection fixture")
        finally:
            if process.returncode is None:
                process.kill()
                await process.wait()

        bundle = json.loads(output)
        if set(bundle) != {"/fixture.js", "/fixture.css"}:
            raise RuntimeError("Unexpected fixture assets")
        files = {
            "/": (HTML, "text/html"), "/favicon.svg": (ICON, "image/svg+xml"),
            "/fixture.js": (bundle["/fixture.js"], "text/javascript"),
            "/fixture.css": (bundle["/fixture.css"], "text/css"),
        }
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(
                channel="chrome", headless=True, timeout=5000, env=env,
                args=["--disable-background-networking", "--disable-component-update", "--disable-sync",
                      "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND"],
            )
            try:
                for lang, locale in (("en", "en-US"), ("ko", "ko-KR")):
                    for approve_lock in (False, True):
                        context = await browser.new_context(
                            locale=locale, offline=True, service_workers="block",
                            viewport={"width": 320, "height": 800},
                        )
                        try:
                            await asyncio.wait_for(exercise(context, files, lang, approve_lock), 30)
                        finally:
                            await context.close()
            finally:
                await browser.close()


if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: offline Korean and English protection, release, and exit decision")
