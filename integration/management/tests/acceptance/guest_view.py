"""PRD-535 synthetic guest-view acceptance in two isolated Chrome instances."""

import asyncio
from contextlib import AsyncExitStack
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

from guest_view_liveness import exercise_liveness
from guest_view_harness import API, DENIED, ORIGIN, RouteFixture, run_driver

JOIN = {"en": "Join as web guest", "ko": "\uc6f9 \uac8c\uc2a4\ud2b8\ub85c \ucc38\uc5ec"}
REFRESH = {"en": "Refresh view", "ko": "\ud654\uba74 \uc0c8\ub85c\uace0\uce68"}
LEAVE = {"en": "Leave room", "ko": "\ub8f8 \ub098\uac00\uae30"}
LEFT = {"en": "Guest left", "ko": "\ub8f8\uc5d0\uc11c \ub098\uac14\uc2b5\ub2c8\ub2e4"}
DENIED_LABEL = {"en": "Guest view unavailable", "ko": "\uac8c\uc2a4\ud2b8 \ud654\uba74\uc744 \ubcfc \uc218 \uc5c6\uc2b5\ub2c8\ub2e4"}
FRAME_LABEL = {"en": "Synthetic frame", "ko": "\ud569\uc131 \ud504\ub808\uc784"}
POST = """async ({url, action}) => {
    const reply = await fetch(url, {method: 'POST', credentials: 'omit',
        headers: {'Content-Type': 'application/json'}, body: JSON.stringify({action})});
    return [reply.status, await reply.json()];
}"""

async def denied_posts(page, *actions):
    for action in actions:
        assert await page.evaluate(POST, {"url": API, "action": action}) == [200, DENIED]

async def frame(page, fixture, sequence):
    view = page.get_by_test_id("guest-view")
    await expect(view.and_(page.get_by_role("img"))).to_be_visible()
    await expect(view).to_have_accessible_name(FRAME_LABEL[fixture.lang])
    await expect(view).to_have_attribute("data-sequence", str(sequence))
    assert await view.evaluate("(node) => node.localName === 'svg'")
    dto = fixture.events[-1][2]
    assert dto["sequence"] == sequence
    await expect(view).to_have_attribute("viewBox", "0 0 6 4")
    tile = view.locator("rect")
    await expect(tile).to_have_count(1)
    for key, value in {"x": dto["column"], "y": dto["row"], "width": 1, "height": 1}.items():
        await expect(tile).to_have_attribute(key, str(value))
    return dto["column"], dto["row"]

async def no_pixels(page, *, denied_lang=None):
    await expect(page.get_by_test_id("guest-view")).to_have_count(0)
    await expect(page.locator("#root canvas, #root svg")).to_have_count(0)
    if denied_lang is not None:
        status = page.get_by_test_id("guest-denied").and_(page.get_by_role("status"))
        await expect(status).to_be_visible()
        await expect(status).to_have_text(DENIED_LABEL[denied_lang])
        for control in ("guest-refresh", "guest-leave"):
            await expect(page.get_by_test_id(control)).to_be_hidden()

async def private_state(page, context):
    assert page.url in {ORIGIN + "/", ORIGIN + "/guest"}
    assert await context.cookies() == []
    assert await context.storage_state(indexed_db=True) == {"cookies": [], "origins": []}
    assert await page.evaluate("""async () =>
        sessionStorage.length === 0 && localStorage.length === 0 &&
        (await navigator.serviceWorker.getRegistrations()).length === 0 &&
        (await caches.keys()).length === 0""")
    assert not await page.locator("#root input, #root textarea, #root [contenteditable]").count()

async def invite(driver, fixture, page):
    fixture.invited = await driver.call("issue", tab=driver.tabs.setdefault(page, len(driver.tabs) + 1))
    assert type(fixture.invited) is int and fixture.invited > 0
    await page.goto(ORIGIN + "/")
    link = page.get_by_role("link", name="Open guest view")
    await expect(link).to_have_attribute("href", "/guest")
    await link.click()
    await expect(page).to_have_url(ORIGIN + "/guest")
    await no_pixels(page)

async def layout(page, lang):
    await expect(page.locator("html")).to_have_attribute("lang", lang)
    assert await page.evaluate("""() => innerWidth === 320 &&
        document.documentElement.scrollWidth === 320 &&
        [...document.querySelectorAll('#root button, #root [data-testid="guest-view"]')]
            .every(node => node.getBoundingClientRect().left >= 0 &&
                node.getBoundingClientRect().right <= 320)""")
    assert await page.locator("#root .rete-ms").evaluate("""node =>
        Boolean(getComputedStyle(node).getPropertyValue('--klic-component-button-background-default').trim())""")

