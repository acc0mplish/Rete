"""Exercise permission evidence in the real React panel with synthetic native replies."""

import asyncio
import json
import os
from datetime import datetime, timezone
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

from check_mac_permission_recheck import BUNDLE, CALL, CLIENT, COPY, CSP, HTML, ORIGIN


async def exercise(context, files, lang):
    errors = []

    async def serve(route):
        path = route.request.url.removeprefix(ORIGIN)
        if route.request.method != "GET" or path not in files:
            errors.append(route.request.url)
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
    screen_delta = page.get_by_test_id("mac-permission-delta-screen")
    input_delta = page.get_by_test_id("mac-permission-delta-input")
    view_pass, view_unknown, input_pass, input_unknown, _, lost, restored, failed, _ = COPY[lang]
    viewing = page.get_by_test_id("mac-permission-viewing-readiness")
    remote_input = page.get_by_test_id("mac-permission-input-readiness")
    usage = page.get_by_test_id("mac-permission-usage")

    async def recheck(value, second):
        await page.clock.set_fixed_time(datetime(2026, 12, 27, 0, 0, second, tzinfo=timezone.utc))
        await check.click()
        await expect(result).to_have_count(0)
        await page.evaluate("(value) => permissionFixture.finish({value})", value)

    await recheck({"screen": True, "input": False}, 1)
    await expect(viewing).to_have_text(view_pass)
    await expect(remote_input).to_have_text(input_unknown)
    first_time = await result.locator("time").get_attribute("datetime")
    await expect(usage).to_have_text(
        "Actual screen capture and remote input were not tested." if lang == "en"
        else "실제 화면 캡처와 원격 입력은 확인하지 않았습니다."
    )
    await recheck({"screen": False, "input": True}, 2)
    await expect(viewing).to_have_text(view_unknown)
    await expect(remote_input).to_have_text(input_pass)
    await expect(screen_delta).to_contain_text(lost)
    await expect(input_delta).to_contain_text(restored)
    assert first_time < await result.locator("time").get_attribute("datetime")
    assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth")

    await recheck({"screen": True, "input": False}, 1)
    await expect(result).to_be_visible()
    await expect(screen_delta.or_(input_delta)).to_have_count(0)

    await recheck({"screen": "restart-required", "input": True}, 3)
    await expect(page.get_by_role("status")).to_contain_text(failed)
    await expect(result).to_have_count(0)
    await recheck({"screen": True, "input": True}, 4)
    await expect(viewing).to_have_text(view_pass)
    await expect(screen_delta.or_(input_delta)).to_have_count(0)
    assert await page.evaluate("permissionFixture.calls") == [CALL] * 5
    assert not errors, errors


async def run():
    with TemporaryDirectory(prefix="rete-mac-permission-report-") as directory:
        env = dict.fromkeys(("HOME", "USERPROFILE", "TMPDIR"), directory)
        env["PATH"] = os.environ.get("PATH", os.defpath)
        process = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval",
            BUNDLE.replace("mac-permission-recheck.js", "mac-permission-report.js"), directory,
            cwd=CLIENT, env=env, stdout=asyncio.subprocess.PIPE,
        )
        try:
            output, _ = await asyncio.wait_for(process.communicate(), 30)
        finally:
            if process.returncode is None:
                process.kill()
                await process.wait()
        if process.returncode != 0:
            raise RuntimeError(f"Fixture build failed ({process.returncode})")
        bundle = json.loads(output)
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
    print("PASS: English/Korean synthetic macOS permission evidence")
