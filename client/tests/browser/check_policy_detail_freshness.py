"""Exercise the device detail parser and panel with synthetic responses in Chrome."""

import asyncio
import os
from contextlib import suppress
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

from check_trust_expiry import CLIENT, TIMEOUT_MS, VITE_SERVER

FRESHNESS_SERVER = VITE_SERVER.replace("trust-expiry.js", "policy-detail-freshness.js").replace(
    "Missing trust rollout fixture bundle", "Missing policy detail freshness fixture bundle"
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
    await page.goto(origin)
    panel = page.get_by_test_id("policy-evidence")
    projection = panel.get_by_test_id("policy-freshness")
    await expect(panel.locator(".mgmt-detail__policy-module")).to_have_count(2)
    await expect(panel.locator(".mgmt-detail__policy-module time")).to_have_attribute(
        "datetime", "2026-12-30T00:00:00.000Z"
    )
    await expect(projection).to_contain_text("Over 72 hours")

    await expect(projection).to_contain_text("policy_denied")
    await expect(projection.locator("button, a, input, select, form")).to_have_count(0)
    assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth")

    await page.evaluate("window.policyDetailFreshnessFixture.show('failure')")
    await expect(panel).to_have_count(0)
    await expect(page.get_by_role("alert")).to_be_visible()
    await page.evaluate("window.policyDetailFreshnessFixture.show('freshness')")
    await expect(projection).to_have_count(1)

    for scenario in ("replay", "otherLogin", "legacy"):
        await page.evaluate("scenario => window.policyDetailFreshnessFixture.show(scenario)", scenario)
        await expect(projection).to_have_count(0)
        await expect(panel.locator(".mgmt-detail__policy-module")).to_have_count(2)

    for scenario in ("refreshing", "viewer"):
        await page.evaluate("scenario => window.policyDetailFreshnessFixture.show(scenario)", scenario)
        await expect(panel).to_have_count(0)

    assert await page.evaluate("window.policyViolations") == []
    assert not failures, failures


async def run():
    with TemporaryDirectory(prefix="rete-policy-detail-freshness-") as directory:
        environment = {name: directory for name in ("HOME", "USERPROFILE", "TMPDIR")}
        environment["PATH"] = os.environ.get("PATH", os.defpath)
        process = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", FRESHNESS_SERVER, directory,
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
    print("PASS: device detail freshness, replay, and role loss in isolated 320px Chrome")
