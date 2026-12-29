"""Exercise PRD-525 in the management shell with offline HTTP fixtures."""
import asyncio
import json
import os
from tempfile import TemporaryDirectory
from playwright.async_api import async_playwright, expect

from check_patch_posture import CLIENT, TIMEOUT_MS, VITE_BUNDLE

ORIGIN = "https://software-preview.invalid"
BASE = "/api/management/software-"
DEVICE = "fixture-device"
PRODUCT = "fixture-editor"
BUNDLE = (
    VITE_BUNDLE.replace("patch-posture.js", "software-preview.js").replace("Missing patch posture", "Missing software preview")
    .replace("  oxc:", '  define: { __RETE_MANAGEMENT_PREVIEW__: "false" },\n  oxc:')
)
SNAPSHOT = dict(
    deviceId=DEVICE, generation=1, observedAt=1800000000000,
    os="linux", arch="x64", memoryBand="8-to-16-gib",
    software=[dict(productId=PRODUCT, version="1.2.0")],
)
ROWS = [
    dict(deviceId=DEVICE, status="reported"),
    dict(deviceId="fixture-pending", status="unreported"),
    dict(deviceId="fixture-rejected", status="rejected"),
]
POSTURE = dict(
    organizationId="fixture-org", scopeRevision="fixture-scope", approvalRevision="fixture-baseline",
    deviceId=DEVICE, productId=PRODUCT, status="compliant", reason="approved-version",
    version="1.2.0", observedAt=SNAPSHOT["observedAt"], failure=None,
    recheck="unknown", reboot="unknown", activity="unknown",
)


