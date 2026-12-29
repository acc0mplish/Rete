"""Reproduce #96 tablet rotation with real Chromium touch input (ko/en)."""

import asyncio
import os
import re
import sys
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit

sys.dont_write_bytecode = True

from check_viewer_fit import (
    CLIENT_ROOT, LOCAL_VITE, STEP_TIMEOUT_MS, inspect, require, stop_vite, vite_origin,
)


async def isolate(context, origin):
    async def route_http(route):
        request = route.request
        url = urlsplit(request.url)
        if (f"{url.scheme}://{url.netloc}" != origin or url.path == "/ws"
                or request.method != "GET"):
            await route.abort()
        elif url.path == "/" and request.is_navigation_request():
            await route.fulfill(
                content_type="text/html",
                headers={"Content-Security-Policy": "connect-src 'none'"},
                body='<!doctype html><meta charset="utf-8">'
                     '<meta name="viewport" content="width=device-width, initial-scale=1">',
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

    await context.route("**/*", route_http)
    await context.route_web_socket("**/*", close_socket)


async def set_metrics(cdp, width, height, orientation):
    await cdp.send("Emulation.setDeviceMetricsOverride", {
        "mobile": True, "deviceScaleFactor": 2,
        "width": width, "height": height,
        "screenWidth": width, "screenHeight": height,
        "screenOrientation": {
            "type": orientation,
            "angle": 90 if orientation == "landscapePrimary" else 0,
        },
    })


async def check_metrics(page, width, height, orientation, angle, events):
    await page.wait_for_function("""expected => {
        const root = document.documentElement;
        const actual = [
            innerWidth, innerHeight, screen.width, screen.height, devicePixelRatio,
            visualViewport.scale, Number(getComputedStyle(root).zoom),
            screen.orientation.type, screen.orientation.angle, window.rotations,
        ];
        return navigator.maxTouchPoints > 0
            && JSON.stringify(actual) === JSON.stringify(expected);
    }""", arg=[width, height, width, height, 2, 1, 1, orientation, angle, events])


async def tap_canvas(page, expect, previous_width=0, restored_width=None):
    await expect(page.get_by_test_id("remote-canvas")).to_be_visible()
    geometry = await page.wait_for_function("""([previousWidth, restoredWidth]) => {
        const canvas = document.querySelector('canvas[data-testid="remote-canvas"]');
        const rect = canvas?.getBoundingClientRect();
        if (!rect?.height || Math.abs(rect.width / rect.height - 16 / 9) > 0.03
            || Math.abs(rect.width - previousWidth) <= 1
            || (restoredWidth !== null && Math.abs(rect.width - restoredWidth) > 1))
            return false;
        const x = rect.left + rect.width * 0.25;
        const y = rect.top + rect.height * 0.75;
        return document.elementFromPoint(x, y) === canvas && {x, y, width: rect.width};
    }""", arg=[previous_width, restored_width])
    try:
        point = await geometry.json_value()
    finally:
        await geometry.dispose()
    await page.touchscreen.tap(point["x"], point["y"])
    require(await page.evaluate("() => fixture.checkClick()") is True, "Canvas tap failed")
    state = await inspect(page)
    require((state["mode"], state["zoom"], state["fitState"]) == ("localFit", 1, "applied")
            and abs(state["ratio"] - 16 / 9) <= 0.03, f"Fit lost during rotation: {state}")
    return point["width"]


async def check_language(browser, origin, language, expect):
    context = await browser.new_context(
        viewport={"width": 768, "height": 1024},
        is_mobile=True, has_touch=True, device_scale_factor=2,
        service_workers="block",
    )
    try:
        context.set_default_timeout(STEP_TIMEOUT_MS)
        await isolate(context, origin)
        page = await context.new_page()
        cdp = await context.new_cdp_session(page)
        await set_metrics(cdp, 768, 1024, "portraitPrimary")
        await page.goto(origin + "/")
        await page.evaluate("""async language => {
            document.documentElement.lang = language;
            document.documentElement.style.zoom = '100%';
            window.rotations = [];
            screen.orientation.addEventListener('change', event => {
                if (event.isTrusted) window.rotations.push(screen.orientation.type);
            });
            window.fixture = await import('/tests/browser/viewer-fit.js');
            await window.fixture.setup(language);
        }""", language)
        await check_metrics(page, 768, 1024, "portrait-primary", 0, [])
        preview, apply, undo = (
            page.get_by_test_id(f"viewer-fit-{name}") for name in ("preview", "apply", "undo")
        )
        label = "맞춤" if language == "ko" else "fit"
        await expect(preview).to_have_accessible_name(re.compile(label, re.I))
        original = await inspect(page)
        require(original["mode"] == "native", f"Expected native starting view: {original}")
        await preview.tap()
        await apply.tap()
        await expect(undo).to_be_enabled()
        portrait_width = await tap_canvas(page, expect)

        await set_metrics(cdp, 1024, 768, "landscapePrimary")
        await check_metrics(page, 1024, 768, "landscape-primary", 90, ["landscape-primary"])
        landscape_width = await tap_canvas(page, expect, previous_width=portrait_width)

        await set_metrics(cdp, 768, 1024, "portraitPrimary")
        await check_metrics(page, 768, 1024, "portrait-primary", 0,
                            ["landscape-primary", "portrait-primary"])
        await tap_canvas(page, expect, previous_width=landscape_width, restored_width=portrait_width)

        await undo.tap()
        await expect(undo).to_be_hidden()
        restored = await inspect(page)
        require((restored["mode"], restored["zoom"], restored["fitState"])
                == ("native", original["zoom"], "restored"), f"Undo failed: {restored}")
        await page.evaluate("() => fixture.dispose()")
        await inspect(page)
    finally:
        await context.close()


async def run():
    from playwright.async_api import async_playwright, expect

    for name in list(os.environ):
        if name.lower().endswith("_proxy"):
            del os.environ[name]
    with TemporaryDirectory(prefix="rete-viewer-tablet-") as cache:
        env = {"PATH": os.environ.get("PATH", os.defpath), "HOME": cache}
        process = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", LOCAL_VITE, cache,
            cwd=CLIENT_ROOT, env=env, stdout=asyncio.subprocess.PIPE,
        )
        try:
            origin = await asyncio.wait_for(vite_origin(process), timeout=20)
            async with async_playwright() as playwright:
                browser = await playwright.chromium.launch(
                    channel="chrome", headless=True, timeout=STEP_TIMEOUT_MS, env=env,
                    args=["--no-proxy-server", "--disable-background-networking",
                          "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
                )
                try:
                    for language in ("ko", "en"):
                        await check_language(browser, origin, language, expect)
                finally:
                    await browser.close()
        finally:
            await stop_vite(process)


if __name__ == "__main__":
    asyncio.run(asyncio.wait_for(run(), timeout=110))
    print("PASS: #96 tablet rotation, touch input and viewer fit undo (ko/en)")
