"""Exercise the real App in isolated Chrome with synthetic frames and a fake clipboard."""
import asyncio
import base64
import json
import mimetypes
import os
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

CLIENT = Path(__file__).resolve().parents[2]
ORIGIN = "http://localhost"
WAIT = 5_000
CSP = ("default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
       "img-src 'self' data:; font-src 'self' data:; connect-src 'none'; form-action 'none'")
BUILD = """
import { buildRegionCaptureFixture } from "./tests/region-capture-profile-build.test.ts";
const outputs = await buildRegionCaptureFixture(process.argv[1] === "1", process.argv[2]);
process.stdout.write(JSON.stringify(outputs.map(item => [
  item.fileName, Buffer.from(item.type === "chunk" ? item.code : item.source).toString("base64"),
])));
"""
LABELS = {
    "en": ("Capture annotation", "Draw line", "Select region", "Copy image", "Image copied.", "Copying image…"),
    "ko": ("캡처 주석", "선 그리기", "영역 선택", "이미지 복사", "이미지를 복사했습니다.", "이미지 복사 중…"),
}


async def bundle(included, cache, env):
    proc = await asyncio.create_subprocess_exec(
        "node", "--input-type=module", "--eval", BUILD, str(int(included)), cache,
        cwd=CLIENT, env=env, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
    )
    try:
        stdout, stderr = await asyncio.wait_for(proc.communicate(), 60)
        if proc.returncode or not stdout:
            raise RuntimeError(stderr.decode(errors="replace") or "Fixture bundle missing")
    finally:
        if proc.returncode is None:
            proc.kill()
            await proc.wait()
    return {name: base64.b64decode(contents) for name, contents in json.loads(stdout)}


async def drag(page, preview, start, end):
    box = await preview.bounding_box()
    assert box and box["width"] > 0 and box["height"] > 0
    for index, (x, y) in enumerate((start, end)):
        await page.mouse.move(box["x"] + box["width"] * x, box["y"] + box["height"] * y)
        if index == 0:
            await page.mouse.down()
    await page.mouse.up()


