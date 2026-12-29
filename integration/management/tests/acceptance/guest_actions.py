"""PRD-593 signed synthetic pointer acceptance through two routed Chrome instances."""

import asyncio
from contextlib import AsyncExitStack
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

from guest_view import denied_posts, frame, invite, private_state
from guest_view_harness import API, ORIGIN, RouteFixture, run_driver

ACTION_API = API + "/action"
HOST_API = API + "/approval"
KINDS = {"status", "basic-indicator", "device", "file", "shell"}
POST = """async ([path, body, revision]) => {
    const response = await fetch(path, {
        method: 'POST', credentials: 'omit',
        headers: {'Content-Type': 'application/json', 'X-Fixture-Revision': String(revision)},
        body: JSON.stringify(body)
    });
    if (response.status !== 200) throw Error('Unexpected fixture status ' + response.status);
    return response.json();
}"""


class ActionRoute(RouteFixture):
    async def pause(self):
        self.held.set()
        await asyncio.wait_for(self.release.wait(), 5)

    def document(self, url):
        result = super().document(url)
        if url == ORIGIN + "/guest" and self.role == "guest":
            result = result.replace('<div id="root">', '<meta name="guest-actions" content="synthetic"><div id="root">')
        return result

    async def fulfill(self, route):
        request = route.request
        if request.url not in {ACTION_API, HOST_API}:
            return await super().fulfill(route)
        assert request.method == "POST" and request.frame == request.frame.page.main_frame
        headers = await request.all_headers()
        assert not {"cookie", "authorization", "proxy-authorization"} & headers.keys()
        assert headers["content-type"] == "application/json"
        assert headers["origin"] == ORIGIN and request.frame.url == ORIGIN + "/guest"
        body = request.post_data_json
        assert type(body) is dict

        raw = headers.get("x-fixture-revision", "")
        expected = int(raw) if raw.isascii() and raw.isdecimal() and len(raw) <= 16 else None
        if request.url == HOST_API:
            assert set(body) == {"op"} and body["op"] in {"approve", "revoke", "expire"}
            if self.hold == body["op"]:
                await self.pause()
            changed = await self.driver.call("action-" + body["op"], role=self.role, expected=expected)
            if changed and self.driver.joined and self.driver.joined[1] == expected:
                page, revision = self.driver.joined
                await page.evaluate("""revision => window.dispatchEvent(
                    new CustomEvent('rete-guest-action-changed', {detail: revision}))""", revision)
            await route.fulfill(json=changed, headers={"Cache-Control": "no-store"})
            return

        assert self.role == "guest" and set(body) == {"kind", "sequence"}
        kind, sequence = body["kind"], body["sequence"]
        assert kind in KINDS and type(sequence) is int and 0 < sequence <= 2**53 - 1
        assert expected is not None
        tab = self.driver.tabs.get(request.frame.page)
        receipt = await self.driver.call("guest-action", role=self.role, tab=tab,
                                         kind=kind, sequence=sequence, expected=expected)
        await route.fulfill(json={"sequence": sequence, "receipt": receipt},
                            headers={"Cache-Control": "no-store", "X-Fixture-Revision": raw})

async def probe(page, kind, sequence, revision, reason):
    reply = await page.evaluate(POST, [ACTION_API, {"kind": kind, "sequence": sequence}, revision])
    assert reply == {"sequence": sequence, "receipt": {
        "action": kind, "decision": "deny", "reason": reason,
    }}

