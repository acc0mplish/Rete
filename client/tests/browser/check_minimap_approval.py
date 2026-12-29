"""Exercise the real minimap with a synthetic capture approval in Chrome."""
import asyncio
import base64
import json
from pathlib import Path

CLIENT = Path(__file__).resolve().parents[2]
ORIGIN = "https://rete-minimap-approval.invalid"
BUNDLE = """
import { build } from 'vite';
const result = await build({
  configFile: false, envDir: false, publicDir: false, logLevel: 'silent',
  build: { write: false, modulePreload: false, cssCodeSplit: false, rolldownOptions: {
    input: 'tests/browser/minimap-approval.js',
    output: { entryFileNames: 'fixture.js', assetFileNames: 'fixture[extname]' }
  } }
});
console.log(JSON.stringify(Object.fromEntries(result.output.map((item) =>
  ['/' + item.fileName, Buffer.from(item.type === 'chunk' ? item.code : item.source).toString('base64')]
))));
"""
PAGE = """<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,">
<link rel="stylesheet" href="/fixture.css">
<div style="position:relative;height:280px">
  <div id="host" style="width:100%;height:100%;overflow:auto"></div>
  <div id="root"></div>
</div>
<script type="module" src="/fixture.js"></script>"""
BRIDGED = {"consent", "module", "policy", "protection", "watermark", "inactive"}


def require(condition, message):
    if not condition:
        raise AssertionError(message)


async def bundle():
    process = await asyncio.create_subprocess_exec(
        "node", "--input-type=module", "--eval", BUNDLE, cwd=CLIENT,
        stdout=asyncio.subprocess.PIPE,
    )
    try:
        output, _ = await asyncio.wait_for(process.communicate(), 30)
        require(process.returncode == 0, "Could not bundle the synthetic fixture")
    finally:
        if process.returncode is None:
            process.kill()
            await process.wait()
    files = json.loads(output)
    require(set(files) == {"/fixture.js", "/fixture.css"}, "Unexpected fixture assets")
    return {path: base64.b64decode(body) for path, body in files.items()}


async def exercise(context, files):
    pending = {
        ORIGIN + "/": ("text/html", PAGE),
        ORIGIN + "/fixture.js": ("text/javascript", files["/fixture.js"]),
        ORIGIN + "/fixture.css": ("text/css", files["/fixture.css"]),
    }
    violations = []

    async def route_asset(route):
        response = pending.pop(route.request.url, None) if route.request.method == "GET" else None
        if response is None:
            violations.append(route.request.url)
            await route.abort()
            return
        content_type, body = response
        await route.fulfill(
            body=body, content_type=content_type,
            headers={"Content-Security-Policy": "default-src 'none'; script-src 'self'; "
                     "style-src 'self' 'unsafe-inline'; img-src data:"},
        )

    async def reject_socket(socket):
        violations.append(socket.url)
        await socket.close()

    await context.route("**/*", route_asset)
    await context.route_web_socket("**/*", reject_socket)
    page = await context.new_page()
    page.set_default_timeout(5_000)
    page.on("pageerror", lambda error: violations.append(str(error)))
    await page.goto(ORIGIN)

    async def show(mode="approved", language="en"):
        await page.evaluate("([mode, language]) => minimapFixture.show(mode, language)", [mode, language])

    async def inspect():
        return await page.evaluate("minimapFixture.inspect()")

    await show("approved", "ko")
    await page.get_by_role("group", name="뷰포트 미니맵").wait_for()
    await page.wait_for_function("minimapFixture.inspect().visible")
    data = await inspect()
    require(data == {"draws": 1, "visible": True, "size": [144, 81], "location": True,
                     "subscribed": True, "sourceVisible": True},
            "Approved Korean minimap did not draw the synthetic frame once")
    pixel = await page.evaluate("""() => {
      const canvas = document.querySelector(".rete-viewport-minimap-frame");
      return Array.from(canvas.getContext("2d").getImageData(0, 0, 1, 1).data);
    }""")
    require(pixel == [36, 68, 136, 255], "Synthetic pixels were not copied into the minimap")
    data = await page.evaluate("minimapFixture.revokeConsent()")
    require(data == {"draws": 1, "visible": False, "size": [0, 0], "location": True,
                     "subscribed": False, "sourceVisible": True},
            "Korean revocation did not clear pixels immediately")

    await show("approved", "en")
    await page.get_by_role("group", name="Viewport minimap").wait_for()
    await page.wait_for_function("minimapFixture.inspect().visible")
    baseline = (await inspect())["draws"]
    require(baseline == 2, "New approval did not draw once")
    for mode in ("consent", "module", "policy", "protection", "watermark", "inactive",
                 "mismatch-session", "mismatch-surface", "foreign", "empty"):
        await show(mode, "en")
        await page.locator(".rete-viewport-minimap-window").wait_for()
        data = await inspect()
        require(data["draws"] == baseline and not data["visible"] and not data["subscribed"],
                f"Denied mode {mode} read pixels or kept a subscription")
        expected = [0, 0] if mode in BRIDGED else None
        require(data["size"] == expected, f"Denied mode {mode} rendered a frame")
        require(data["location"] and data["sourceVisible"], f"Denied mode {mode} lost location or used visibility")

    for action in ("revokeConsent", "changePermission", "changeScope", "protect",
                   "endSession", "replaceSurface", "invalidate"):
        await show("approved", "en")
        await page.wait_for_function("minimapFixture.inspect().visible")
        before = (await inspect())["draws"]
        data = await page.evaluate(f"minimapFixture.{action}()")
        require(data["draws"] == before and not data["visible"] and data["size"] == [0, 0]
                and not data["subscribed"] and data["location"],
                f"{action} did not clear pixels immediately")

    await show("approved", "en")
    await page.wait_for_function("minimapFixture.inspect().visible")
    before = (await inspect())["draws"]
    await page.evaluate("minimapFixture.removeSurface()")
    await page.wait_for_function("!minimapFixture.inspect().visible")
    data = await inspect()
    require(data["draws"] == before and data["size"] == [0, 0]
            and not data["subscribed"] and data["location"], "Removed received canvas retained pixels")
    require(not pending and not violations, f"Unexpected browser activity: {violations}")


async def main():
    from playwright.async_api import async_playwright

    files = await bundle()
    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch(
            channel="chrome", headless=True,
            args=["--disable-background-networking", "--disable-component-update",
                  "--disable-sync", "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND"],
        )
        try:
            context = await browser.new_context(service_workers="block", viewport={"width": 320, "height": 600})
            await asyncio.wait_for(exercise(context, files), 30)
        finally:
            await browser.close()
    print("PASS: minimap capture approval, denial, revocation, and location-only fallback")


if __name__ == "__main__":
    asyncio.run(main())
