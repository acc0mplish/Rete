"""Check color-mode status and diagnostics in isolated Chrome with synthetic reports."""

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


async def check(browser, origin, expect):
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
        await page.evaluate("async () => { window.fixture = await import('/tests/browser/color-mode.js'); }")
        compact = page.get_by_test_id("color-mode-status")
        detailed = page.get_by_test_id("color-mode-diagnostics")
        async def render(lang, patch=None):
            await page.evaluate("([lang, patch]) => window.fixture.render(lang, patch)", [lang, patch or {}])

        for lang, on, pending, fallback, connecting in (
            ("en", "On", "Waiting for the host encoder report.", "The host reported another encoder.",
             "Waiting for the current connection."),
            ("ko", "켜짐", "호스트의 인코더 보고를 기다리는 중입니다.", "호스트가 다른 인코더를 보고했습니다.",
             "현재 연결을 기다리는 중입니다."),
        ):
            await render(lang)
            disclosure = page.get_by_test_id("quality-diagnostics")
            summary = disclosure.locator("summary")
            if await disclosure.get_attribute("open") is None:
                await summary.click()
            for status in (compact, detailed):
                await expect(status.get_by_text(on, exact=True)).to_be_visible()
                await expect(status).to_contain_text(pending)
            await render(lang, {"encoderCodec": "h264"})
            for status in (compact, detailed):
                await expect(status).to_contain_text(fallback)
                await expect(status).to_contain_text("H.264")
            await render(lang, {"encoderCodec": "av1High"})
            for status in (compact, detailed):
                await expect(status.locator("dd").last).to_have_text("AV1 4:4:4")
            await render(lang, {"connection": None, "encoderCodec": "av1High"})
            for status in (compact, detailed):
                await expect(status).to_contain_text(connecting)
                await expect(status.locator("dd").last).not_to_have_text("AV1 4:4:4")
            await render(lang, {"connection": 2})
            for status in (compact, detailed):
                await expect(status).to_contain_text(pending)
                assert await status.evaluate("(node) => node.scrollWidth <= node.clientWidth")
            assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    finally:
        await context.close()


async def run():
    from playwright.async_api import async_playwright, expect

    with TemporaryDirectory(prefix="rete-color-mode-") as cache:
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
    print("PASS: color mode evidence, fallback, reconnect and narrow layout in English and Korean")
