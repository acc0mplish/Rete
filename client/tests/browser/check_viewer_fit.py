"""Check viewer-only fit in isolated Chrome with a simulated remote peer."""

import asyncio
import os
import re
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit

from check_monitor_reconnect import CLIENT_ROOT, STEP_TIMEOUT_MS, VITE_SERVER, stop_vite, vite_origin

# The product Vite config can build RIV with Cargo for a local dependency.
# This browser check requires prepared assets and must never run that build.
LOCAL_VITE = """
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
childProcess.execFileSync = () => {
    throw new Error('Subprocess execution disabled. Use prebuilt local assets.');
};
syncBuiltinESMExports();
""" + VITE_SERVER

BOOT = """async (language) => {
    document.documentElement.lang = language;
    document.documentElement.style.zoom = '200%';
    window.fixture = await import('/tests/browser/viewer-fit.js');
    await window.fixture.setup(language);
}"""


def require(condition, message):
    if not condition:
        raise AssertionError(message)


async def inspect(page):
    state = await page.evaluate("() => window.fixture.inspect()")
    require(state["writes"] == state["saved"] == 0, f"Unexpected settings effects: {state}")
    return state


async def check_canvas(page, expect, previous_width=0):
    canvas = page.get_by_test_id("remote-canvas")
    await expect(canvas).to_be_visible()
    geometry = await page.wait_for_function("""(previousWidth) => {
        const canvas = document.querySelector('[data-testid="remote-canvas"]');
        const rect = canvas?.getBoundingClientRect();
        const host = canvas?.closest('.canvas-host')?.getBoundingClientRect();
        const ratio = 16 / 9;
        if (!host?.width || !host.height || !rect?.height ||
            Math.abs(rect.width - previousWidth) <= 1 ||
            Math.abs(rect.width / rect.height - ratio) > 0.03) return false;
        const width = Math.min(host.width, host.height * ratio);
        const height = width / ratio;
        if (Math.abs(rect.width - width) > 1 || Math.abs(rect.height - height) > 1 ||
            Math.abs(rect.left - (host.left + (host.width - width) / 2)) > 1 ||
            Math.abs(rect.top - (host.top + (host.height - height) / 2)) > 1) return false;
        const x = rect.left + rect.width * 0.25;
        const y = rect.top + rect.height * 0.75;
        return document.elementFromPoint(x, y) === canvas && {x, y, width: rect.width};
    }""", arg=previous_width)
    try:
        point = await geometry.json_value()
    finally:
        await geometry.dispose()
    await page.mouse.click(point["x"], point["y"])
    require(await page.evaluate("() => window.fixture.checkClick()") is True, "Canvas click failed")
    state = await inspect(page)
    require(abs(state["ratio"] - 16 / 9) <= 0.03, f"Unexpected canvas ratio: {state}")
    return point["width"]


async def check_language(context, origin, language, expect):
    page = await context.new_page()
    try:
        await page.goto(origin + "/")
        await page.evaluate(BOOT, language)
        preview, apply, cancel, undo, status = (
            page.get_by_test_id(f"viewer-fit-{name}")
            for name in ("preview", "apply", "cancel", "undo", "status")
        )
        labels = r"맞춤" if language == "ko" else r"fit"
        await expect(preview).to_have_accessible_name(re.compile(labels, re.I))
        await expect(preview).to_be_enabled()
        original = await inspect(page)
        require(original["mode"] == "native", f"Expected native starting view: {original}")
        original_view = (original["mode"], original["zoom"])
        await expect(apply).to_be_hidden()
        await preview.click()
        await expect(apply).to_be_visible()
        await expect(status).to_contain_text(re.compile(r"\d+\s*[×x]\s*\d+"))
        for control in (apply, cancel, status):
            bounds = await control.bounding_box()
            require(bounds is not None and bounds["x"] >= -1
                    and bounds["x"] + bounds["width"] <= 321,
                    f"{language}: {await control.get_attribute('data-testid')} clipped at 320px")
        await cancel.click()
        await expect(apply).to_be_hidden()
        cancelled = await inspect(page)
        require((cancelled["mode"], cancelled["zoom"]) == original_view
                and cancelled["fitState"] == original["fitState"], "Cancel changed view")

        await preview.click()
        for _ in range(20):
            if await apply.evaluate("(button) => button === document.activeElement"):
                break
            await page.keyboard.press("Tab")
        await expect(apply).to_be_focused()
        await page.keyboard.press("Enter")
        await expect(undo).to_be_enabled()
        applied = await inspect(page)
        require((applied["mode"], applied["zoom"], applied["fitState"])
                == ("localFit", 1, "applied"), f"Unexpected applied view: {applied}")
        await page.evaluate("() => { document.documentElement.style.zoom = ''; }")
        await page.set_viewport_size({"width": 800, "height": 850})
        before = await check_canvas(page, expect)
        await page.set_viewport_size({"width": 1024, "height": 950})
        await check_canvas(page, expect, before)
        await undo.click()
        await expect(undo).to_be_hidden()
        restored = await inspect(page)
        require((restored["mode"], restored["zoom"]) == original_view
                and restored["fitState"] == "restored", f"Restore failed: {restored}")
        await preview.click()
        await apply.click()
        await expect(undo).to_be_enabled()
        await page.evaluate("() => window.fixture.interrupt()")
        for control in (undo, preview):
            await expect(control.and_(page.locator(":enabled"))).to_be_hidden()
        shared = await inspect(page)
        require((shared["mode"], shared["zoom"]) == original_view
                and shared["fitState"] != "applied", f"Shared transition retained fit: {shared}")
        await page.evaluate("() => window.fixture.dispose()")
        await inspect(page)
    finally:
        await page.close()


async def measure(browser, origin, expect):
    context = await browser.new_context(
        viewport={"width": 320, "height": 740}, service_workers="block",
    )
    async def route_http(route):
        url = urlsplit(route.request.url)
        if f"{url.scheme}://{url.netloc}" != origin or url.path == "/ws":
            await route.abort()
        elif url.path == "/" and route.request.is_navigation_request():
            await route.fulfill(
                content_type="text/html",
                headers={"Content-Security-Policy": "connect-src 'none'"},
                body="<!doctype html><meta charset=utf-8>",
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
            await check_language(context, origin, language, expect)
    finally:
        await context.close()


async def run():
    from playwright.async_api import async_playwright, expect
    for name in list(os.environ):
        if name.lower().endswith("_proxy"):
            del os.environ[name]
    with TemporaryDirectory(prefix="rete-viewer-fit-") as cache:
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
                    await asyncio.wait_for(measure(browser, origin, expect), timeout=90)
                finally:
                    await browser.close()
        finally:
            await stop_vite(process)
if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: viewer fit, restore, shared transition and canvas input (ko/en)")
