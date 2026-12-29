"""Check the real local navigation display in isolated Chrome contexts."""

import asyncio
import os
from contextlib import suppress
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

CLIENT = Path(__file__).resolve().parents[2]
TIMEOUT_MS = 5_000
VITE_SERVER = r"""
import { createServer } from "node:http";
import { build } from "vite";

const routes = "\0virtual:rete-module-routes";
const backend = "\0fixture-web-backend";
const config = {
  configFile: false, envFile: false, publicDir: false,
  cacheDir: process.argv[1], logLevel: "error",
  css: { postcss: { plugins: [] } },
  oxc: { jsx: { runtime: "automatic" } },
  plugins: [{
    name: "navigation-only-runtime", enforce: "pre",
    resolveId(id) {
      if (id === "./riv-module.ts") return "virtual:navigation-no-riv";
      if (id === "virtual:rete-module-routes") return routes;
      if (id === "./backend/web" || id === "./backend/tauri") return backend;
    },
    load(id) {
      if (id === "virtual:navigation-no-riv") return "export const rivBackend = Promise.resolve(null);";
      if (id === backend) return 'export const tauriBackend = () => {throw Error("no desktop")}; export const webBackend = () => ({ kind: "web" });';
      if (id === routes) return 'export const BUILD_PROFILE = "full"; export const EXCLUDED_MODULE_IDS = []; export const ACTIVE_MODULE_ROUTES = [];';
    },
  }],
  build: {
    write: false, modulePreload: false, cssCodeSplit: false,
    assetsInlineLimit: () => true,
    rolldownOptions: {
      input: "tests/browser/keystroke-display.js",
      output: { codeSplitting: false, entryFileNames: "fixture.js", assetFileNames: "fixture[extname]" },
    },
  },
};
const buildWithFlag = (value) => build({
  ...config, define: { "import.meta.env.VITE_RETE_KEYSTROKE": JSON.stringify(value) },
});
const disabled = await buildWithFlag("0");
if (disabled.output.some((item) => item.type === "chunk" &&
    (item.code.includes("Show navigation keys") || item.code.includes("keystroke-display-status")))) {
  throw new Error("Navigation teaching UI survived the disabled build");
}
const result = await buildWithFlag("1");
const files = new Map(result.output.map((item) => [
  "/" + item.fileName, item.type === "chunk" ? item.code : item.source,
]));
if (!files.has("/fixture.js") || !files.has("/fixture.css")) throw new Error("Missing navigation display fixture bundle");
files.set("/", '<!doctype html><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width, initial-scale=1">' +
  '<link rel="icon" href="data:,"><link rel="stylesheet" href="/fixture.css">' +
  '<div id="root"></div><script type="module" src="/fixture.js"></script>');
const types = { "/": "text/html", "/fixture.js": "text/javascript", "/fixture.css": "text/css" };
const server = createServer((req, res) => {
  if (req.method !== "GET" || req.headers.host !== "127.0.0.1:" + server.address().port ||
      req.headers.cookie || req.headers.authorization || !Object.hasOwn(types, req.url)) {
    return res.writeHead(403).end();
  }
  res.writeHead(200, {
    "Content-Type": types[req.url] + "; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'none'; script-src 'self'; " +
      "style-src 'self' 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'",
  }).end(files.get(req.url));
});
server.listen(0, "127.0.0.1", () => console.log(server.address().port));
"""


COPY = {
    "en": ("Show navigation keys", "Left arrow", "Page Down"),
    "ko": ("탐색 키 표시", "왼쪽 방향키", "페이지 아래로"),
}


async def exercise(context, origin, lang):
    allowed = {origin + path for path in ("/", "/fixture.js", "/fixture.css")}
    failures = []

    async def restrict(route):
        if route.request.method == "GET" and route.request.url in allowed:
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
    await page.goto(origin + "/")
    name, left, page_down = COPY[lang]
    primary = page.locator("#primary")
    toggle = primary.get_by_role("button", name=name)
    status = primary.get_by_role("status")
    secondary = page.locator("#secondary").get_by_role("button", name=name)
    await expect(page.locator("html")).to_have_attribute("lang", lang)
    await expect(toggle).to_have_attribute("aria-pressed", "false")
    await expect(page.get_by_role("button", name=name)).to_have_count(2)

    await toggle.focus()
    await page.keyboard.press("ArrowLeft")
    await expect(status).to_be_empty()
    await toggle.click()
    await expect(toggle).to_have_attribute("aria-pressed", "true")
    await expect(secondary).to_have_attribute("aria-pressed", "false")

    for key in ("a", "7", "!", "Shift", "Shift+ArrowLeft", "Control+ArrowLeft"):
        await page.keyboard.press(key)
        await expect(status).to_be_empty()
    await toggle.dispatch_event("keydown", {"key": "ArrowLeft", "keyCode": 37})
    await expect(status).to_be_empty()

    await page.keyboard.press("ArrowLeft")
    await expect(status).to_have_text(left)
    assert await page.evaluate("document.documentElement.scrollWidth === innerWidth")
    await expect(status).to_be_empty(timeout=2500)
    await page.keyboard.press("PageDown")
    await expect(status).to_have_text(page_down)

    for target in (
        primary.get_by_label("Local password"),
        primary.get_by_role("button", name="Other toolbar control"),
        page.locator("canvas"),
        secondary,
    ):
        await target.focus()
        await page.keyboard.press("ArrowLeft")
        await expect(status).to_be_empty()
    await expect(page.locator("#secondary").get_by_role("status")).to_be_empty()

    await toggle.focus()
    await page.keyboard.press("ArrowLeft")
    await expect(status).to_have_text(left)
    await page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
    await expect(status).to_be_empty(timeout=500)
    await page.keyboard.press("ArrowLeft")
    await expect(status).to_have_text(left)
    await toggle.press("Space")
    await expect(toggle).to_have_attribute("aria-pressed", "false")
    await expect(status).to_be_empty()
    assert await page.evaluate("localStorage.length === 0 && sessionStorage.length === 0")
    assert not failures, failures


async def run():
    with TemporaryDirectory(prefix="rete-keystroke-display-") as directory:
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
                            locale=locale, service_workers="block", reduced_motion="reduce",
                            viewport={"width": 320, "height": 800},
                        )
                        await asyncio.wait_for(
                            exercise(context, f"http://127.0.0.1:{port}", lang), 30,
                        )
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
    print("PASS: isolated Korean and English local navigation display")
