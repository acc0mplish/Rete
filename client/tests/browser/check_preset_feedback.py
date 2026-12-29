"""Check preset evidence and real session restore with isolated synthetic input."""

import asyncio
import os
from datetime import datetime, timezone
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit

from check_monitor_reconnect import CLIENT_ROOT, STEP_TIMEOUT_MS, stop_vite, vite_origin
from check_viewer_fit import LOCAL_VITE


async def check_language(page, language, expect):
    manual = (await page.evaluate(
        """async (lang) => {
            window.fixture = await import('/tests/browser/preset-feedback.js');
            return window.fixture.setup(lang);
        }""", language
    ))["current"]
    def button(name):
        return page.get_by_test_id(f"quality-preset-{name}")

    feedback = button("feedback")

    async def inspect():
        return await page.evaluate("() => window.fixture.inspect()")

    async def report(rtt, direct=True, update="both", interval=None):
        # Give the next full interval a start strictly after a settings fence.
        await page.clock.fast_forward(1001)
        args = [rtt, direct, update]
        if interval is not None:
            args.append(interval)
        await page.evaluate("args => window.fixture.report(...args)", args)

    async def state(value):
        await expect(feedback).to_have_attribute("data-state", value)

    for name in ("document", "balanced", "saver"):
        previous = await inspect()
        await button(name).click()
        await expect(button(name)).not_to_have_attribute("aria-current", "true")
        await state("unavailable")
        assert await inspect() == previous
        await button("apply").click()
        await expect(button(name)).to_have_attribute("aria-current", "true")
        applied = await inspect()
        assert applied["baseline"] == manual
        assert applied["current"]["codec"] == manual["codec"]
        assert len(applied["writes"]) == len(previous["writes"]) + 1

        for rtt in (25, 26, 24):
            await report(rtt)
        await state("unknown")
        for _ in range(2):
            for rtt in (100, 102, 104):
                await report(rtt)
            await state("congested")
            await expect(feedback).to_contain_text("혼잡 가능성" if language == "ko" else "may indicate congestion")
            await expect(button(name)).to_have_attribute("aria-current", "true")
            for rtt in (24, 25, 26):
                await report(rtt)
            await state("recovered")
            await expect(feedback).to_contain_text("이전 수준" if language == "ko" else "earlier level")
        assert await inspect() == applied
        await page.clock.fast_forward(4000)
        await state("unavailable")

    comparison = page.get_by_test_id("quality-comparison")
    await report(25, update="legacy")
    await state("unavailable")
    await expect(comparison).not_to_contain_text("850 kbps")
    for rtt in (25, 25, 25, 100):
        await report(rtt)
    for update in ("rate", "frozen", "rate"):
        await report(100, update=update)
        await state("unknown")
    for update in ("frozen", "rate"):
        await report(100, update=update)
        await state("unavailable")
        await expect(comparison).to_contain_text("850 kbps")
    for update in ("pong", "frozen", "frozen"):
        await report(25, update=update, interval={"kbps": 900})
        await expect(comparison).to_contain_text("850 kbps")
        await expect(comparison).not_to_contain_text("900 kbps")
    await report(25, update="pong")
    await state("unknown")
    await expect(comparison).not_to_contain_text("850 kbps")
    for rtt in (25, 25, 25, 100, 100, 100):
        await report(rtt, update="pong")
    await state("congested")
    await expect(comparison).not_to_contain_text("850 kbps")
    for _ in range(3):
        await report(25)
    await state("recovered")
    await report(25, direct=False, update="frozen")
    await state("unavailable")
    await expect(comparison).not_to_contain_text("850 kbps")
    for invalid in ({"missingFence": True}, {"fps": -1}, {"skipSequence": True}, {"kbps": -1}):
        await report(25, direct=False, update="rate")
        await expect(comparison).to_contain_text("850 kbps")
        await report(25, direct=False, update="rate", interval=invalid)
        await expect(comparison).not_to_contain_text("850 kbps")
        await report(25, direct=False, update="frozen")
        await expect(comparison).not_to_contain_text("850 kbps")

    for rtt in (25, 25, 25, 100, 100, 100):
        await report(rtt)
    await state("congested")
    await page.evaluate("() => window.fixture.pause(true)")
    await state("unavailable")
    await expect(comparison).not_to_contain_text("850 kbps")
    await report(25)
    await state("unavailable")
    await page.evaluate("() => window.fixture.pause(false)")
    await state("unavailable")
    await expect(comparison).not_to_contain_text("850 kbps")
    for rtt in (25, 25, 25, 100, 100, 100):
        await report(rtt)
    await state("congested")
    await report(25, direct=False)
    await state("unknown")
    await report(None, direct=False)
    await state("unavailable")

    before_restore = await inspect()
    await button("restore").click()
    await expect(button("restore")).to_be_hidden()
    restored = await inspect()
    assert restored["baseline"] is None
    assert restored["current"] == manual == restored["saved"][-1]
    assert len(restored["saved"]) == len(before_restore["saved"]) + 1
    assert len(restored["writes"]) == len(before_restore["writes"]) + 1
    assert all(restored["writes"][-1][key] == value for key, value in manual.items())
    assert all(write["codec"] == manual["codec"] for write in restored["writes"])

    await page.evaluate("(lang) => window.fixture.setup(lang)", language)
    await button("document").click()
    await state("unavailable")
    for rtt in (100, 100, 100):
        await report(rtt)
    await state("unknown")
    assert (await inspect())["baseline"] is None

    # Age out prior evidence, then drive the mounted panel on a paused clock.
    pause_ms = await page.evaluate("Date.now() + 10000")
    await page.clock.pause_at(datetime.fromtimestamp(pause_ms / 1000, timezone.utc))
    await state("unavailable")
    for trend, samples, remaining in (
        ("congested", [25] * 3 + [105] * 29, 1000),
        # Recovery at 8s, last Pong at 12s, recovery expires at 14s.
        ("recovered", [25] * 3 + [105] * 3 + [25] * 7, 2000),
    ):
        for rtt in samples:
            await page.clock.run_for(1000)
            await page.evaluate("rtt => window.fixture.report(rtt)", rtt)
        await state(trend)
        # No stats or UI actions from here until both measurements expire.
        await page.clock.run_for(remaining - 1)
        await state(trend)
        await page.clock.run_for(1)
        await state("unknown")
        latency = f"{samples[-1]} ms"
        await expect(comparison).to_contain_text(latency)
        await expect(comparison).to_contain_text("850 kbps")
        await page.clock.run_for(3500 - remaining - 1)
        await state("unknown")
        await page.clock.run_for(1)
        await state("unavailable")
        await expect(comparison).not_to_contain_text(latency)
        await expect(comparison).not_to_contain_text("850 kbps")
    await page.evaluate("() => window.fixture.dispose()")


