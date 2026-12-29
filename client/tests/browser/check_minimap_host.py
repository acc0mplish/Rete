"""Exercise CanvasHost with generated frames and an offline Chrome context."""

import asyncio
import base64
import json
from pathlib import Path
from tempfile import TemporaryDirectory

CLIENT = Path(__file__).resolve().parents[2]
ORIGIN = "https://rete-minimap-host.invalid"
BUNDLE = r"""
import { build } from "vite";
const routes = "\0fixture-routes", backend = "\0fixture-backend";
const result = await build({
  configFile: false, envFile: false, publicDir: false, cacheDir: process.argv[1],
  logLevel: "error", css: { postcss: { plugins: [] } },
  oxc: { jsx: { runtime: "automatic" } },
  define: { "import.meta.env.VITE_RETE_MINIMAP": '"1"' },
  plugins: [{
    name: "offline-minimap-runtime", enforce: "pre",
    resolveId(id) {
      if (id === "virtual:rete-module-routes") return routes;
      if (id === "./console-worker?worker") return "\0fixture-worker";
      if (id === "./backend/web" || id === "./backend/tauri") return backend;
    },
    load(id) {
      if (id === "\0fixture-worker") return 'export default class { constructor() { throw Error("No fixture media worker"); } }';
      if (id === routes) return 'export const BUILD_PROFILE = "full", EXCLUDED_MODULE_IDS = [], ACTIVE_MODULE_ROUTES = [];';
      if (id === backend) return 'export const webBackend = () => ({kind: "web"}); export const tauriBackend = () => { throw Error("No native runtime"); };';
    },
  }],
  build: { write: false, modulePreload: false, cssCodeSplit: false, assetsInlineLimit: () => true,
    rolldownOptions: {
      input: "tests/browser/minimap-host.js",
      output: { codeSplitting: false, entryFileNames: "fixture.js", assetFileNames: "fixture[extname]" },
    },
  },
});
console.log(JSON.stringify(Object.fromEntries(result.output.map(item =>
  ["/" + item.fileName, Buffer.from(item.type === "chunk" ? item.code : item.source).toString("base64")]
))));
"""
PAGE = """<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,">
<link rel="stylesheet" href="/fixture.css">
<style>
#root { position: relative; width: 300px; height: 220px }
.canvas-host { width: 100%; height: 100%; overflow: auto }
.canvas-host > div { width: 960px; height: 540px }
</style>
<div id="root"></div><script type="module" src="/fixture.js"></script>"""


async def bundle():
    with TemporaryDirectory(prefix="rete-minimap-host-") as cache:
        process = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", BUNDLE, cache, cwd=CLIENT,
            stdout=asyncio.subprocess.PIPE,
        )
        try:
            output, _ = await asyncio.wait_for(process.communicate(), 45)
            assert process.returncode == 0, "Fixture bundle failed"
        finally:
            if process.returncode is None:
                process.kill()
                await process.wait()
    files = json.loads(output)
    assert set(files) == {"/fixture.js", "/fixture.css"}, files.keys()
    return {path: base64.b64decode(body) for path, body in files.items()}


async def exercise(context, files):
    responses = {
        ORIGIN + "/": ("text/html", PAGE),
        ORIGIN + "/fixture.js": ("text/javascript", files["/fixture.js"]),
        ORIGIN + "/fixture.css": ("text/css", files["/fixture.css"]),
    }
    violations = []

    async def route_asset(route):
        reply = responses.pop(route.request.url, None) if route.request.method == "GET" else None
        if reply is None:
            violations.append(route.request.url)
            await route.abort()
            return
        content_type, body = reply
        await route.fulfill(body=body, content_type=content_type, headers={
            "Content-Security-Policy": "default-src 'none'; script-src 'self'; "
            "style-src 'self' 'unsafe-inline'; img-src data:; font-src data:",
        })

    async def reject_socket(socket):
        violations.append(socket.url)
        await socket.close()

    await context.route("**/*", route_asset)
    await context.route_web_socket("**/*", reject_socket)
    page = await context.new_page()
    page.set_default_timeout(5_000)
    page.on("pageerror", lambda error: violations.append(str(error)))
    await page.goto(ORIGIN)
    await page.wait_for_function("!!window.minimapHost")

    async def act(name):
        return await page.evaluate("name => minimapHost.act(name)", name)

    async def inspect():
        return await page.evaluate("minimapHost.inspect()")

    async def location_only(draws):
        await page.locator(".rete-viewport-minimap-window").wait_for()
        data = await inspect()
        assert data["draws"] == draws and data["attached"] and data["location"], data
        assert not data["visible"] and data["cleared"] and data["subscribers"] == 0, data

    async def approve(draws):
        await act("approve")
        await page.wait_for_function("minimapHost.inspect().visible")
        data = await inspect()
        assert data["draws"] == draws and data["subscribers"] == 1, data
        assert data["pixel"] == [36, 68, 136, 255], data

    await act("ko")
    await page.locator(".rete-viewport-minimap").wait_for(state="hidden")
    await act("enable")
    korean = page.get_by_role("group", name="\ubdf0\ud3ec\ud2b8 \ubbf8\ub2c8\ub9f5")
    await korean.wait_for()
    await location_only(0)
    await approve(1)
    await korean.press("End")
    await page.wait_for_function("minimapHost.inspect().scroll.every(value => value > 0)")
    await korean.click(position={"x": 4, "y": 4})
    await page.wait_for_function("minimapHost.inspect().scroll.every(value => value === 0)")
    revoked = await act("revoke")
    assert revoked["cleared"] and not revoked["visible"] and revoked["subscribers"] == 0, revoked
    await location_only(1)

    await act("en")
    await page.get_by_role("group", name="Viewport minimap").wait_for()
    for draws, action in enumerate(("replace-session", "reconnect", "replace-source", "withdraw"), 2):
        await approve(draws)
        cleared = await act(action)
        assert cleared["cleared"] and not cleared["visible"], (action, cleared)
        await location_only(draws)

    draws = 5
    for blocked, restored in (
        ("minimize", "restore"), ("grid", "session"), ("application", "desktop"),
        ("unzoom", "zoom"), ("disable", "enable"),
    ):
        draws += 1
        await approve(draws)
        await act(blocked)
        await page.locator(".rete-viewport-minimap").wait_for(state="hidden")
        data = await inspect()
        assert data["cleared"] and data["subscribers"] == 0 and data["draws"] == draws, data
        await act("withdraw")
        await act(restored)
        await location_only(draws)
    await approve(draws + 1)
    await act("remove-provider")
    await location_only(draws + 1)
    assert not responses and not violations, (responses.keys(), violations)


async def main():
    if not __debug__:
        raise SystemExit("Run without Python optimization")
    from playwright.async_api import async_playwright

    files = await bundle()
    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch(channel="chrome", headless=True, args=[
            "--disable-background-networking", "--disable-component-update", "--disable-sync",
            "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND",
        ])
        try:
            context = await browser.new_context(service_workers="block", viewport={"width": 320, "height": 600})
            await asyncio.wait_for(exercise(context, files), 45)
        finally:
            await browser.close()
    print("PASS: KO/EN CanvasHost minimap approval, replacement, revocation and restrictions")


if __name__ == "__main__":
    asyncio.run(main())
