"""Check the actual management shell with intercepted same-origin support responses."""
import asyncio
import json
import os
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

from check_patch_posture import CLIENT, TIMEOUT_MS, VITE_BUNDLE

ORIGIN = "https://support-preview.invalid"
LIST = "/api/management/support-list"
STOP = "/api/management/support-stop"
BUNDLE = VITE_BUNDLE.replace("patch-posture.js", "support-dashboard.js").replace(
    "Missing patch posture", "Missing support dashboard"
).replace('  oxc:', '  define: { __RETE_MANAGEMENT_PREVIEW__: "false" },\n  oxc:')
LOGIN = "a" * 32
ROWS = [
    dict(id="fixture-" + transport, siteId="test-site", transport=transport, state="active",
         canStop=True, revision=f"{index}2345678-1234-1234-1234-123456789abc")
    for index, transport in enumerate(("direct", "relay"), 1)
]


async def exercise(context, assets):
    calls, errors = [], []
    login, scope, denied = LOGIN, "test-scope", False
    await context.add_cookies([dict(name="test_login", value="fixture", url=ORIGIN)])

    async def restrict(route):
        request = route.request
        path = request.url.removeprefix(ORIGIN)
        if request.method == "GET" and path in assets:
            await route.fulfill(**assets[path])
            return
        try:
            assert request.method == "POST" and path in (LIST, STOP)
            headers = await request.all_headers()
            assert headers["origin"] == ORIGIN and "authorization" not in headers
            assert headers["cookie"] == "test_login=fixture"
            assert headers["x-rete-session-revision"] == login and headers["x-rete-scope-revision"] == scope
            body = request.post_data_json
            assert body == ({} if path == LIST else {key: ROWS[1][key] for key in ("id", "revision")})
            calls.append(path)
        except (AssertionError, KeyError) as error:
            errors.append(f"Unexpected support request: {request.url} {error}")
            await route.abort()
            return
        if denied:
            await route.fulfill(status=403, json={"code": "forbidden"})
            return
        rows = ROWS if path == LIST else [ROWS[0], dict(
            ROWS[1], canStop=False, state="pending", reason="awaiting-host",
            cleanup=dict(input="pending", transfer="pending", grant="pending"),
        )]
        await route.fulfill(json=dict(scopeRevision=scope, items=rows))

    async def reject_socket(socket):
        errors.append("Unexpected WebSocket")
        await socket.close()

    await context.route("**/*", restrict)
    await context.route_web_socket("**/*", reject_socket)
    context.set_default_timeout(TIMEOUT_MS)
    page = await context.new_page()
    page.on("pageerror", lambda error: errors.append(str(error)))
    await page.goto(ORIGIN + "/#/manage/clients")
    await page.wait_for_function("!!window.supportFixture")
    dashboard = page.get_by_test_id("support-dashboard")
    read = dashboard.get_by_test_id("support-list")
    rows = dashboard.get_by_test_id("termination-session")

    async def render(**options):
        await page.evaluate("options => window.supportFixture.render(options)", options)

    await expect(dashboard).to_have_count(0)
    await render(supported=True)
    await read.click()
    await expect(rows).to_have_count(2)
    await rows.nth(1).get_by_test_id("support-stop").click()
    await expect(rows.nth(1).get_by_test_id("support-stop-confirm")).to_be_visible()
    assert calls == [LIST]
    await rows.nth(1).get_by_test_id("support-stop-confirm").click()
    await expect(rows.nth(1).locator("strong")).to_have_text("대기")
    assert calls == [LIST, STOP]
    assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth")

    for replacement in ({"sessionRevision": "b" * 32}, {"scopeRevision": "next-scope"}, {"role": "viewer"}):
        await page.evaluate("window.supportFixture.hold('list')")
        await read.click()
        await page.wait_for_function("window.supportFixture.isHeld()")
        await render(supported=True, **replacement)
        await page.wait_for_function("window.supportFixture.isAborted()")
        await page.evaluate("window.supportFixture.release()")
        await expect(rows).to_have_count(0)
        if replacement.get("role") == "viewer":
            await expect(dashboard).to_have_count(0)
        await render(supported=True)
        await expect(read).to_be_enabled()

    denied = True
    await read.click()
    await expect(dashboard.get_by_role("alert")).to_be_visible()
    await expect(rows).to_have_count(0)
    await expect(read).to_be_disabled()
    assert not errors, errors


async def run():
    with TemporaryDirectory(prefix="rete-support-dashboard-") as directory:
        environment = {key: directory for key in ("HOME", "USERPROFILE", "TMPDIR")}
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
        assert process.returncode == 0 and output, "Could not bundle support dashboard fixture"
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(
                channel="chrome", headless=True, env=environment, timeout=TIMEOUT_MS,
                args=["--disable-background-networking", "--disable-component-update", "--disable-sync",
                      "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND"],
            )
            try:
                context = await browser.new_context(service_workers="block", viewport={"width": 320, "height": 800})
                await asyncio.wait_for(exercise(context, json.loads(output)), 45)
            finally:
                await browser.close()


if __name__ == "__main__":
    asyncio.run(run())
    print("PASS PRD-594 isolated support dashboard")