async def check(browser, origin, expect):
    context = await browser.new_context(viewport={"width": 320, "height": 740}, service_workers="block")

    async def route_http(route):
        url = urlsplit(route.request.url)
        if f"{url.scheme}://{url.netloc}" != origin or url.path == "/ws":
            await route.abort()
        elif url.path == "/" and route.request.is_navigation_request():
            await route.fulfill(
                content_type="text/html",
                headers={"Content-Security-Policy": "connect-src 'none'"},
                body="<!doctype html><meta charset=utf-8><body></body>",
            )
        else:
            response = await route.fetch(max_redirects=0, timeout=STEP_TIMEOUT_MS)
            try:
                if 300 <= response.status < 400:
                    await route.abort()
                else:
                    await route.fulfill(response=response)
            finally:
                await response.dispose()

    async def close_socket(socket):
        await socket.close()

    try:
        context.set_default_timeout(STEP_TIMEOUT_MS)
        await context.route("**/*", route_http)
        await context.route_web_socket("**/*", close_socket)
        for language in ("ko", "en"):
            page = await context.new_page()
            try:
                await page.clock.install()
                await page.goto(origin)
                await check_language(page, language, expect)
            finally:
                await page.close()
    finally:
        await context.close()


async def run():
    from playwright.async_api import async_playwright, expect

    with TemporaryDirectory(prefix="rete-preset-feedback-") as cache:
        process = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", LOCAL_VITE, cache,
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
    print("PASS: preset congestion, recovery, pause, stale evidence and manual restore (ko/en)")
