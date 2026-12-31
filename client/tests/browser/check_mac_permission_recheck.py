"""Exercise the real permission panel in Chrome with synthetic callbacks."""

import asyncio
import json
import os
from contextlib import suppress
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect
from mac_permission_denial import exercise_denial

CLIENT = Path(__file__).resolve().parents[2]
ORIGIN = "http://permission-fixture.test"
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
      input: "tests/browser/mac-permission-recheck.js",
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
CALL = ["host_state", {"permissionCheck": True}]
COPY = {
    "en": ("Viewing prerequisite passed.", "Viewing prerequisite unconfirmed.",
           "Remote input prerequisite passed.", "Remote input prerequisite unconfirmed.",
           "Remote input restricted by viewing-only mode.", "Previous check: passed.",
           "Current check: passed.", "Couldn’t check permissions", "Couldn’t send the request"),
    "ko": ("시청에 필요한 권한 점검을 통과했습니다.", "시청에 필요한 권한은 미확인 상태입니다.",
           "원격 입력에 필요한 권한 점검을 통과했습니다.", "원격 입력에 필요한 권한은 미확인 상태입니다.",
           "화면 보기 전용 모드에서 원격 입력이 제한됩니다.", "이번 점검은 미확인",
           "이번 점검은 통과", "권한을 확인하지 못했습니다", "설정 열기 요청을 보내지 못했습니다"),
}


async def exercise(context, files, lang):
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
    await page.goto(ORIGIN + "/")
    await expect(page.locator("html")).to_have_attribute("lang", lang)
    check = page.get_by_test_id("mac-permission-check")
    result = page.get_by_test_id("mac-permission-result")
    viewing = page.get_by_test_id("mac-permission-viewing-readiness")
    remote_input = page.get_by_test_id("mac-permission-input-readiness")
    screen = page.get_by_test_id("mac-review-screen")
    accessibility = page.get_by_test_id("mac-review-input")
    screen_delta = page.get_by_test_id("mac-permission-delta-screen")
    input_delta = page.get_by_test_id("mac-permission-delta-input")
    status = page.get_by_role("status")
    view_pass, view_unknown, input_pass, input_unknown, restricted, lost, restored, failed, review_failed = COPY[lang]
    calls = []
    async def assert_calls():
        assert await page.evaluate("permissionFixture.calls") == calls
    async def finish(**outcome):
        await page.evaluate("(outcome) => permissionFixture.finish(outcome)", outcome)
    async def start_check(activate=None):
        await (activate or check.click)()
        calls.append(CALL)
        await expect(check).to_be_disabled()
        await expect(result).to_have_count(0)
        await expect(viewing).to_have_count(0)
        await check.evaluate("(button) => button.click()")
        await assert_calls()

    await expect(result).to_have_count(0)
    await expect(screen.or_(accessibility)).to_have_count(0)
    await assert_calls()
    await start_check()
    await finish(value={"screen": True, "input": True})
    await expect(viewing).to_have_text(view_pass)
    await expect(remote_input).to_have_text(input_pass)
    await start_check()
    await finish(value={"screen": False, "input": False})
    await expect(viewing).to_have_text(view_unknown)
    await expect(remote_input).to_have_text(input_unknown)
    await expect(screen_delta).to_contain_text(lost)
    await expect(input_delta).to_contain_text(lost)
    assert await page.evaluate("""() => innerWidth === 320 &&
        document.documentElement.scrollWidth <= innerWidth""")
    await screen.click()
    calls.append(["review", "screen"])
    await expect(accessibility).to_be_disabled()
    await accessibility.evaluate("(button) => button.click()")
    await assert_calls()
    await finish(kind="review", fail=True)
    await expect(status).to_contain_text(review_failed)
    await expect(viewing).to_have_text(view_unknown)
    await accessibility.click()
    calls.append(["review", "input"])
    await finish(kind="review")
    await expect(remote_input).to_have_text(input_unknown)
    await expect(status).not_to_contain_text(review_failed)
    await assert_calls()
    await screen.click()
    calls.append(["review", "screen"])
    await start_check()
    await finish(value={"screen": True, "input": True})
    await finish(kind="review", fail=True)
    await expect(status).not_to_contain_text(review_failed)
    await expect(screen_delta).to_contain_text(restored)
    await expect(input_delta).to_contain_text(restored)
    await page.evaluate("permissionFixture.setViewOnly(true)")
    await expect(remote_input).to_have_text(restricted)
    await expect(viewing).to_have_text(view_pass)

    await exercise_denial(page, lang, start_check, finish, assert_calls,
                          view_pass=view_pass, view_unknown=view_unknown, failed=failed)
    await start_check()
    await finish(fail=True)
    await expect(status).to_contain_text(failed)
    await expect(viewing).to_have_text(view_unknown)
    await expect(remote_input).to_have_text(restricted)
    await expect(screen.or_(accessibility)).to_have_count(0)
    await start_check()
    await page.evaluate("permissionFixture.leave()")
    await page.evaluate("permissionFixture.render()")
    await finish(value={"screen": True, "input": True})
    await expect(check).to_be_enabled()
    await expect(result).to_have_count(0)
    await assert_calls()

    # Leaving the app clears displayed success without issuing another check.
    await start_check()
    await finish(value={"screen": True, "input": True})
    await expect(result).to_have_count(1)
    await expect(viewing).to_have_text(view_pass)
    await expect(remote_input).to_have_text(restricted)
    await page.evaluate("window.dispatchEvent(new Event('blur'))")
    await expect(result).to_have_count(0)
    await expect(viewing).to_have_count(0)
    await expect(check).to_be_enabled()
    await assert_calls()

    # Hiding the document rejects an in-flight response and keeps being idle.
    await start_check()
    await page.evaluate("""() => {
        Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
        document.dispatchEvent(new Event("visibilitychange"));
    }""")
    await expect(check).to_be_enabled()
    await expect(result).to_have_count(0)
    await assert_calls()
    await page.evaluate("""() => {
        Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
    }""")
    await finish(value={"screen": True, "input": True})
    await expect(result).to_have_count(0)
    await expect(viewing).to_have_count(0)
    await assert_calls()

    # The next explicit manual check is accepted and compared with the last completed sample.
    await start_check()
    await finish(value={"screen": False, "input": False})
    await expect(viewing).to_have_text(view_unknown)
    await expect(remote_input).to_have_text(restricted)
    await expect(screen_delta).to_contain_text(lost)
    await expect(input_delta).to_contain_text(lost)
    await assert_calls()
    assert not errors, errors


async def run():
    if not __debug__:
        raise SystemExit("Run this fixture without Python optimization; assertions are required.")
    with TemporaryDirectory(prefix="rete-mac-permission-") as directory:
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
                for lang, locale in (("en", "en-US"), ("ko", "ko-KR")):
                    context = await browser.new_context(
                        locale=locale, viewport={"width": 320, "height": 800}, service_workers="block",
                    )
                    try:
                        await exercise(context, files, lang)
                    finally:
                        await context.close()
            finally:
                await browser.close()

if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: English/Korean synthetic macOS permission recheck")
