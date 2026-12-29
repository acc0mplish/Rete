"""Exercise the live rollout preview with synthetic reads in isolated Chrome."""

import asyncio
import os
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit

from check_color_mode import SERVER
from check_monitor_reconnect import CLIENT_ROOT, STEP_TIMEOUT_MS, stop_vite, vite_origin

DEVICE_IDS = ["fixture-recovered", "fixture-replaced", "fixture-space"]
ASSET_PREFIXES = ("/src/", "/management/", "/node_modules/", "/@fs/", "/@id/", "/@vite/")
VITE_STYLE_CLIENT = """
const styles = new Map();

export function createHotContext() {
    return { accept() {}, prune() {}, dispose() {}, on() {}, off() {}, invalidate() {}, data: {} };
}

export function updateStyle(id, css) {
    let style = styles.get(id);
    if (!style) {
        style = document.createElement('style');
        style.setAttribute('data-vite-dev-id', id);
        document.head.appendChild(style);
        styles.set(id, style);
    }
    style.textContent = css;
}

export function removeStyle(id) {
    styles.get(id)?.remove();
    styles.delete(id);
}
"""


async def exercise(page, expect):
    test_id = page.get_by_test_id
    toggle = test_id("rollout-toggle")
    recheck = test_id("rollout-recheck")
    readiness = test_id("install-readiness")
    exclusions = test_id("rollout-exclusions")
    summary = test_id("rollout-summary")
    rows = test_id("rollout-row")

    async def evidence():
        return await page.evaluate("() => fixture.evidence()")

    async def settle(index, outcome):
        await page.evaluate("([index, outcome]) => fixture.settle(index, outcome)", [index, outcome])

    async def narrow():
        assert await page.evaluate("""() => innerWidth === 320 &&
            document.documentElement.scrollWidth <= innerWidth &&
            [...document.querySelectorAll('.rm-rollout-panel, .rm-install-readiness, .rm-rollout-exclusions')]
                .every(node => node.scrollWidth <= node.clientWidth)""")

    await page.evaluate("""async () => {
        window.fixture = await import('/tests/browser/install-readiness.js');
        await fixture.render();
    }""")
    await toggle.click()
    await expect(recheck).to_be_enabled()
    await expect(readiness.get_by_test_id("install-readiness-row")).to_have_count(3)
    await expect(rows).to_have_count(3)
    baseline_summary = await summary.inner_text()
    baseline_rows = await rows.all_inner_texts()
    baseline_readiness = await readiness.inner_text()
    await narrow()

    await recheck.click()
    await expect(recheck).to_be_disabled()
    await expect(readiness).to_have_text(baseline_readiness, use_inner_text=True)
    await settle(0, "ready")
    await expect(recheck).to_be_enabled()
    assert await readiness.inner_text() != baseline_readiness
    assert await readiness.locator("time").get_attribute("datetime") == "2026-12-27T00:32:00.000Z"
    assert await readiness.get_by_test_id("install-readiness-row").evaluate_all(
        "(rows) => rows.map(row => row.dataset.deviceId)"
    ) == DEVICE_IDS
    recovered = readiness.locator('[data-device-id="fixture-recovered"]')
    await expect(recovered.locator("dd").last).to_have_text("후보 조건 충족")
    space = readiness.locator('[data-device-id="fixture-space"]')
    await expect(space.get_by_text("공간 부족", exact=True)).to_be_visible()
    replaced = readiness.locator('[data-device-id="fixture-replaced"]')
    assert await replaced.locator("dd").all_inner_texts() == [
        "fixture-replaced", "1", "같은 등록 세대의 보고 확인 불가",
    ]
    await expect(replaced.locator("ol")).to_have_count(0)
    await expect(exclusions.get_by_test_id("rollout-exclusions-row")).to_have_count(3)
    for category, device_id in zip(("candidate", "generation", "different"), DEVICE_IDS):
        await test_id("rollout-exclusions-filter").select_option(category)
        outcome = test_id("rollout-exclusions-row")
        await expect(outcome).to_have_count(1)
        await expect(outcome).to_have_attribute("data-device-id", device_id)
    await test_id("rollout-exclusions-filter").select_option("all")
    await expect(test_id("rollout-group")).to_have_count(0)
    await expect(test_id("rollout-followup")).to_have_count(0)
    assert await summary.inner_text() == baseline_summary
    assert await rows.all_inner_texts() == baseline_rows
    await test_id("rollout-filter").select_option("pilot")
    await expect(rows).to_have_count(0)
    await narrow()

    for index, outcome in enumerate(("denied", "older", "newer"), start=1):
        await recheck.click()
        await settle(index, outcome)
        await expect(recheck).to_be_enabled()
        await expect(replaced.locator("dd").last).to_have_text("같은 등록 세대의 보고 확인 불가")
        await expect(exclusions.locator('[data-device-id="fixture-replaced"]')).to_have_count(0)
        candidate = exclusions.locator('[data-device-id="fixture-recovered"]')
        if outcome == "denied":
            await expect(recovered).to_contain_text("화면 기록과 입력 제어 권한")
        elif outcome == "older":
            await expect(recovered.locator("dd").last).to_have_text("같은 등록 세대의 보고 확인 불가")
            await expect(candidate).to_have_count(0)
            await expect(readiness).not_to_contain_text("후보 조건 충족")
        else:
            await expect(recovered.locator("dd").last).to_have_text("후보 조건 충족")
            await expect(candidate.locator("dd").last).to_have_text("후보 조건 충족")
        assert await summary.inner_text() == baseline_summary
        await expect(test_id("rollout-group")).to_have_count(0)
        await narrow()

    await recheck.click()
    await expect(recheck).to_be_disabled()
    await toggle.click()
    assert (await evidence())["reads"][4]["aborted"]
    await toggle.click()
    async def expect_invalidated():
        await expect(readiness.get_by_test_id("install-readiness-row")).to_have_count(3)
        await expect(readiness.get_by_text("같은 등록 세대의 보고 확인 불가", exact=True)).to_have_count(3)
        await expect(readiness.locator("ol")).to_have_count(0)

    await expect_invalidated()
    await recheck.click()
    await settle(4, "ready")
    await expect(recheck).to_be_disabled()
    await expect(exclusions).to_have_count(0)
    await expect_invalidated()

    await settle(5, "failed")
    await expect(page.get_by_role("alert")).to_be_visible()
    await expect(recheck).to_be_enabled()
    await expect(exclusions).to_have_count(0)
    await expect_invalidated()
    assert (await evidence())["stale"] == 0
    await narrow()

    await recheck.click()
    await settle(6, "stale")
    await expect(toggle).to_have_count(0)
    await expect(readiness).to_have_count(0)
    assert await evidence() == {
        "reads": [
            {
                "body": {"targets": [
                    {"id": device_id, "editVersion": str(index + 1) * 64}
                    for index, device_id in enumerate(DEVICE_IDS)
                ]},
                "scopeRevision": "fixture-scope",
                "includeVersionEvidence": True,
                "staleOnIdentityMismatch": True,
                "aborted": aborted,
            }
            for aborted in (False, False, False, False, True, False, False)
        ],
        "unexpected": [], "stale": 1,
        "changed": False,
    }
    await page.evaluate("() => fixture.checkReopenedHistory()")