async def late_frame(driver, fixture, page):
    # Keep the transport alive for one request so the stale success reaches JS after server revocation.
    await page.evaluate("""() => {
        let delivered;
        window.lateGuestDelivery = new Promise(resolve => { delivered = resolve; });
        const fetchOriginal = window.fetch;
        window.fetch = async (url, options) => {
            window.fetch = fetchOriginal;
            const reply = await fetchOriginal(url, {...options, signal: undefined});
            delivered(reply.status);
            return reply;
        };
    }""")
    fixture.hold = True
    await page.get_by_test_id("guest-refresh").click()
    await asyncio.wait_for(fixture.held.wait(), 5)
    await no_pixels(page)
    await page.evaluate("""() => {
        window.latePixels = false;
        new MutationObserver(records => {
            if (records.some(r => [...r.addedNodes].some(n => n.matches?.('svg') || n.querySelector?.('svg'))))
                window.latePixels = true;
        }).observe(document.querySelector('#root'), {childList:true, subtree:true});
    }""")
    try:
        assert fixture.events[-1][2]["status"] == "frame"
        assert await driver.call("revoke") is True
    finally:
        fixture.release.set()
    await asyncio.wait_for(fixture.delivered.wait(), 5)
    assert await asyncio.wait_for(page.evaluate("() => window.lateGuestDelivery"), 5) == 200
    await page.evaluate("() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))")
    await no_pixels(page, denied_lang=fixture.lang)
    assert not await page.evaluate("window.latePixels")

async def exercise(browser, host_browser, driver, lang):
    options = dict(viewport={"width": 320, "height": 740}, service_workers="block")
    operator = await host_browser.new_context(locale="en-US", **options)
    guest = await browser.new_context(locale={"en": "en-US", "ko": "ko-KR"}[lang], **options)
    host_route = RouteFixture(driver, "operator", "en")
    guest_route = RouteFixture(driver, "guest", lang)
    try:
        for context, fixture in ((operator, host_route), (guest, guest_route)):
            await fixture.install(context)
            context.on("page", lambda page, route=fixture: page.on("pageerror", route.page_error))
        host, page, other = await operator.new_page(), await guest.new_page(), await guest.new_page()
        await host.goto(ORIGIN + "/guest")
        await other.goto(ORIGIN + "/guest")
        await denied_posts(other, "join", "frame")
        assert await driver.call("reset") is True
        await invite(driver, guest_route, page)
        await denied_posts(host, "join", "frame", "leave")
        await expect(page.get_by_test_id("guest-join").and_(page.get_by_role("button"))).to_have_text(JOIN[lang])
        await layout(page, lang)
        start = len(guest_route.events)
        await page.get_by_test_id("guest-join").click()
        first = await frame(page, guest_route, 1)
        assert [event[1] for event in guest_route.events[start:]] == ["join", "frame"]
        for control, labels in (("guest-refresh", REFRESH), ("guest-leave", LEAVE)):
            await expect(page.get_by_test_id(control).and_(page.get_by_role("button"))).to_have_text(labels[lang])
        assert await page.locator("#root button").evaluate_all(
            "nodes => nodes.map(node => node.dataset.testid).sort()"
        ) == ["guest-leave", "guest-refresh"]
        await layout(page, lang)
        await denied_posts(page, "input", "device", "terminal", "join")
        await denied_posts(other, "join", "frame", "leave")
        await denied_posts(host, "frame")
        await page.get_by_test_id("guest-refresh").click()
        assert await frame(page, guest_route, 2) != first
        await page.get_by_test_id("guest-leave").click()
        await expect(page.get_by_role("status")).to_have_text(LEFT[lang])
        await no_pixels(page)
        assert guest_route.events[-1][1:] == ("leave", {"status": "left"})
        await denied_posts(page, "join", "frame", "leave")
        for op in ("revoke", "block", "expire"):
            assert await driver.call("reset") is True
            await invite(driver, guest_route, page)
            if op == "expire":
                assert await driver.call(op) is True
                await page.get_by_test_id("guest-join").click()
            else:
                await page.get_by_test_id("guest-join").click()
                await frame(page, guest_route, 1)
                assert await driver.call(op) is True
            await no_pixels(page, denied_lang=lang)
            await denied_posts(page, "frame", "input")

        assert await driver.call("reset") is True
        await invite(driver, guest_route, page)
        await page.get_by_test_id("guest-join").click()
        await frame(page, guest_route, 1)
        await late_frame(driver, guest_route, page)
        for check_page, context in ((host, operator), (page, guest), (other, guest)):
            await private_state(check_page, context)
        await exercise_liveness(guest, driver, guest_route, invite, frame, no_pixels, denied_posts)
        assert not host_route.errors and not guest_route.errors, host_route.errors + guest_route.errors
    finally:
        guest_route.release.set()
        await guest.close()
        await operator.close()

async def run():
    if not __debug__:
        raise RuntimeError("guest-view acceptance requires Python assertions")
    with TemporaryDirectory(prefix="rete-guest-view-") as cache:
        async with run_driver(cache) as driver, async_playwright() as playwright, AsyncExitStack() as stack:
            options = dict(channel="chrome", headless=True, timeout=10_000, args=[
                "--no-proxy-server", "--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND"])
            browser = await playwright.chromium.launch(**options)
            stack.push_async_callback(browser.close)
            host_browser = await playwright.chromium.launch(**options)
            stack.push_async_callback(host_browser.close)
            for lang in ("en", "ko"):
                await asyncio.wait_for(exercise(browser, host_browser, driver, lang), 60)

if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: PRD-535 guest view, isolated Chrome instances, EN/KO at 320px")
