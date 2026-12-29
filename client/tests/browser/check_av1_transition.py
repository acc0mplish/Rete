"""Check local AV1 High transitions in a narrow, offline Chrome fixture."""

import asyncio
import os
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit

from check_monitor_reconnect import CLIENT_ROOT, STEP_TIMEOUT_MS, stop_vite, vite_origin

SERVER = """
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';

const server = await createServer({
    configFile: false, envDir: false, cacheDir: process.argv[1], publicDir: false,
    define: { 'import.meta.env.RETE_DESKTOP': 'true' },
    plugins: [react()],
    optimizeDeps: { noDiscovery: true, include: [
        'react', 'react/jsx-runtime', 'react-dom/client', '@tauri-apps/api/core',
    ] },
    server: { host: '127.0.0.1', port: 0, hmr: false, ws: false },
});
await server.listen();
console.log('MONITOR_RECONNECT_PORT=' + server.httpServer.address().port);
"""

HTML = """<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" href="/favicon.ico">
<title>Color transition</title>
<style>
body { margin: 0; font-family: system-ui, sans-serif; }
main {
  padding: var(--klic-component-block-container-padding);
  background: var(--klic-component-block-color-surface);
  color: var(--klic-component-block-color-text);
  font-size: var(--klic-component-block-typography-body-font-size);
  overflow-wrap: anywhere;
}
button {
  max-inline-size: 100%;
  min-block-size: var(--klic-component-block-control-height);
  border: 1px solid var(--klic-component-block-color-control-border);
  border-radius: var(--klic-component-block-surface-radius);
  background: var(--klic-component-block-color-panel);
  color: inherit;
  font: inherit;
}
</style>
<div id="root"></div>
"""


async def check(browser, origin, expect):
    context = await browser.new_context(viewport={"width": 320, "height": 740}, service_workers="block")

    async def route_http(route):
        url = urlsplit(route.request.url)
        if f"{url.scheme}://{url.netloc}" != origin:
            await route.abort()
        elif url.path == "/favicon.ico":
            await route.fulfill(status=204)
        elif url.path == "/" and route.request.is_navigation_request():
            await route.fulfill(content_type="text/html", body=HTML, headers={
                "Content-Security-Policy": "connect-src 'none'; object-src 'none'",
            })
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
        await page.evaluate("""async () => {
            window.fixture = await import('/tests/browser/av1-transition.js');
        }""")
        mode = page.get_by_test_id("mode")
        reason = page.get_by_test_id("reason")
        diagnostics = page.get_by_test_id("color-mode-diagnostics")

        async def sample(kind, **fields):
            await page.evaluate("event => window.fixture.sample(event)", {"kind": kind, **fields})

        for lang, color, sdr, select, again, congestion, missing, approval, report in (
            ("en", "Color accurate", "SDR fallback", "Select AV1 High", "Select AV1 High again",
             "Congested", "Host lacks AV1 High", "Waiting for approval", "Waiting for encoder report"),
            ("ko", "색정확 모드", "SDR 대체", "AV1 High 선택", "AV1 High 다시 선택",
             "혼잡", "호스트가 AV1 High를 지원하지 않음", "승인 대기", "인코더 보고 대기"),
        ):
            await page.evaluate("lang => window.fixture.reset(lang)", lang)
            await expect(page.locator("html")).to_have_attribute("lang", lang)
            button = page.get_by_role("button", name=select, exact=True)
            both = ["av1High", "h264"]
            await sample("support", decoders=both, host=["av1", "h264"])
            await sample("bandwidth", value="clear")
            await button.click()
            await expect(reason).to_have_text(missing)
            await expect(mode).to_have_text(sdr)
            await expect(page.get_by_test_id("fallback")).to_have_text("H.264")
            await sample("support", decoders=both, host=both)
            await expect(reason).to_have_text(again)

            for _ in range(2):
                await button.click()
                await expect(reason).to_have_text(approval)
                old_attempt = await page.evaluate("window.fixture.currentAttempt()")
                assert isinstance(old_attempt, int) and old_attempt > 0
                await sample("approval", codec="av1High")
                await expect(reason).to_have_text(report)
                await sample("report", codec="av1High")
                await expect(mode).to_have_text(color)
                await expect(diagnostics.locator("dd").last).to_have_text("AV1 4:4:4")
                await sample("bandwidth", value="congested")
                await expect(mode).to_have_text(sdr)
                await expect(page.get_by_test_id("bandwidth")).to_have_text(congestion)
                await sample("bandwidth", value="clear")
                await sample("approval", attempt=old_attempt, codec="av1High")
                await sample("report", attempt=old_attempt, codec="av1High")
                await expect(reason).to_have_text(again)
                await expect(mode).to_have_text(sdr)
            assert await diagnostics.evaluate("(node) => node.scrollWidth <= node.clientWidth")
            assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    finally:
        await context.close()


async def run():
    from playwright.async_api import async_playwright, expect

    with TemporaryDirectory(prefix="rete-av1-transition-") as cache:
        process = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", SERVER, cache,
            cwd=CLIENT_ROOT, env={
                "PATH": os.environ.get("PATH", os.defpath), "HOME": cache,
                "VITE_RETE_COLOR_MODE": "1", "VITE_RETE_COLOR_MODE_POLICY": "allow",
                "VITE_RETE_AV1_HIGH_SYNTHETIC": "1",
            }, stdout=asyncio.subprocess.PIPE,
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
    print("PASS: local AV1 High and SDR transitions in English and Korean at 320px")
