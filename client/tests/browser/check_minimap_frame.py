"""Exercise the synthetic minimap in Chrome with all requests intercepted."""
import asyncio
import base64
import json
from pathlib import Path

CLIENT = Path(__file__).resolve().parents[2]
ORIGIN = "https://rete-minimap.invalid"
BUNDLE = """
import { build } from 'vite';
const result = await build({
  configFile: false, envDir: false, publicDir: false, logLevel: 'silent',
  build: { write: false, modulePreload: false, cssCodeSplit: false, rolldownOptions: {
    input: 'tests/browser/minimap-frame.js',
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

    async def wait_for_visibility(expected):
        async def poll():
            while await page.evaluate("minimapFixture.inspect().visible") is not expected:
                await asyncio.sleep(0.01)

        try:
            await asyncio.wait_for(poll(), 5)
        except asyncio.TimeoutError as error:
            raise AssertionError(
                f"Timed out waiting for minimap visibility to become {expected}") from error

    await page.goto(ORIGIN)
    await page.evaluate("minimapFixture.prepare('geometry', 2, true, 'ko')")
    control = page.get_by_role("group", name="뷰포트 미니맵")
    await control.wait_for()
    require(await page.evaluate("minimapFixture.inspect()") ==
            {"draws": 0, "visible": False, "size": None}, "Default minimap drew a frame")
    bounds = await control.bounding_box()
    require(bounds and bounds["x"] >= 0 and bounds["x"] + bounds["width"] <= 320,
            "Narrow minimap is clipped")
    await control.press("End")
    require(await page.locator("#host").evaluate("(el) => el.scrollLeft > 0 && el.scrollTop > 0"),
            "Keyboard navigation did not pan")
    await control.click(position={"x": 1, "y": 1})
    require(await page.locator("#host").evaluate("(el) => el.scrollLeft === 0 && el.scrollTop === 0"),
            "Click navigation did not pan")
    await page.mouse.move(bounds["x"] + 1, bounds["y"] + 1)
    await page.mouse.down()
    await page.mouse.move(bounds["x"] + bounds["width"], bounds["y"] + bounds["height"], steps=4)
    await page.mouse.up()
    require(await page.locator("#host").evaluate("(el) => el.scrollLeft > 0 && el.scrollTop > 0"),
            "Drag navigation did not pan")

    await page.evaluate("minimapFixture.prepare('approved')")
    await wait_for_visibility(True)
    require(await page.evaluate("minimapFixture.inspect()") ==
            {"draws": 1, "visible": True, "size": [144, 81]}, "Wrong scaled overview")
    require(await page.evaluate("minimapFixture.withdraw()") ==
            {"draws": 1, "visible": False, "size": [0, 0]}, "Withdrawal did not clear immediately")
    await page.evaluate("minimapFixture.prepare('approved')")
    await wait_for_visibility(True)
    await page.evaluate("minimapFixture.replace()")
    await wait_for_visibility(False)
    require(await page.evaluate("minimapFixture.inspect()") ==
            {"draws": 2, "visible": False, "size": [0, 0]}, "Replacement retained or redrew pixels")

    for zoom, active in ((1, True), (0.75, True), (2, False)):
        await page.evaluate("minimapFixture.prepare('approved')")
        await wait_for_visibility(True)
        draws = await page.evaluate("minimapFixture.inspect().draws")
        await page.evaluate("([zoom, active]) => minimapFixture.deactivate(zoom, active)", [zoom, active])
        require(await page.evaluate("minimapFixture.inspect()") ==
                {"draws": draws, "visible": False, "size": None}, "Inactive overview remained")
        await page.evaluate("([zoom, active]) => minimapFixture.prepare('approved', zoom, active)",
                            [zoom, active])
        require(await page.evaluate("minimapFixture.inspect().draws") == draws,
                "Inactive overview drew a frame")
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
            context = await browser.new_context(
                service_workers="block", viewport={"width": 320, "height": 600},
            )
            await asyncio.wait_for(exercise(context, files), 30)
        finally:
            await browser.close()
    print("PASS: synthetic minimap approval, withdrawal, replacement, and navigation")


if __name__ == "__main__":
    asyncio.run(main())