async def exercise(guest_browser, host_browser, driver, lang):
    options = dict(viewport={"width": 320, "height": 740}, service_workers="block")
    async with AsyncExitStack() as stack:
        guest = await guest_browser.new_context(locale="ko-KR" if lang == "ko" else "en-US", **options)
        stack.push_async_callback(guest.close)
        host = await host_browser.new_context(locale="en-US", **options)
        stack.push_async_callback(host.close)
        guest_route = ActionRoute(driver, "guest", lang)
        host_route = ActionRoute(driver, "operator", "en")
        for context, fixture in ((guest, guest_route), (host, host_route)):
            await fixture.install(context)
            context.on("page", lambda page, route=fixture: page.on("pageerror", route.page_error))
        page, other, operator = await guest.new_page(), await guest.new_page(), await host.new_page()
        await other.goto(ORIGIN + "/guest")
        await operator.goto(ORIGIN + "/guest")

        async def host_action(op, target=None):
            result = await operator.evaluate(POST, [HOST_API, {"op": op}, target or driver.joined[1]])
            assert result is (target is None)

        assert await driver.call("reset") is True
        await invite(driver, guest_route, page)
        await page.get_by_test_id("guest-join").click()
        await frame(page, guest_route, 1)
        revision = driver.joined[1]
        basic = page.get_by_test_id("guest-basic-indicator")
        pointer = page.get_by_test_id("guest-synthetic-pointer")
        await expect(basic.or_(pointer)).to_have_count(0)
        assert await page.evaluate(POST, [HOST_API, {"op": "approve"}, revision]) is False
        await probe(page, "basic-indicator", 1, revision, "approval-required")
        for kind, english, korean in (
            ("device", "cannot access host devices", "\ud638\uc2a4\ud2b8 \uc7a5\uce58"),
            ("file", "cannot read or transfer host files", "\ud638\uc2a4\ud2b8 \ud30c\uc77c"),
            ("shell", "cannot run host commands", "\ud638\uc2a4\ud2b8 \uba85\ub839"),
        ):
            await expect(page.get_by_test_id("guest-refusal-" + kind)).to_contain_text(
                korean if lang == "ko" else english
            )
        await host_action("approve")
        for kind in ("device", "file", "shell"):
            await probe(page, kind, 1, revision, "outside-web-grade")
        await denied_posts(other, "frame")
        await probe(other, "basic-indicator", 1, revision, "binding-stale")
        await basic.click()
        await expect(pointer).to_have_attribute("cx", "0.5")
        await expect(pointer).to_have_attribute("cy", "0.5")
        await host_action("expire")
        await expect(pointer).to_have_count(0)
        await expect(basic).to_have_count(0)
        await probe(page, "basic-indicator", 1, revision, "approval-required")

        await host_action("approve")
        await page.get_by_test_id("guest-refresh").click()
        await frame(page, guest_route, 2)
        await probe(page, "basic-indicator", 1, revision, "binding-stale")
        await expect(pointer).to_have_count(0)

        async def wait_for_reply():
            while not await page.evaluate("() => window.replyHeld === true"):
                await asyncio.sleep(0.005)

        for hold, operation in (("basic-indicator", "revoke"), ("status", "expire")):
            if hold == "status":
                await host_action("approve")
            await expect(basic).to_be_visible()
            await page.evaluate("kind => window.holdGuestReply(kind)", hold)
            await basic.click()
            await asyncio.wait_for(wait_for_reply(), timeout=5)
            await host_action(operation)
            assert await basic.count() == 0
            assert await page.evaluate("window.releaseGuestReply()")
            await expect(basic.or_(pointer)).to_have_count(0)
            await probe(page, "basic-indicator", 2, revision, "approval-required")

        await host_action("approve")
        await basic.click()
        await expect(pointer).to_be_visible()
        host_route.hold = "approve"
        delayed = asyncio.create_task(host_action("approve", revision))
        await asyncio.wait_for(host_route.held.wait(), 5)
        assert await driver.call("revoke") is True
        await expect(pointer).to_have_count(0)
        await invite(driver, guest_route, other)
        await other.get_by_test_id("guest-join").click()
        await frame(other, guest_route, 1)
        replacement = driver.joined[1]
        assert replacement != revision
        host_route.hold = False
        host_route.release.set()
        await delayed
        await probe(other, "basic-indicator", 1, revision, "binding-stale")
        await probe(other, "basic-indicator", 1, replacement, "approval-required")
        await host_action("approve")
        await host_action("revoke", revision)
        await probe(page, "basic-indicator", 1, replacement, "binding-stale")
        await other.get_by_test_id("guest-basic-indicator").click()
        await expect(other.get_by_test_id("guest-synthetic-pointer")).to_be_visible()
        await host_action("revoke")
        await expect(other.get_by_test_id("guest-synthetic-pointer")).to_have_count(0)
        await expect(other.get_by_test_id("guest-view")).to_be_visible()
        for target, context in ((page, guest), (other, guest), (operator, host)):
            await private_state(target, context)
        assert not guest_route.errors and not host_route.errors, guest_route.errors + host_route.errors

async def run():
    if not __debug__:
        raise RuntimeError("guest-actions acceptance requires Python assertions")
    with TemporaryDirectory(prefix="rete-guest-actions-") as cache:
        async with run_driver(cache) as driver, async_playwright() as playwright, AsyncExitStack() as stack:
            options = dict(channel="chrome", headless=True, timeout=10_000, args=[
                "--no-proxy-server", "--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND"])
            guest = await playwright.chromium.launch(**options)
            stack.push_async_callback(guest.close)
            host = await playwright.chromium.launch(**options)
            stack.push_async_callback(host.close)
            for lang in ("en", "ko"):
                await asyncio.wait_for(exercise(guest, host, driver, lang), 60)


if __name__ == "__main__":
    asyncio.run(run())
