"""Run the synthetic capture fixture in Chrome with in-memory assets and clipboard."""
import asyncio
import base64
import json
from pathlib import Path

CLIENT = Path(__file__).resolve().parents[2]
ORIGIN = "https://rete-region-capture.invalid"
BUNDLE = """
import { build } from 'vite';
const result = await build({
  configFile: false, envDir: false, publicDir: false, logLevel: 'silent',
  build: { write: false, modulePreload: false, cssCodeSplit: false, rolldownOptions: {
    input: 'tests/browser/region-capture.js',
    output: { entryFileNames: 'fixture.js', assetFileNames: 'fixture[extname]' }
  } }
});
console.log(JSON.stringify(Object.fromEntries(result.output.map((item) =>
  ['/' + item.fileName, Buffer.from(item.type === 'chunk' ? item.code : item.source).toString('base64')]
))));
"""
PAGE = """<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,">
<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/fixture.css">
<div id="root" style="width:178px;--primary:#005b9b;--border-2:#506174;"></div>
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
    require(set(files) == {"/fixture.js", "/fixture.css"}, "Unexpected assets")
    return {path: base64.b64decode(body) for path, body in files.items()}


async def drag(page, canvas, start, end):
    bounds = await canvas.bounding_box()
    require(bounds and bounds["width"] == 160 and bounds["height"] == 80, "Preview must be scaled")
    await page.mouse.move(bounds["x"] + start[0], bounds["y"] + start[1])
    await page.mouse.down()
    await page.mouse.move(bounds["x"] + end[0], bounds["y"] + end[1])
    await page.mouse.up()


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

    async def inspect():
        return await page.evaluate("captureFixture.inspect()")

    status = page.get_by_role("status")
    copy = page.get_by_role("button", name="Copy image")
    for mode, reason in [
        ("watermark", "watermark"), ("unknown", "protection"), ("module", "modules"),
        ("consent", "consent"), ("policy", "policy"), ("oversize", "size"),
    ]:
        await page.evaluate("(mode) => captureFixture.show(mode)", mode)
        data = await inspect()
        require(data["preview"] == [0, 0, True] and data["draws"] == data["prepares"] == 0,
                "Denied preview read pixels or prepared a copy")
        require(await copy.is_disabled() and reason in await status.inner_text(), "Denial reason missing")

    await page.evaluate("captureFixture.show()")
    canvas = page.get_by_role("img", name="Synthetic capture preview")
    require((await inspect())["prepares"] == 0, "Preview triggered automatic copy")
    await copy.click()
    await page.get_by_text("Image copied.", exact=True).wait_for()
    data = await inspect()
    require(data["result"]["size"] == [320, 160] and data["borrowedSize"] == [0, 0],
            "Whole copy or temporary canvas cleanup failed")

    await drag(page, canvas, (90, 60), (40, 10))
    await page.get_by_role("button", name="Draw line").click()
    await drag(page, canvas, (45, 20), (75, 20))
    await page.get_by_role("button", name="Draw rectangle").click()
    await drag(page, canvas, (60, 25), (80, 45))
    await copy.click()
    await page.wait_for_function("captureFixture.inspect().commits === 2")
    data = await inspect()
    require(data["result"] == {
        "size": [100, 100], "origin": [36, 68, 136, 255],
        "mark": [0, 91, 155, 255], "rectangle": [0, 91, 155, 255],
    }, "Cropped pixels or frame-relative annotations are wrong")

    draws = (await inspect())["draws"]
    await page.evaluate("captureFixture.delay()")
    await copy.click()
    await page.wait_for_function("captureFixture.inspect().prepares === 3")
    require((await inspect())["draws"] == draws, "Copy preparation read pixels")
    await page.evaluate("captureFixture.revoke()")
    await page.get_by_text("Capture requires explicit session consent.").wait_for()
    await page.evaluate("captureFixture.complete()")
    data = await inspect()
    require(data["aborted"] and not data["subscribed"] and data["preview"] == [0, 0, True]
            and data["commits"] == 2 and data["draws"] == draws, "Revoked copy processed pixels")

    for action in ("replace", "endSession", "unmount"):
        await page.evaluate("captureFixture.show()")
        await page.evaluate("(action) => captureFixture[action]()", action)
        data = await inspect()
        require(data["preview"] == (None if action == "unmount" else [0, 0, True])
                and not data["subscribed"], "Surface or session cleanup failed")

    await page.evaluate("captureFixture.show('allow', 'ko')")
    await page.get_by_role("button", name="취소").click()
    await page.get_by_text("캡처를 취소했습니다.").wait_for()
    data = await inspect()
    require(data["preview"] == [0, 0, True] and not data["subscribed"], "Cancel retained a capture")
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
    print("PASS: synthetic region capture, annotation, policy, and cleanup")


if __name__ == "__main__":
    asyncio.run(main())