async def exercise(context, assets, korean):
    failures, requests = [], []
    login, scope, deny = "a" * 32, "test-scope", None
    await context.add_cookies([dict(name="test_login", value="browser-session", url=ORIGIN)])

    async def restrict(route):
        request = route.request
        path = request.url.removeprefix(ORIGIN)
        if request.method == "GET" and path in assets:
            await route.fulfill(**assets[path], headers={
                "Content-Security-Policy": "default-src 'none'; script-src 'self'; "
                "style-src 'self' 'unsafe-inline'; img-src data:; font-src data:; "
                "connect-src 'self'; form-action 'none'; base-uri 'none'",
            })
            return
        try:
            assert request.method == "POST" and path in {BASE + p for p in ("list", "detail", "posture")}
            headers = await request.all_headers()
            assert headers["x-rete-session-revision"] == login
            assert headers["x-rete-scope-revision"] == scope
            assert headers["content-type"] == "application/json"
            assert headers["origin"] == ORIGIN and "authorization" not in headers
            assert headers["cookie"] == "test_login=browser-session"
            body = request.post_data_json
            requests.append((path, body))
            if path == BASE + "list":
                assert body in ({}, {"productId": PRODUCT, "version": "1.2.0"})
                result = dict(scopeRevision=1, items=ROWS)
            elif path == BASE + "detail":
                row = next(row for row in ROWS if body == {"deviceId": row["deviceId"]})
                result = dict(scopeRevision=1, row={**row, "snapshot": SNAPSHOT if row == ROWS[0] else None})
            else:
                assert body == {"deviceId": DEVICE, "productId": PRODUCT}
                result = POSTURE
        except (AssertionError, KeyError, StopIteration) as error:
            failures.append(f"Unexpected request {request.method} {request.url}: {error}")
            await route.abort()
            return
        if deny:
            await route.fulfill(status=deny)
        else:
            await route.fulfill(json=result)

    async def reject_socket(socket):
        failures.append("Unexpected WebSocket")
        await socket.close()
    await context.route("**/*", restrict)
    await context.route_web_socket("**/*", reject_socket)
    context.set_default_timeout(TIMEOUT_MS)
    page = await context.new_page()
    page.on("pageerror", lambda error: failures.append(str(error)))

    async def wait_for_fixture(predicate):
        # Direct evaluation avoids the injected polling script blocked by CSP.
        await asyncio.wait_for(page.evaluate("""async condition => {
            while (condition !== 'ready' ? !window.softwareFixture?.[condition]() : !window.softwareFixture) {
                await new Promise(resolve => requestAnimationFrame(() => resolve()));
            }
        }""", predicate), timeout=TIMEOUT_MS / 1000)
    await page.goto(ORIGIN + "/#/manage/clients")
    await wait_for_fixture("ready")
    trigger = page.get_by_test_id("software-preview-open")
    search = page.get_by_test_id("software-preview-search")
    posture = page.get_by_test_id("software-posture-open")
    status = page.get_by_test_id("software-posture-status")
    panel = page.locator(".software-preview")
    async def render(**options):
        await page.evaluate("options => softwareFixture.render(options)", options)
        await page.evaluate("() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))")

    for options in ({}, {"supported": "true"}, {"supported": True, "sessionRevision": "fixture-login"}, {"supported": True, "role": "viewer"},
                    {"supported": True, "organization": False}, {"supported": True, "sessionRevision": ""}):
        await render(**options)
        await expect(trigger).to_have_count(0)
    assert not requests

    async def open_inventory():
        await trigger.click()
        await search.click()
        await expect(panel.get_by_text("미보고" if korean else "Unreported", exact=True)).to_be_visible()
        await expect(panel.get_by_text("보고 거절" if korean else "Report rejected", exact=True)).to_be_visible()

    async def select_patch():
        await panel.get_by_role("button", name=f"{'기기 상세' if korean else 'Device details'} {DEVICE}", exact=True).click()
        await panel.get_by_role("combobox", name="패치 확인 제품" if korean else "Patch product", exact=True).select_option(PRODUCT)

    await render(supported=True)
    await expect(panel).to_have_attribute("lang", "ko" if korean else "en")
    assert not requests
    await open_inventory()
    await select_patch()
    await posture.click()
    await expect(status).to_contain_text("준수 · 승인된 버전" if korean else "Compliant · approved version")
    assert await page.evaluate("innerWidth === 320 && document.documentElement.scrollWidth === 320")
    await page.evaluate("softwareFixture.hold('posture')")
    await posture.click()
    await wait_for_fixture("isHeld")
    await expect(status).to_contain_text("확인 중" if korean else "Checking")
    await expect(status).not_to_contain_text("1.2.0")
    login = "b" * 32
    await render(supported=True, sessionRevision=login)
    await expect(search).to_have_count(0)
    await wait_for_fixture("isAborted")
    await page.evaluate("softwareFixture.release()")
    await expect(status).to_have_count(0)
    for options in ({"principalId": "test-next-member"}, {"organizationId": "test-next-company"},
                    {"scopeRevision": "test-next-scope"}, {"role": "viewer"}):
        await open_inventory()
        await render(supported=True, sessionRevision=login, **options)
        await expect(search).to_have_count(0)
        scope = options.get("scopeRevision", "test-scope")
        if options.get("role") == "viewer":
            await expect(trigger).to_have_count(0)
            await render(supported=True, sessionRevision=login)
    await open_inventory()
    await select_patch()
    deny = 403 if korean else 401
    await posture.click()
    await expect(panel).to_have_count(0)
    if deny == 401:
        await expect(page).to_have_url(ORIGIN + "/#/manage/login")
    assert not failures, failures


async def run():
    with TemporaryDirectory(prefix="rete-software-preview-") as directory:
        environment = {name: directory for name in ("HOME", "USERPROFILE", "TMPDIR")}
        environment["PATH"] = os.environ.get("PATH", os.defpath)
        process = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", BUNDLE, directory,
            cwd=CLIENT, env=environment, stdout=asyncio.subprocess.PIPE,
        )
        try:
            output, _ = await asyncio.wait_for(process.communicate(), 30)
        finally:
            if process.returncode is None:
                process.kill()
                await process.wait()
        if process.returncode or not output:
            raise RuntimeError("Could not bundle software preview fixture")
        assets = json.loads(output)
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(
                channel="chrome", headless=True, env=environment, timeout=TIMEOUT_MS,
                args=["--disable-background-networking", "--disable-component-update", "--disable-sync",
                      "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND",
                      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
            )
            try:
                for locale in ("ko-KR", "en-US"):
                    context = await browser.new_context(
                        locale=locale, service_workers="block", reduced_motion="reduce",
                        viewport={"width": 320, "height": 800},
                    )
                    try:
                        await asyncio.wait_for(exercise(context, assets, locale == "ko-KR"), 45)
                    finally:
                        await context.close()
            finally:
                await browser.close()


if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: PRD-525 synthetic software preview in isolated Chrome")
