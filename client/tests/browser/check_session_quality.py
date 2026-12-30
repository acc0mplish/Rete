"""Check the synthetic session quality panel in isolated 320px Chrome."""

import asyncio
import os
from contextlib import suppress
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

from check_trust_expiry import CLIENT, TIMEOUT_MS, VITE_SERVER

SERVER = VITE_SERVER.replace("trust-expiry.js", "session-quality.js").replace(
    "Missing trust rollout fixture bundle", "Missing session quality fixture bundle"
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
    await page.clock.install()
    await page.goto(origin + "/")
    await context.set_offline(True)
    panel = page.get_by_role("region")
    button = panel.get_by_role("button", name="Read quality")
    await expect(panel).to_have_accessible_name("Session quality")
    await page.keyboard.press("Tab")
    await expect(button).to_be_focused()
    await page.keyboard.press("Enter")
    await expect(panel.get_by_role("status")).to_have_text("Reading session quality.")
    await expect(button).to_be_disabled()
    await button.dispatch_event("click")
    assert await page.evaluate("qualityFixture.count()") == 1

    await page.evaluate("qualityFixture.render('en', 'new')")
    await expect(button).to_be_enabled()
    await button.click()
    assert await page.evaluate("qualityFixture.count()") == 2
    await page.evaluate("qualityFixture.finish(1, 42)")
    values = panel.locator("dd")
    await expect(values).to_have_count(4)
    await expect(panel).to_contain_text("42 ms")
    await page.evaluate("qualityFixture.finish(0, 999, 'late')")
    await expect(panel).to_contain_text("42 ms")
    await expect(panel).not_to_contain_text("999 ms")
    assert await panel.evaluate("""node =>
        [node, node.closest("#root"), document.documentElement].every(
            element => element.scrollWidth <= element.clientWidth
        )
    """)

    await page.evaluate("qualityFixture.render('ko', 'same')")
    await expect(panel).to_have_attribute("lang", "ko")
    await expect(panel).to_have_accessible_name("세션 품질")
    await expect(panel.locator("dt")).to_have_text(["관측 시각 (UTC)", "왕복 지연", "패킷 손실", "코덱"])
    await expect(panel).to_contain_text("10 ‰")
    await expect(panel).to_contain_text("h264")
    for private in ("private-operator", "private-session", "private-assignment", "private-screen"):
        assert private not in await page.content()
    assert await panel.evaluate("""node =>
        [node, node.closest("#root"), document.documentElement].every(
            element => element.scrollWidth <= element.clientWidth
        )
    """)
    await page.clock.run_for(15_000)
    await expect(values).to_have_count(0)
    await expect(panel.get_by_role("status")).to_have_text("현재 세션 품질을 확인할 수 없습니다.")

    for scenario in ("mismatch", "other", "withdrawn", "stopped"):
        await page.evaluate("qualityFixture.render('en', 'new')")
        await button.click()
        count = await page.evaluate("qualityFixture.count()")
        await page.evaluate("scenario => qualityFixture.render('en', scenario)", scenario)
        await expect(panel).to_have_count(0)
        await page.evaluate("index => qualityFixture.finish(index, 999, 'late')", count - 1)
        await expect(panel).to_have_count(0)
    assert not failures, failures


async def run():
    with TemporaryDirectory(prefix="rete-session-quality-") as directory:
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
    print("PASS: synthetic session quality in English and Korean")
