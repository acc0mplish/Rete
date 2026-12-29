"""Exercise the real inventory panel with synthetic data in offline 320px Chrome."""

import asyncio
import os
from contextlib import suppress
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

from check_trust_expiry import CLIENT, TIMEOUT_MS, VITE_SERVER

SOFTWARE_SERVER = VITE_SERVER.replace("trust-expiry.js", "software-inventory.js").replace(
    "Missing trust rollout fixture bundle", "Missing software inventory fixture bundle"
)


async def exercise(context, origin):
    allowed = {origin + path for path in ("/", "/fixture.js", "/fixture.css")}
    failures = []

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
    await page.goto(origin + "/")

    panel = page.get_by_role("region", name="소프트웨어 자산 조회")
    search = panel.get_by_role("button", name="조회", exact=True)
    await panel.get_by_label("제품 ID").focus()
    await page.keyboard.type("test-editor")
    await page.keyboard.press("Enter")
    await expect(panel.get_by_role("alert")).to_contain_text("숫자 버전")
    await panel.get_by_label("버전", exact=True).fill("12.4.0")
    await search.click()
    await expect(panel.get_by_role("button", name="기기 상세 test-managed-device")).to_have_count(0)
    await expect(panel.get_by_text("미보고", exact=True)).to_be_visible()

    await panel.get_by_label("버전", exact=True).fill("12.4.1")
    await search.click()
    status = panel.get_by_role("status")
    await panel.get_by_role("button", name="기기 상세 test-rejected").click()
    await expect(status).to_contain_text("보고 거절")
    await expect(status.locator("dl")).to_have_count(0)
    await panel.get_by_role("button", name="기기 상세 test-unreported").click()
    await expect(status).to_contain_text("미보고")
    await expect(status.locator("dl")).to_have_count(0)
    await panel.get_by_role("button", name="기기 상세 test-managed-device").click()
    await expect(status).to_contain_text("test-editor · 12.4.1")
    await expect(status).to_contain_text("8–<16 GiB")
    await expect(status).to_contain_text("arm64")
    assert await page.evaluate("innerWidth === 320 && document.documentElement.scrollWidth <= innerWidth")

    await page.evaluate("window.softwareInventoryFixture.english()")
    panel = page.get_by_role("region", name="Software inventory")
    status = panel.get_by_role("status")
    await expect(panel).to_have_attribute("lang", "en")
    await expect(status).to_contain_text("Operating system")
    await page.evaluate("window.softwareInventoryFixture.pauseDetail()")
    await panel.get_by_role("button", name="Device details test-managed-device").click()
    await expect(status).to_contain_text("Loading inventory.")
    await page.evaluate("window.softwareInventoryFixture.narrow()")
    assert await page.evaluate("window.softwareInventoryFixture.finishDetail()")
    await expect(status).to_be_empty()
    await panel.get_by_role("button", name="Search", exact=True).click()
    await expect(panel.get_by_role("button", name="Device details test-unreported")).to_be_visible()
    await expect(panel.get_by_role("button", name="Device details test-managed-device")).to_have_count(0)

    await page.evaluate("window.softwareInventoryFixture.failAudit()")
    await panel.get_by_role("button", name="Device details test-unreported").click()
    await expect(panel.get_by_role("alert")).to_contain_text("Inventory unavailable")
    await expect(panel.get_by_role("button", name="Device details test-unreported")).to_have_count(0)
    await expect(status).to_be_empty()
    assert await page.evaluate("innerWidth === 320 && document.documentElement.scrollWidth <= innerWidth")
    assert await page.evaluate("window.policyViolations") == []
    assert not failures, failures


async def run():
    with TemporaryDirectory(prefix="rete-software-inventory-") as directory:
        environment = {name: directory for name in ("HOME", "USERPROFILE", "TMPDIR")}
        environment["PATH"] = os.environ.get("PATH", os.defpath)
        process = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", SOFTWARE_SERVER, directory,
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
    print("PASS: software inventory in isolated 320px Chrome")
