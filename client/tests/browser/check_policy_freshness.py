"""Exercise the real policy evidence panel with synthetic responses in Chrome."""

import asyncio
import os
from contextlib import suppress
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

from check_trust_expiry import CLIENT, TIMEOUT_MS, VITE_SERVER

FRESHNESS_SERVER = VITE_SERVER.replace("trust-expiry.js", "policy-freshness.js").replace(
    "Missing trust rollout fixture bundle", "Missing policy freshness fixture bundle"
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

    def value(term):
        return projection.get_by_text(term, exact=True).locator("xpath=following-sibling::dd[1]")

    for scenario, expiry, revocation, applied, risk in (
        ("expiry", "Over 72 hours", "Current", "Allow", True),
        ("revocation", "Current", "Over 72 hours", "Allow", True),
        ("edge", "within 72-hour retention", "Current", "Allow", False),
        ("missingReport", "Over 72 hours", "Unknown", "No verified matching report", True),
        ("appliedDeny", "Over 72 hours", "Current", "Deny", False),
        ("missingSync", "Over 72 hours", "Unknown", "Allow", True),
        ("missingIssue", "Unknown", "Unknown", "No verified matching report", False),
    ):
        await page.evaluate("scenario => window.policyFreshnessFixture.show(scenario)", scenario)
        if scenario == "appliedDeny":
            await expect(value("Issued")).to_contain_text("Allow")
        await expect(value("Issued policy expiry")).to_contain_text(expiry)
        await expect(value("Last revocation sync")).to_contain_text(revocation)
        await expect(value("Applied report")).to_contain_text(applied)
        await expect(projection.get_by_text("policy_denied", exact=False)).to_have_count(int(risk))
        assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth")

    for scenario in ("wrongScope", "legacy"):
        await page.evaluate("scenario => window.policyFreshnessFixture.show(scenario)", scenario)
        await expect(projection).to_have_count(0)
        await expect(panel.locator(".mgmt-detail__policy-module")).to_have_count(2)

    await expect(panel.locator("button, a, input, select, form")).to_have_count(0)
    assert await page.evaluate("window.policyViolations") == []
    assert not failures, failures


async def run():
    with TemporaryDirectory(prefix="rete-policy-freshness-") as directory:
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
    print("PASS: policy freshness and original receipt in isolated 320px Chrome")