async def exercise(context, assets, lang, included):
    errors = []
    styles = "".join(f'<link rel="stylesheet" href="/{name}">' for name in assets if name.endswith(".css"))
    html = (f'<!doctype html><html lang="{lang}"><meta charset="utf-8">'
            f'<meta name="viewport" content="width=device-width, initial-scale=1">{styles}'
            '<link rel="icon" href="data:,"><div id="root"></div>'
            '<script type="module" src="/fixture.js"></script></html>')

    async def serve(route):
        url = route.request.url
        name = url.removeprefix(f"{ORIGIN}/")
        if route.request.method != "GET" or not url.startswith(f"{ORIGIN}/") or (name and name not in assets):
            errors.append(f"Unexpected request {url}")
            await route.abort()
            return
        mime = "text/javascript" if name.endswith(".js") else mimetypes.guess_type(name)[0]
        await route.fulfill(body=assets[name] if name else html, content_type=(mime or "application/octet-stream")
                            if name else "text/html", headers={"Content-Security-Policy": CSP})

    async def reject_socket(ws):
        errors.append("Unexpected WebSocket")
        await ws.close()

    await context.route("**/*", serve)
    await context.route_web_socket("**/*", reject_socket)
    page = await context.new_page()
    page.set_default_timeout(WAIT)
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.on("console", lambda msg: errors.append(msg.text) if msg.type == "error" else None)
    page.on("download", lambda _: errors.append("Unexpected download"))
    await page.add_init_script("""
      window.fixtureViolations = [];
      addEventListener("securitypolicyviolation", event => fixtureViolations.push(event.violatedDirective));
      Object.defineProperty(Navigator.prototype, "clipboard", {
        get() { fixtureViolations.push("Unexpected clipboard access"); throw new Error("Clipboard blocked"); }
      });
    """)
    await page.goto(f"{ORIGIN}/")
    remote = page.locator(".app .session-view .canvas-host canvas.remote-canvas")
    await expect(remote).to_be_visible()
    assert await page.evaluate("() => isSecureContext && !navigator.onLine && captureSessionFixture.lookups() === 0")

    panel = page.locator(".app .session-view .rete-region-capture")
    await expect(panel).to_have_count(0)
    await page.evaluate("() => { captureSessionFixture.allow(); captureSessionFixture.render(true); }")
    if included:
        async def subscribed():
            while not await page.evaluate("() => captureSessionFixture.subscribers() > 0"):
                await asyncio.sleep(0.05)
        await asyncio.wait_for(subscribed(), WAIT / 1000)
    await expect(panel).to_have_count(0)
    await page.evaluate("() => { captureSessionFixture.allow('disabled'); captureSessionFixture.enable(); }")
    await expect(panel).to_have_count(0)

    if included:
        title, line, crop, copy, copied, copying = LABELS[lang]
        preview = panel.get_by_role("img")
        status = panel.get_by_role("status")
        for kind in ("epoch", "canvas", "policy"):
            await page.evaluate("kind => captureSessionFixture.allow(kind)", kind)
            await expect(panel).to_have_count(0)
        await page.evaluate("() => captureSessionFixture.allow()")
        await expect(panel).to_have_accessible_name(title)
        await expect(panel.locator("..")).to_have_attribute("lang", lang)
        await expect(preview).to_be_visible()
        await panel.get_by_role("button", name=line).click()
        await drag(page, preview, (0.25, 0.5), (0.75, 0.5))
        await panel.get_by_role("button", name=crop).click()
        await drag(page, preview, (0.2, 0.2), (0.8, 0.8))
        copy_button = panel.get_by_role("button", name=copy)
        await copy_button.click()
        await expect(status).to_have_text(copied)
        commits = await page.evaluate("() => captureSessionFixture.commits()")
        assert len(commits) == 1 and commits[0]["annotated"], commits
        assert 90 <= commits[0]["width"] <= 100 and 43 <= commits[0]["height"] <= 52, commits

        for action in ("policy", "lookup", "hidden", "pagehide", "epoch", "transport",
                       "resize-restore", "same-height", "canvas", "view", "replace", "setting",
                       "queued", "disable", "remove", "clear", "unmount"):
            await page.evaluate("() => captureSessionFixture.hold()")
            await copy_button.click()
            await expect(status).to_have_text(copying)
            if action == "unmount":
                await page.evaluate("() => captureSessionFixture.unmount()")
            elif action == "queued":
                await page.wait_for_function("() => captureSessionFixture.preparing()")
                await page.evaluate("() => captureSessionFixture.denyBeforeEvent()")
            else:
                await page.evaluate("action => captureSessionFixture.interrupt(action)", action)
            await expect(panel).to_have_count(0)
            if action != "queued":
                assert await page.evaluate("() => captureSessionFixture.release()"), action
            assert await page.evaluate("() => captureSessionFixture.commits().length === 1"), action
            if action != "unmount":
                await page.evaluate("() => captureSessionFixture.restore()")
                await expect(panel).to_have_count(0)
                await page.evaluate("() => captureSessionFixture.allow()")
                await expect(preview).to_be_visible()
    else:
        await page.evaluate("() => captureSessionFixture.allow()")
        await expect(remote).to_be_visible()
        await expect(panel).to_have_count(0)
        assert await page.evaluate("() => captureSessionFixture.lookups() === 0")

    assert await page.evaluate("() => captureSessionFixture.subscribers() === 0 && !fixtureViolations.length")
    assert not errors, errors


async def run():
    with TemporaryDirectory(prefix="rete-region-capture-session-") as cache:
        env = {"PATH": os.environ.get("PATH", os.defpath), "HOME": cache, "TMPDIR": cache}
        bundles = {enabled: await bundle(enabled, cache, env) for enabled in (False, True)}
        icon = (CLIENT / "public" / "icon.svg").read_bytes()
        for assets in bundles.values():
            assets["icon.svg"] = icon
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(
                channel="chrome", headless=True, env=env, timeout=WAIT,
                args=["--disable-background-networking", "--disable-component-update", "--disable-sync",
                      "--host-resolver-rules=MAP * ~NOTFOUND", "--no-proxy-server",
                      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
            )
            try:
                for enabled, assets in bundles.items():
                    for lang in LABELS:
                        context = await browser.new_context(
                            viewport={"width": 320, "height": 800}, locale=lang, offline=True,
                            service_workers="block", accept_downloads=False,
                        )
                        try:
                            await asyncio.wait_for(exercise(context, assets, lang, enabled), 60)
                        finally:
                            await context.close()
            finally:
                await browser.close()


if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: PRD-598 real App synthetic capture in EN/KO and both build flags")
