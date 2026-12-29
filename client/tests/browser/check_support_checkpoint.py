"""Exercise the real support recheck with synthetic inventory in isolated Chrome."""

import asyncio
import os
from contextlib import suppress
from datetime import datetime, timezone
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

from check_trust_expiry import CLIENT, TIMEOUT_MS, VITE_SERVER

SUPPORT_SERVER = VITE_SERVER.replace("trust-expiry.js", "support-checkpoint.js").replace(
    "Missing trust rollout fixture bundle", "Missing support recheck fixture bundle"
)


async def exercise(context, origin):
    failures = []
    allowed = {origin + path for path in ("/", "/fixture.js", "/fixture.css")}

    async def restrict(route):
        if route.request.method == "GET" and route.request.url in allowed:
            await route.continue_()
        else:
            failures.append("Unexpected HTTP request")
            await route.abort()

    async def reject_socket(socket):
        failures.append("Unexpected WebSocket")
        await socket.close()

    await context.route("**/*", restrict)
    await context.route_web_socket("**/*", reject_socket)
    context.set_default_timeout(TIMEOUT_MS)
    page = await context.new_page()
    page.on("pageerror", lambda error: failures.append(str(error)))
    await page.add_init_script("""window.policyViolations = [];
        addEventListener("securitypolicyviolation", event => {
            window.policyViolations.push(event.violatedDirective);
        });""")
    await page.clock.set_fixed_time(datetime(2026, 12, 30, 0, 2, tzinfo=timezone.utc))
    await page.goto(origin)
    button = page.get_by_test_id("support-recheck")
    result = page.get_by_test_id("support-recheck-result")
    await button.click()
    await expect(button).to_be_disabled()
    await page.evaluate("window.supportCheckpointFixture.conflict()")
    await expect(result).to_contain_text("같은 보고의 상태가 일치하지 않습니다")
    await expect(result.locator("dl")).to_have_count(0)

    for transition in ("switchWhileWaiting", "delayWhileWaiting"):
        await page.evaluate("window.supportCheckpointFixture.reset()")
        await button.click()
        await page.evaluate("(transition) => window.supportCheckpointFixture[transition]()", transition)
        await page.evaluate("window.supportCheckpointFixture.finish()")
        await expect(result).to_contain_text("조회 중 기기 또는 보고 상태가 바뀌었습니다")
        await expect(result.locator("dl")).to_have_count(0)

    await page.evaluate("window.supportCheckpointFixture.showPolicy()")
    for transition in ("withdrawPolicy", "changePolicy"):
        await button.click()
        await page.evaluate("(transition) => window.supportCheckpointFixture[transition]()", transition)
        await page.evaluate("window.supportCheckpointFixture.restorePolicy()")
        await expect(button).to_be_disabled()
        await page.evaluate("window.supportCheckpointFixture.finishPolicy()")
        await expect(result).to_contain_text("조회 중 기기 또는 보고 상태가 바뀌었습니다")
        await expect(result.locator("dl")).to_have_count(0)
        await expect(button).to_be_enabled()

    await button.click()
    await page.evaluate("window.supportCheckpointFixture.finishPolicy()")
    await expect(result).to_contain_text("v2 · 기기 허용 · 적용 허용")
    await page.evaluate("window.supportCheckpointFixture.reset()")
    await button.click()
    await page.evaluate("window.supportCheckpointFixture.finish()")
    await expect(result).to_contain_text("조회 시 정상")
    for label in ("현재 화면 잠금", "원격 접속 정책", "현장 승인"):
        field = result.locator("dl > div").filter(has=page.get_by_text(label, exact=True))
        await expect(field.locator("dd")).to_have_text("미확인")
    await expect(result).not_to_contain_text("private-fixture-")
    await expect(page.locator(".mgmt-support-recheck button, .mgmt-support-recheck a")).to_have_count(1)
    assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    assert await page.evaluate("window.supportCheckpointFixture.requests()") == 7
    assert await page.evaluate("window.policyViolations") == []
    assert not failures, failures


async def run():
    with TemporaryDirectory(prefix="rete-support-checkpoint-") as directory:
        environment = {name: directory for name in ("HOME", "USERPROFILE", "TMPDIR")}
        environment["PATH"] = os.environ.get("PATH", os.defpath)
        process = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", SUPPORT_SERVER, directory,
            cwd=CLIENT, env=environment, stdout=asyncio.subprocess.PIPE,
        )
        try:
            port = int(await asyncio.wait_for(process.stdout.readline(), 30))
            async with async_playwright() as playwright:
                browser = await playwright.chromium.launch(
                    channel="chrome", headless=True, env=environment, timeout=TIMEOUT_MS,
                    args=["--disable-background-networking", "--disable-component-update",
                          "--disable-sync", "--no-proxy-server",
                          "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
                          "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
                )
                try:
                    context = await browser.new_context(
                        locale="ko-KR", service_workers="block", reduced_motion="reduce",
                        viewport={"width": 320, "height": 800},
                    )
                    try:
                        await asyncio.wait_for(exercise(context, f"http://127.0.0.1:{port}"), 45)
                    finally:
                        await context.close()
                finally:
                    await browser.close()
        finally:
            if process.returncode is None:
                with suppress(ProcessLookupError):
                    process.kill()
            await process.wait()


if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: support projection and invalidation in isolated 320px Chrome")
