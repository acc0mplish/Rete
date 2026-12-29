"""Check the synthetic support termination panel in isolated 320px Chrome."""

import asyncio
import os
from contextlib import suppress
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

from check_trust_expiry import CLIENT, TIMEOUT_MS, VITE_SERVER

SERVER = VITE_SERVER.replace("trust-expiry.js", "support-termination.js").replace(
    "Missing trust rollout fixture bundle", "Missing support termination fixture bundle"
)


async def exercise(context, origin):
    allowed = {origin + path for path in ("/", "/fixture.js", "/fixture.css")}
    failures = []

    async def restrict(route):
        if route.request.method == "GET" and route.request.url in allowed:
            await route.continue_()
        else:
            failures.append("Unexpected request")
            await route.abort()

    async def reject_socket(socket):
        failures.append("Unexpected WebSocket")
        await socket.close()

    await context.route("**/*", restrict)
    await context.route_web_socket("**/*", reject_socket)
    context.set_default_timeout(TIMEOUT_MS)
    page = await context.new_page()
    page.on("pageerror", lambda error: failures.append(str(error)))
    await page.goto(origin + "/")
    panel = page.get_by_test_id("support-termination")
    rows = panel.get_by_test_id("termination-session")
    await expect(rows).to_have_count(2)
    for language, direct, relay, scenarios in (
        ("en", "Direct", "Relay", (
            ("offline", "Pending", "Host unavailable", ["Pending"] * 3),
            ("partial", "Pending", "Some cleanup is still pending", ["Confirmed", "Pending", "Pending"]),
            ("receipt", "Pending", "Waiting for receipt verification", ["Confirmed"] * 3),
            ("done", "Terminated", "Confirmed", ["Confirmed"] * 3),
        )),
        ("ko", "직접 연결", "중계 연결", (
            ("offline", "대기", "호스트에 연결할 수 없음", ["대기"] * 3),
            ("partial", "대기", "일부 항목 정리 대기", ["확인됨", "대기", "대기"]),
            ("receipt", "대기", "영수증 검증 대기", ["확인됨"] * 3),
            ("done", "종료됨", "확인됨", ["확인됨"] * 3),
        )),
    ):
        for scenario, status, reason, cleanup in scenarios:
            await page.evaluate("args => window.terminationFixture(...args)", [language, scenario])
            await expect(panel).to_have_attribute("lang", language)
            await expect(rows.nth(0)).to_contain_text(direct)
            await expect(rows.nth(1)).to_contain_text(relay)
            await expect(rows.nth(1).locator("strong")).to_have_text(status)
            await expect(rows.nth(1).get_by_role("status")).to_contain_text(reason)
            await expect(rows.nth(1).locator("dd")).to_have_text(cleanup)
            assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    await page.evaluate("window.terminationFixture('en', 'hidden')")
    await expect(panel).to_have_count(0)
    assert not failures, failures


async def run():
    with TemporaryDirectory(prefix="rete-support-termination-") as directory:
        environment = {name: directory for name in ("HOME", "USERPROFILE", "TMPDIR")}
        environment["PATH"] = os.environ.get("PATH", os.defpath)
        process = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", SERVER, directory,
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
                        service_workers="block", viewport={"width": 320, "height": 800},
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
    print("PASS: synthetic support termination in English and Korean")
