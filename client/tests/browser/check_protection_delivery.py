"""Check synthetic delivery and cleanup in the existing KLIC panel."""

import asyncio
import json
import os
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

from check_local_protection import BUNDLE, CLIENT, COPY, CSP, HTML, ICON, ORIGIN


async def exercise(context, files, lang, reason):
    errors = []

    async def serve(route):
        url = route.request.url
        path = url.removeprefix(ORIGIN)
        if route.request.method != "GET" or url != ORIGIN + path or path not in files:
            errors.append(f"Unexpected request: {url}")
            await route.abort()
            return
        body, content_type = files[path]
        await route.fulfill(body=body, content_type=content_type, headers={"Content-Security-Policy": CSP})

    async def reject_socket(socket):
        errors.append("Unexpected WebSocket")
        await socket.close()

    await context.route("**/*", serve)
    await context.route_web_socket("**/*", reject_socket)
    context.set_default_timeout(5000)
    page = await context.new_page()
    page.on("pageerror", lambda error: errors.append(str(error)))
    await page.goto(ORIGIN + "/")
    await expect(page.locator("html")).to_have_attribute("lang", lang)
    assert await page.evaluate("innerWidth === 320 && navigator.onLine === false")
    (title, request, action, pending, confirmed, onsite, onsite_status, _end, approve,
     disconnected, cleanup_pending, cleanup_confirmed, _late, allowed, _blocked, waiting) = COPY[lang]
    panel = page.get_by_role("region", name=title)
    status = panel.get_by_role("status")

    def button(label):
        return panel.get_by_role("button", name=label, exact=True)

    async def resources(pressed, occupied):
        assert await page.evaluate("protectionFixture.resources()") == {
            "pressed": pressed, "occupied": occupied,
        }

    await expect(button(action)).to_be_disabled()
    await button(request).click()
    await expect(status).to_contain_text(pending)
    assert await page.evaluate("protectionFixture.enqueue()")
    assert await page.evaluate("protectionFixture.reply('screen')")
    await expect(button(action)).to_be_disabled()
    assert not await page.evaluate("protectionFixture.deliver()")
    await resources(False, False)

    if reason == "expired":
        await page.evaluate("protectionFixture.invalidate('expired')")
    else:
        assert await page.evaluate("protectionFixture.reply('input')")
        await expect(status).to_contain_text(confirmed)
        await resources(False, True)
        await button(action).click()
        await resources(True, True)
        assert await page.evaluate("protectionFixture.deliver()")
        assert not await page.evaluate("protectionFixture.deliver()")
        assert await page.evaluate("protectionFixture.enqueue()")
        if reason == "disconnected":
            await page.evaluate("protectionFixture.allowLock()")
            await button(approve).click()
            await expect(status).to_contain_text(disconnected)
            await expect(status).to_contain_text(waiting)
        elif reason == "onsite":
            await button(onsite).click()
            await expect(status).to_contain_text(onsite_status)
        else:
            await page.evaluate("(reason) => protectionFixture.invalidate(reason)", reason)

    await expect(status).to_contain_text(cleanup_pending)
    await expect(button(action)).to_be_disabled()
    await expect(button(request)).to_be_disabled()
    snapshot = await page.evaluate("protectionFixture.snapshot()")
    assert snapshot["phase"] == ("unsupported" if reason == "expired" else reason)
    assert snapshot["queuedActions"] == 0
    assert not await page.evaluate("protectionFixture.deliver()")
    assert await page.evaluate("protectionFixture.acknowledge('pressed')")
    assert not await page.evaluate("protectionFixture.acknowledge('pressed')")
    await resources(False, reason != "expired")
    await expect(status).to_contain_text(cleanup_pending)
    if reason == "disconnected":
        await expect(status).to_contain_text(waiting)
    assert await page.evaluate("protectionFixture.acknowledge('occupied')")
    await expect(status).to_contain_text(cleanup_confirmed)
    await expect(button(action)).to_be_disabled()
    if reason == "disconnected":
        await expect(status).to_contain_text(allowed)
    await resources(False, False)
    assert await page.evaluate(
        "innerWidth === 320 && !navigator.onLine && document.documentElement.scrollWidth <= innerWidth"
    )
    assert not errors, errors


async def run():
    with TemporaryDirectory(prefix="rete-protection-delivery-") as directory:
        env = dict.fromkeys(("HOME", "USERPROFILE", "TMPDIR"), directory)
        env["PATH"] = os.environ.get("PATH", os.defpath)
        process = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", BUNDLE.replace("local-protection.js", "protection-delivery.js"), directory,
            cwd=CLIENT, env=env, stdout=asyncio.subprocess.PIPE,
        )
        try:
            output, _ = await asyncio.wait_for(process.communicate(), 30)
            if process.returncode or not output:
                raise RuntimeError("Could not bundle the synthetic protection fixture")
        finally:
            if process.returncode is None:
                process.kill()
                await process.wait()

        bundle = json.loads(output)
        if set(bundle) != {"/fixture.js", "/fixture.css"}:
            raise RuntimeError("Unexpected fixture assets")
        files = {
            "/": (HTML, "text/html"), "/favicon.svg": (ICON, "image/svg+xml"),
            "/fixture.js": (bundle["/fixture.js"], "text/javascript"),
            "/fixture.css": (bundle["/fixture.css"], "text/css"),
        }
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(
                channel="chrome", headless=True, timeout=5000, env=env,
                args=["--disable-background-networking", "--disable-component-update", "--disable-sync",
                      "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND"],
            )
            try:
                for lang, locale in (("en", "en-US"), ("ko", "ko-KR")):
                    for reason in ("revoked", "onsite", "disconnected", "unsupported", "expired"):
                        context = await browser.new_context(
                            locale=locale, offline=True, service_workers="block",
                            viewport={"width": 320, "height": 800},
                        )
                        try:
                            await asyncio.wait_for(exercise(context, files, lang, reason), 30)
                        finally:
                            await context.close()
            finally:
                await browser.close()


if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: offline EN/KO protection delivery and cleanup")
