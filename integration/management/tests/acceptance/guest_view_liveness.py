"""Private guest broker lifecycle and delayed presentation checks."""

import asyncio
from uuid import uuid4

from playwright.async_api import expect


class Broker:
    def __init__(self):
        self.joined = None
        self.disconnected = asyncio.Event()
        self.closing = set()

    def observe(self, op, args, value):
        if op == "request":
            status = value["dto"]["status"]
            if status == "joined":
                page = next(page for page, tab in self.tabs.items() if tab == args["tab"])
                self.joined = page, value["revision"]
                self.disconnected.clear()
                if page.is_closed():
                    self.close_page(page)
            elif status == "left":
                self.joined = None
        elif op == "disconnect" and value:
            self.joined = None
            self.disconnected.set()
        elif op in ("revoke", "block", "reset") and value:
            previous, self.joined = self.joined, None
            return previous

    async def invalidate(self, page, revision):
        if not page.is_closed():
            await page.evaluate("""revision => window.dispatchEvent(
                new CustomEvent("rete-guest-invalidated", {detail: revision}))""", revision)

    async def connect(self, context):
        async def hidden(source, revision):
            page = source["page"]
            if (source["frame"] != page.main_frame or type(revision) is not int
                    or self.joined != (page, revision)):
                return False
            return await self.disconnect(page, revision)

        await context.expose_binding("reteGuestDisconnect", hidden)
        context.on("page", lambda page: page.once("close", lambda _: self.close_page(page)))

    def close_page(self, page):
        if self.joined and self.joined[0] == page:
            task = asyncio.create_task(self.disconnect(*self.joined))
            self.closing.add(task)
            task.add_done_callback(self.closing.discard)

    async def disconnect(self, page, revision):
        return await self.call("disconnect", role="guest", tab=self.tabs[page], expected=revision)


async def exercise_liveness(context, driver, fixture, invite, frame, no_pixels, denied_posts):
    assert await driver.call("reset") is True
    page = await context.new_page()
    await invite(driver, fixture, page)
    await page.get_by_test_id("guest-join").click()
    await frame(page, fixture, 1)
    _, old = driver.joined
    tab = driver.tabs[page]
    assert await driver.call("revoke") is True
    await invite(driver, fixture, page)
    await page.get_by_test_id("guest-join").click()
    await frame(page, fixture, 1)
    assert driver.tabs[page] == tab and driver.joined[1] != old
    for action in ("frame", "leave"):
        assert await page.evaluate("""async ([action, revision]) => {
            const response = await fetch("/api/guest-view", {
                method: "POST", credentials: "omit", body: JSON.stringify({action}),
                headers: {"Content-Type": "application/json", "X-Fixture-Revision": String(revision)}
            });
            return await response.json();
        }""", [action, old]) == {"status": "denied"}
    assert await driver.call("current", role="guest", tab=tab, expected=old,
                             sequence=0, challenge=str(uuid4())) is False
    await page.get_by_test_id("guest-refresh").click()
    await frame(page, fixture, 2)
    await page.get_by_test_id("guest-leave").click()
    await expect(page.get_by_role("status")).to_be_visible()
    assert fixture.events[-1][2] == {"status": "left"}
    await page.close()

    for action in ("held", "pagehide", "close", "stall"):
        assert await driver.call("reset") is True
        page = await context.new_page()
        await invite(driver, fixture, page)
        # Hold an already valid answer in the renderer. Suppress subsequent polls
        # so they cannot supply an independent denial before the push arrives.
        await page.evaluate("""() => {
            const current = window.reteGuestCurrent;
            let release;
            const gate = new Promise(resolve => { release = resolve; });
            window.releaseAnswer = release;
            window.reteGuestCurrent = async (...args) => {
                if (window.stall) return new Promise(() => {});
                const answer = await current(...args);
                if (args[1] === 2 && answer === args[2]) {
                    window.stall = true;
                    document.documentElement.dataset.answer = "held";
                    await gate;
                    document.documentElement.dataset.answer = "delivered";
                }
                return answer;
            };
        }""")
        await page.get_by_test_id("guest-join").click()
        await frame(page, fixture, 1)
        # Probe the host's original observer even after the renderer is gone.
        joined_page, revision = driver.joined
        assert joined_page == page
        probe = dict(role="guest", tab=driver.tabs[page], expected=revision, sequence=0)
        challenge = str(uuid4())
        assert await driver.call("current", **probe, challenge=challenge) == challenge
        if action == "held":
            await page.get_by_test_id("guest-refresh").click()
            root = page.locator("html")
            await expect(root).to_have_attribute("data-answer", "held", timeout=500)
            await page.evaluate("""() => {
                window.latePixels = false;
                new MutationObserver(records => {
                    for (const r of records) for (const n of r.addedNodes)
                        if (n.matches?.("svg") || n.querySelector?.("svg")) window.latePixels = true;
                }).observe(document.querySelector("#root"), {subtree:true, childList:true});
            }""")
            assert await driver.call("revoke") is True
            assert await page.evaluate("""() => !!document.querySelector('[data-testid="guest-denied"]')
                && !document.querySelector("#root svg") && document.documentElement.dataset.answer === 'held'""")
            assert await driver.call("current", **probe, challenge=str(uuid4())) is False
            await page.evaluate("window.releaseAnswer()")
            await expect(root).to_have_attribute("data-answer", "delivered", timeout=1000)
            await page.evaluate("() => new Promise(resolve => requestAnimationFrame(() => resolve()))")
            assert not await page.evaluate("window.latePixels")
            await no_pixels(page, denied_lang=fixture.lang)
            await denied_posts(page, "frame")
        elif action == "stall":
            await page.evaluate("window.stall = true")
            await no_pixels(page, denied_lang=fixture.lang)
            await asyncio.sleep(2.1)
            await denied_posts(page, "frame")
        else:
            if action == "close":
                await page.close()
            else:
                await page.evaluate("window.dispatchEvent(new Event('pagehide'))")
                await no_pixels(page, denied_lang=fixture.lang)
            await asyncio.wait_for(driver.disconnected.wait(), 1)
            assert await driver.call("current", **probe, challenge=str(uuid4())) is False
            if action == "pagehide":
                await denied_posts(page, "frame")
        if not page.is_closed():
            await page.close()