async def check(browser, origin, expect):
    context = await browser.new_context(viewport={"width": 320, "height": 740}, service_workers="block")
    blocked = []

    async def route_http(route):
        request = route.request
        url = urlsplit(request.url)
        if f"{url.scheme}://{url.netloc}" == origin and request.method == "GET":
            if url.path == "/" and request.is_navigation_request():
                await route.fulfill(
                    content_type="text/html",
                    headers={"Content-Security-Policy": "connect-src 'none'"},
                    body='<!doctype html><meta charset="utf-8"><main id="root" class="rete-ms"></main>',
                )
                return
            if url.path == "/@vite/client" and request.resource_type == "script":
                await route.fulfill(content_type="text/javascript", body=VITE_STYLE_CLIENT)
                return
            if request.resource_type in {"script", "stylesheet", "font", "image"} and (
                url.path == "/tests/browser/install-readiness.js" or url.path.startswith(ASSET_PREFIXES)
            ):
                await route.continue_()
                return
            if url.path == "/favicon.ico" and request.resource_type == "other":
                await route.fulfill(status=204)
                return
        blocked.append((request.method, request.url))
        await route.abort()

    async def close_socket(socket):
        blocked.append(("WebSocket", socket.url))
        await socket.close()

    try:
        context.set_default_timeout(STEP_TIMEOUT_MS)
        await context.route("**/*", route_http)
        await context.route_web_socket("**/*", close_socket)
        page = await context.new_page()
        page.on("pageerror", lambda error: blocked.append(("page error", str(error))))
        await page.add_init_script("""window.blockedConnections = [];
            document.addEventListener('securitypolicyviolation', event => {
                if (event.effectiveDirective === 'connect-src') window.blockedConnections.push(event.blockedURI);
            });""")
        await page.goto(origin)
        await exercise(page, expect)
        assert not blocked, blocked
        assert await page.evaluate("() => window.blockedConnections") == []
    finally:
        await context.close()


async def run():
    from playwright.async_api import async_playwright, expect

    with TemporaryDirectory(prefix="rete-install-readiness-") as cache:
        process = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", SERVER, cache,
            cwd=CLIENT_ROOT, env={"PATH": os.environ.get("PATH", os.defpath), "HOME": cache},
            stdout=asyncio.subprocess.PIPE,
        )
        try:
            origin = await asyncio.wait_for(vite_origin(process), timeout=20)
            async with async_playwright() as playwright:
                browser = await playwright.chromium.launch(
                    channel="chrome", headless=True, timeout=STEP_TIMEOUT_MS,
                    args=["--no-proxy-server", "--disable-background-networking",
                          "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
                )
                try:
                    await asyncio.wait_for(check(browser, origin, expect), timeout=90)
                finally:
                    await browser.close()
        finally:
            await stop_vite(process)


if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: install readiness at 320px")
