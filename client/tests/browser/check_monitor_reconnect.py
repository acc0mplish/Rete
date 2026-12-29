"""Measure monitor reconnect in headless Chrome with a simulated remote peer.

Run npm run riv:web in client/ first to prepare the local RIV decoder.
"""

import asyncio
import json
import os
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit

CLIENT_ROOT = Path(__file__).resolve().parents[2]
STEP_TIMEOUT_MS = 10_000
SCREEN_INFO = "{1920x1080 devicePixelRatio=1}{1920,0 1080x1920 devicePixelRatio=2}"
IMPORT_FIXTURE = """async () => {
    window.fixture = await import('/tests/browser/monitor-reconnect.js');
}"""

# Load the real Vite config for the product's virtual modules. Disable env-file
# loading and downloads so this check uses only preinstalled build dependencies.
VITE_SERVER = """
import { createServer } from 'vite';

globalThis.fetch = () => {
    throw new Error('Network fetch disabled. Prepare the local RIV decoder first.');
};
const server = await createServer({
    envDir: false,
    cacheDir: process.argv[1],
    plugins: [{
        name: 'monitor-reconnect-isolation',
        configResolved(config) {
            // Remove the product /ws proxy after Vite merges server options.
            delete config.server.proxy;
        },
    }],
    server: {
        host: '127.0.0.1', port: 0, strictPort: true, hmr: false, ws: false,
        // Dedicated workers enforce their own response policy.
        headers: { 'Content-Security-Policy': "connect-src 'none'" },
    },
});
await server.listen();
console.log('MONITOR_RECONNECT_PORT=' + server.httpServer.address().port);
"""

SCREEN_DETAILS = """async () => {
    const { screens } = await window.getScreenDetails();
    return screens.map(({ left, top, width, height, devicePixelRatio }) =>
        [left, top, width, height, devicePixelRatio]);
}"""

POPUP_GEOMETRY = """async (saved) => {
    const { currentScreen } = await window.getScreenDetails();
    const { screenX, screenY, outerWidth, outerHeight, devicePixelRatio } = window;
    if (currentScreen.left !== 1920 || currentScreen.top !== 0 ||
        currentScreen.width !== 540 || currentScreen.height !== 960 ||
        devicePixelRatio !== 2 || outerWidth <= 0 || outerHeight <= 0) {
        return false;
    }
    if (saved && (screenX !== saved.x || screenY !== saved.y ||
        Math.abs(outerWidth - saved.width) > 16 ||
        Math.abs(outerHeight - saved.height) > 16)) {
        return false;
    }
    return { x: screenX, y: screenY, width: outerWidth, height: outerHeight };
}"""


async def vite_origin(process):
    while line := await process.stdout.readline():
        prefix = b"MONITOR_RECONNECT_PORT="
        if line.startswith(prefix):
            return f"http://127.0.0.1:{int(line[len(prefix):])}"
    raise RuntimeError("Vite exited before reporting its listening port")


async def stop_vite(process):
    if process.returncode is None:
        try:
            process.terminate()
        except ProcessLookupError:
            pass
    try:
        await asyncio.wait_for(process.wait(), timeout=5)
    except TimeoutError:
        try:
            process.kill()
        except ProcessLookupError:
            pass
        await process.wait()


async def popup_geometry(popup, saved=None):
    geometry = await popup.wait_for_function(
        POPUP_GEOMETRY, arg=saved, polling=100, timeout=STEP_TIMEOUT_MS
    )
    try:
        return await geometry.json_value()
    finally:
        await geometry.dispose()


