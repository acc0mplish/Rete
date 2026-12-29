"""Check the isolated frame summary in narrow Chrome using synthetic reports."""

import asyncio
import os
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit

from check_monitor_reconnect import CLIENT_ROOT, STEP_TIMEOUT_MS, stop_vite, vite_origin

SERVER = """
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
const server = await createServer({
    configFile: false, envDir: false, cacheDir: process.argv[1],
    plugins: [react()],
    optimizeDeps: { noDiscovery: true, include: ['react', 'react/jsx-runtime', 'react-dom/client'] },
    server: { host: '127.0.0.1', port: 0, hmr: false, ws: false },
});
await server.listen();
console.log('MONITOR_RECONNECT_PORT=' + server.httpServer.address().port);
"""


async def check(browser, origin, expect, lang, title, interval, unknown, paused):
    context = await browser.new_context(viewport={"width": 320, "height": 740}, service_workers="block")

    async def route_http(route):
        url = urlsplit(route.request.url)
        if f"{url.scheme}://{url.netloc}" != origin:
            await route.abort()
        elif url.path == "/" and route.request.is_navigation_request():
            await route.fulfill(
                content_type="text/html",
                headers={"Content-Security-Policy": "connect-src 'none'"},
                body='<!doctype html><meta charset="utf-8"><body></body>',
            )
        else:
            await route.continue_()

    async def close_socket(socket):
        await socket.close()

    try:
        context.set_default_timeout(STEP_TIMEOUT_MS)
        await context.route("**/*", route_http)
        await context.route_web_socket("**/*", close_socket)
        page = await context.new_page()
        await page.goto(origin)
        await page.evaluate("async () => { window.fixture = await import('/tests/browser/frame-rate-summary.js'); }")

        async def report(cap, patch=None):
            await page.evaluate("args => window.fixture.report(...args)", [lang, cap, patch or {}])

        await report(30)
        panel = page.get_by_test_id("frame-rate-summary")
        capture = panel.get_by_test_id("frame-rate-capture")
        comparison = panel.get_by_test_id("frame-rate-comparison")
        await expect(panel.locator("summary")).to_have_text(title)
        await panel.locator("summary").click()
        await capture.click()
        stale = {"receivedFps": 28, "presentedFps": 40 / 1.5}
        await report(60, {"stats": {"fpsSequence": 1, "fpsIntervalMs": 1000}, "evidence": stale})
        await expect(capture).to_be_disabled()
        await report(60, {"stats": {"direct": True, "fpsSequence": 1, "fpsIntervalMs": 1000,
                                    "rttSequence": 2}, "evidence": stale})
        await expect(panel.locator("dd").nth(6)).not_to_have_text(unknown)
        await expect(panel.locator("dd").nth(2)).to_have_text(unknown)
        await expect(panel.locator("dd").nth(7)).to_have_text(unknown)
        await expect(capture).to_be_disabled()
        await report(60)
        await capture.click()
        samples = comparison.locator(".frame-rate-sample")
        await expect(samples).to_have_count(2)
        await expect(samples.nth(0).locator("dd")).to_have_text(
            ["30 FPS", "30 FPS", "28 FPS", "26.7 FPS", "H.264", "1920 × 1080",
             "Relayed" if lang == "en" else "중계 연결", "1000 ms"],
        )
        await expect(samples.nth(1).locator("dd").nth(2)).to_have_text("56.7 FPS")
        await expect(samples.nth(1).locator("dd").nth(3)).to_have_text("52.7 FPS")
        await expect(samples.nth(1).locator("dd").nth(7)).to_have_text("1200 ms")
        await expect(panel.get_by_text(interval, exact=True)).to_have_count(3)
        for hidden in ("private-device", "private-surface", "192.0.2.44", "71342"):
            await expect(panel).not_to_contain_text(hidden)
        assert await panel.evaluate("(node) => node.scrollWidth <= node.clientWidth")
        assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth")

        await report(60, {"connection": 2, "stats": {"direct": None}, "encoder": None,
                          "evidence": {"receivedFps": None, "presentedFps": None}})
        await expect(comparison).to_have_count(0)
        await expect(capture).to_be_disabled()
        await expect(panel.locator("dd").nth(6)).to_have_text(unknown)

        await report(60, {"connection": 2, "evidence": {"videoMode": "background"}})
        await report(60, {"connection": 2, "evidence": {"videoMode": "background"}})
        await expect(panel.locator("dd").nth(2)).to_have_text("56.7 FPS")
        await expect(panel.locator("dd").nth(3)).to_have_text(unknown)
        await report(60, {"connection": 2, "evidence": {"videoMode": "paused"}})
        await expect(panel.get_by_text(paused, exact=True)).to_be_visible()
        await expect(capture).to_be_disabled()
        await expect(panel.locator("dd").nth(2)).to_have_text(unknown)
        zero = {"connection": 2, "evidence": {"receivedFps": 0, "presentedFps": 0}}
        await report(60, zero)
        await report(60, zero)
        await expect(panel.locator("dd").nth(2)).to_have_text("0 FPS")
        await expect(panel.locator("dd").nth(3)).to_have_text("0 FPS")
    finally:
        await context.close()


async def run():
    from playwright.async_api import async_playwright, expect

    with TemporaryDirectory(prefix="rete-frame-rate-summary-") as cache:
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
                    for locale in (
                        ("en", "Frame rate summary", "Received FPS interval", "Unknown", "Video paused"),
                        ("ko", "프레임 속도 요약", "수신 FPS 측정 구간", "미확인", "영상 일시정지"),
                    ):
                        await asyncio.wait_for(check(browser, origin, expect, *locale), timeout=45)
                finally:
                    await browser.close()
        finally:
            await stop_vite(process)


if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: frame rate comparison, privacy, reconnect, hidden presentation and EN/KO narrow layout")
