"""Check PRD-374 with installed Vite and Playwright Chrome on loopback."""

import asyncio
import os
import re
from contextlib import suppress
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

CLIENT = Path(__file__).resolve().parents[2]
TIMEOUT_MS = 5_000
KEY = "rete.ui.workspace-layout.v1"
DEFAULT_ORDER = [1, 2, 3, 4, 5]
MOVED_ORDER = [2, 1, 3, 4, 5]
VITE_SERVER = r"""
import { createServer } from "node:http";
import { build } from "vite";
const result = await build({
  configFile: false, envFile: false, publicDir: false,
  cacheDir: process.argv[1], logLevel: "error",
  css: { postcss: { plugins: [] } },
  oxc: { jsx: { runtime: "automatic" } },
  build: {
    write: false, modulePreload: false, cssCodeSplit: false,
    assetsInlineLimit: () => true,
    rolldownOptions: {
      input: "tests/browser/workspace-order.js",
      output: { codeSplitting: false, entryFileNames: "fixture.js", assetFileNames: "fixture[extname]" },
    },
  },
});
const files = new Map(result.output.map((item) => [
  "/" + item.fileName, item.type === "chunk" ? item.code : item.source,
]));
if (!files.has("/fixture.js") || !files.has("/fixture.css")) {
  throw new Error("Missing workspace fixture bundle");
}
const document = '<!doctype html><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width, initial-scale=1">' +
  '<link rel="icon" href="data:,"><link rel="stylesheet" href="/fixture.css">' +
  '<div id="root"></div><script type="module" src="/fixture.js"></script>';
const types = {
  "/": "text/html", "/home": "text/html",
  "/fixture.js": "text/javascript", "/fixture.css": "text/css",
};
const server = createServer((req, res) => {
  if (req.method !== "GET" || req.headers.host !== "127.0.0.1:" + server.address().port ||
      req.headers.cookie || req.headers.authorization || !Object.hasOwn(types, req.url)) {
    res.writeHead(403).end();
    return;
  }
  res.writeHead(200, {
    "Content-Type": types[req.url] + "; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'none'; script-src 'self'; " +
      "style-src 'self' 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'",
  }).end(files.get(req.url) ?? document);
});
server.listen(0, "127.0.0.1", () => console.log(server.address().port));
"""


async def check_width(page):
    assert await page.evaluate("""() => {
      const panel = document.querySelector(".workspace-layout");
      return innerWidth === 320 && document.documentElement.scrollWidth <= innerWidth &&
        panel.scrollWidth <= panel.clientWidth;
    }"""), "Workspace preview overflows the 320px viewport"


async def check_preview(page, order, columns):
    grid = page.locator(".workspace-layout-slots")
    await expect(grid).to_be_visible()
    await expect(grid.locator("span")).to_have_text([str(slot) for slot in order])
    assert await grid.evaluate(
        "(grid) => getComputedStyle(grid).gridTemplateColumns.split(/\\s+/).length"
    ) == columns, f"Expected {columns} rendered columns"
    await check_width(page)