async def measure_reconnect(context, origin):
    async def route_http(route):
        url = urlsplit(route.request.url)
        if f"{url.scheme}://{url.netloc}" != origin or url.path == "/ws":
            await route.abort()
        elif url.path == "/" and route.request.is_navigation_request():
            await route.fulfill(
                content_type="text/html",
                headers={"Content-Security-Policy": "connect-src 'none'"},
                body="<!doctype html>",
            )
        else:
            await route.continue_()

    async def close_socket(socket_route):
        await socket_route.close()

    await context.route("**/*", route_http)
    await context.route_web_socket("**/*", close_socket)
    context.set_default_timeout(STEP_TIMEOUT_MS)
    page = await context.new_page()
    await page.goto(origin)
    # Detaching revokes the grant. Let context.close() end this session.
    page_cdp = await context.new_cdp_session(page)
    target = await page_cdp.send("Target.getTargetInfo")
    await page_cdp.send(
        "Browser.setPermission",
        {
            "permission": {"name": "window-management"},
            "setting": "granted",
            "origin": origin,
            "browserContextId": target["targetInfo"]["browserContextId"],
        },
    )

    screens = sorted(await page.evaluate(SCREEN_DETAILS))
    # Chrome reports the physical 1080x1920 secondary display in CSS pixels.
    expected = [[0, 0, 1920, 1080, 1], [1920, 0, 540, 960, 2]]
    if screens != expected:
        raise RuntimeError(f"Expected two virtual displays {expected}, got {screens}")

    await page.evaluate(IMPORT_FIXTURE)
    async with page.expect_popup() as first_popup:
        await page.evaluate("async () => { await window.fixture.save(); }")
    popup = await first_popup.value
    saved = await popup_geometry(popup)
    await popup.close()

    await page.reload()
    await page.evaluate(IMPORT_FIXTURE)
    async with page.expect_popup() as second_popup:
        await page.evaluate("async () => { await window.fixture.reconnect(); }")
    popup = await second_popup.value
    restored = await popup_geometry(popup, saved)

    canvas = popup.get_by_test_id("remote-canvas")
    await canvas.wait_for(state="visible")
    bounds = await canvas.bounding_box()
    if bounds is None or bounds["width"] <= 0 or bounds["height"] <= 0:
        raise RuntimeError("Remote canvas has no clickable bounds")
    await popup.mouse.click(
        bounds["x"] + bounds["width"] * 0.25,
        bounds["y"] + bounds["height"] * 0.75,
    )
    result = await page.evaluate("async () => await window.fixture.verify()")
    if result is False:
        raise RuntimeError("Fixture rejected the remote canvas click")
    return saved, restored, result


async def run():
    from playwright.async_api import async_playwright

    with TemporaryDirectory(prefix="rete-monitor-reconnect-") as cache:
        process = await asyncio.create_subprocess_exec(
            "node",
            "--input-type=module",
            "--eval",
            VITE_SERVER,
            cache,
            cwd=CLIENT_ROOT,
            env={
                "PATH": os.environ.get("PATH", os.defpath),
                "CARGO_NET_OFFLINE": "true",
            },
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )
        try:
            origin = await asyncio.wait_for(vite_origin(process), timeout=20)
            async with async_playwright() as playwright:
                browser = await playwright.chromium.launch(
                    channel="chrome",
                    headless=True,
                    args=[f"--screen-info={SCREEN_INFO}"],
                    timeout=STEP_TIMEOUT_MS,
                )
                try:
                    context = await browser.new_context(
                        no_viewport=True, service_workers="block"
                    )
                    try:
                        return await asyncio.wait_for(
                            measure_reconnect(context, origin), timeout=45
                        )
                    finally:
                        await context.close()
                finally:
                    await browser.close()
        finally:
            await stop_vite(process)


def coordinates_json(saved, restored, result):
    if not isinstance(result, dict):
        raise ValueError("Invalid fixture coordinates")
    stream, x, y = (result.get(key) for key in ("stream", "x", "y"))
    if (
        type(stream) is not int or stream != 1
        or type(x) not in (int, float) or not 0.24 <= x <= 0.26
        or type(y) not in (int, float) or not 0.74 <= y <= 0.76
    ):
        raise ValueError("Invalid fixture coordinates")
    return json.dumps(
        {"stream": stream, "x": x, "y": y, "saved": saved, "restored": restored},
        allow_nan=False,
    )


def main():
    export_coordinates = "--coordinates-json" in sys.argv[1:]
    try:
        saved, restored, result = asyncio.run(run())
        if export_coordinates:
            print(coordinates_json(saved, restored, result))
            return 0
    except TimeoutError:
        print("FAIL: monitor reconnect check exceeded its deadline", file=sys.stderr)
        return 1
    except (Exception, KeyboardInterrupt):
        print("FAIL: monitor reconnect check failed", file=sys.stderr)
        return 1
    print(
        "PASS: monitor reconnect and canvas input (simulated remote peer). "
        f"Saved {saved}, restored {restored} on display 2 at DPR 2."
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