async def exercise(context, origin, lang):
    allowed = {origin + path for path in ("/", "/home", "/fixture.js", "/fixture.css")}
    failures = []

    async def restrict(route):
        request = route.request
        if request.method == "GET" and request.url in allowed:
            await route.continue_()
        else:
            failures.append("Unexpected HTTP request")
            await route.abort()

    async def reject_socket(socket):
        failures.append("Unexpected WebSocket")
        await socket.close()

    await context.route("**/*", restrict)
    await context.route_web_socket("**/*", reject_socket)
    context.set_default_timeout(TIMEOUT_MS)
    page = await context.new_page()
    page.on("pageerror", lambda error: failures.append(str(error)))
    page.on("console", lambda message: failures.extend([message.text] if message.type == "error" else []))

    pattern = re.compile("[가-힣]" if lang == "ko" else r"^[ -~]*[A-Za-z][ -~]*$")
    await page.goto(origin + "/")
    await expect(page.locator("html")).to_have_attribute("lang", lang)
    summary = page.locator(".workspace-layout > summary")
    await expect(summary).to_have_text(pattern)
    await summary.press("Enter")

    slot = page.get_by_role("combobox").and_(page.get_by_test_id("workspace-slot"))
    earlier = page.get_by_test_id("workspace-earlier")
    later = page.get_by_test_id("workspace-later")
    save = page.get_by_test_id("workspace-save")
    restore = page.get_by_test_id("workspace-restore")
    for control in (slot, earlier, later, save, restore):
        await expect(control).to_be_visible()
        await expect(control).to_have_accessible_name(pattern)

    await check_preview(page, DEFAULT_ORDER, 3)
    await slot.select_option("1")
    await expect(earlier).to_be_disabled()
    await later.press("Enter")
    await check_preview(page, MOVED_ORDER, 3)
    assert await page.evaluate("(key) => localStorage.getItem(key)", KEY) is None
    await save.click()
    saved = {"version": 2, "columns": 3, "tabCount": 5, "order": MOVED_ORDER}
    assert await page.evaluate("(key) => JSON.parse(localStorage.getItem(key))", KEY) == saved

    await page.goto(origin + "/home")
    await page.reload()
    await expect(page.locator("html")).to_have_attribute("lang", lang)
    await summary.press("Enter")
    await expect(slot).to_have_count(0)
    await expect(save).to_have_count(0)
    await expect(page.locator(".workspace-layout-slots")).to_have_count(0)
    await restore.click()
    await check_preview(page, MOVED_ORDER, 3)

    legacy = {"version": 1, "columns": 2, "tabCount": 4}
    await page.evaluate("([key, value]) => localStorage.setItem(key, JSON.stringify(value))",
                        [KEY, legacy])
    await restore.click()
    await check_preview(page, [1, 2, 3, 4], 2)

    invalid_message = ("저장된 배치가 올바르지 않습니다." if lang == "ko"
                       else "The saved layout is invalid.")
    for invalid in ({**saved, "order": [2, 2, 3, 4, 5]}, {**saved, "extra": True}):
        await page.evaluate("([key, value]) => localStorage.setItem(key, JSON.stringify(value))",
                            [KEY, invalid])
        await restore.click()
        await expect(page.get_by_role("status")).to_have_text(invalid_message)
        await expect(page.locator(".workspace-layout-slots")).to_have_count(0)
        await check_width(page)
    assert not failures, failures


async def run():
    with TemporaryDirectory(prefix="rete-workspace-order-") as directory:
        environment = {name: directory for name in ("HOME", "USERPROFILE", "TMPDIR")}
        environment["PATH"] = os.environ.get("PATH", os.defpath)
        process = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", VITE_SERVER, directory,
            cwd=CLIENT, env=environment, stdout=asyncio.subprocess.PIPE,
        )
        try:
            port = int(await asyncio.wait_for(process.stdout.readline(), timeout=30))
            async with async_playwright() as playwright:
                browser = await playwright.chromium.launch(
                    channel="chrome", headless=True, env=environment, timeout=TIMEOUT_MS,
                    args=["--disable-background-networking", "--disable-component-update",
                          "--disable-sync", "--no-proxy-server",
                          "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
                          "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
                )
                try:
                    for lang, locale in (("ko", "ko-KR"), ("en", "en-US")):
                        context = await browser.new_context(
                            locale=locale, service_workers="block",
                            viewport={"width": 320, "height": 800},
                        )
                        try:
                            await asyncio.wait_for(exercise(context, f"http://127.0.0.1:{port}", lang), 60)
                        finally:
                            await context.close()
                finally:
                    await browser.close()
        finally:
            if process.returncode is None:
                with suppress(ProcessLookupError):
                    process.kill()
            await process.wait()


if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: workspace order, home restore, legacy and invalid storage in KO/EN at 320px")
