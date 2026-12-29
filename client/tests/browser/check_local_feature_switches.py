"""Smoke-check PRD-372 and PRD-373 Settings in Chrome using Vite and Playwright."""

import asyncio
import os
import re
from contextlib import suppress
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect


CLIENT = Path(__file__).resolve().parents[2]
TOOLS = ("minimap", "history", "workspace", "snippets", "power-state")
FLAGS = ("MINIMAP", "LOCAL_HISTORY", "WORKSPACE_LAYOUT", "LOCAL_SNIPPETS", "LOCAL_POWER")
TIMEOUT_MS = 5_000
VITE_SERVER = r"""
import { createServer } from "node:http";
import { build } from "vite";

const routes = "\0virtual:rete-module-routes";
const backend = "\0fixture-web-backend";
const result = await build({
  configFile: false, envFile: false, publicDir: false,
  cacheDir: process.argv[1], logLevel: "error",
  css: { postcss: { plugins: [] } },
  oxc: { jsx: { runtime: "automatic" } },
  plugins: [{
    name: "settings-only-runtime", enforce: "pre",
    resolveId(id) {
      if (id === "virtual:rete-module-routes") return routes;
      if (id === "./backend/web" || id === "./backend/tauri") return backend;
    },
    load(id) {
      if (id === backend) return 'export const tauriBackend = () => {throw Error("no desktop")}; export const webBackend = () => ({ kind: "web", loadWallpaper: async () => "smoke" });';
      if (id === routes) return `
        export const BUILD_PROFILE = "full";
        export const EXCLUDED_MODULE_IDS = [];
        export const ACTIVE_MODULE_ROUTES = [];
      `;
    },
  }],
  build: {
    write: false, modulePreload: false, cssCodeSplit: false,
    assetsInlineLimit: () => true,
    rolldownOptions: {
      input: "tests/browser/local-feature-switches.js",
      output: { codeSplitting: false, entryFileNames: "fixture.js", assetFileNames: "fixture[extname]" },
    },
  },
});
const files = new Map(result.output.map((item) => [
  "/" + item.fileName, item.type === "chunk" ? item.code : item.source,
]));
if (!files.has("/fixture.js") || !files.has("/fixture.css")) {
  throw new Error("Missing Settings fixture bundle");
}
files.set("/", '<!doctype html><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width, initial-scale=1">' +
  '<link rel="icon" href="data:,"><link rel="stylesheet" href="/fixture.css">' +
  '<div id="root"></div><script type="module" src="/fixture.js"></script>');
const types = { "/": "text/html", "/fixture.js": "text/javascript", "/fixture.css": "text/css" };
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
  }).end(files.get(req.url));
});
server.listen(0, "127.0.0.1", () => console.log(server.address().port));
"""
DENY_WRITE = """(deniedKey) => {
  const original = Storage.prototype.setItem;
  Storage.prototype.setItem = function (key, value) {
    if (this === localStorage && key === deniedKey) {
      throw new DOMException("Synthetic denied preference write", "QuotaExceededError");
    }
    return original.call(this, key, value);
  };
  window.restorePreferenceWrites = () => { Storage.prototype.setItem = original; };
}"""


def toggle(page, tool):
    return page.get_by_role("switch").and_(page.get_by_test_id(f"local-tool-{tool}"))

async def check_rows(page, lang, enabled):
    language_pattern = re.compile("[가-힣]" if lang == "ko" else r"^[ -~]*[A-Za-z][ -~]*$")
    await expect(page.locator("html")).to_have_attribute("lang", lang)
    for tool in TOOLS:
        control = toggle(page, tool)
        await expect(control).to_be_visible()
        await expect(control).to_have_accessible_name(language_pattern)
        await expect(control).to_have_accessible_description(language_pattern)
        await expect(control).to_be_checked(checked=enabled)
    assert await page.evaluate(
        "() => innerWidth === 320 && document.documentElement.scrollWidth <= innerWidth"
    ), "Settings overflows the 320px viewport"


async def exercise(context, origin):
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

    context.on("page", lambda page: page.on("pageerror", lambda e: failures.append(e)))
    await context.route("**/*", restrict)
    await context.route_web_socket("**/*", reject_socket)
    context.set_default_timeout(TIMEOUT_MS)
    page = await context.new_page()
    await page.goto(origin + "/")
    await check_rows(page, "ko", False)
    for tool in TOOLS:
        await toggle(page, tool).check()
    await page.reload()
    await check_rows(page, "ko", True)

    await page.get_by_role("combobox", name="언어", exact=True).select_option("en")
    await check_rows(page, "en", True)
    peer = await context.new_page()
    await peer.goto(origin + "/")
    await check_rows(peer, "en", True)
    for tool in TOOLS:
        await toggle(page, tool).uncheck()
        await expect(toggle(peer, tool)).not_to_be_checked()

    warning = page.get_by_role("alert").filter(has_text="This preference could not be saved.")
    for tool in ("history", "power-state"):
        key = f"rete.ui.{tool}.v1"
        control = toggle(page, tool)
        await page.evaluate(DENY_WRITE, key)
        await control.click()
        await expect(warning).to_be_visible()
        await expect(control).not_to_be_checked()
        await expect(toggle(peer, tool)).not_to_be_checked()
        assert await page.evaluate("(key) => localStorage.getItem(key)", key) == "0"
        if tool == "power-state":
            await page.reload()
            await expect(control).not_to_be_checked()
        else:
            await page.evaluate("window.restorePreferenceWrites()")
        await control.check()
        await expect(warning).to_have_count(0)
        await expect(toggle(peer, tool)).to_be_checked()
        await control.uncheck()
    await page.reload()
    await check_rows(page, "en", False)
    assert not failures, failures


async def run():
    with TemporaryDirectory(prefix="rete-local-feature-switches-") as directory:
        environment = {name: directory for name in ("HOME", "USERPROFILE", "TMPDIR")}
        environment["PATH"] = os.environ.get("PATH", os.defpath)
        environment.update({f"VITE_RETE_{flag}": "1" for flag in FLAGS})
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
                    context = await browser.new_context(
                        locale="ko-KR", service_workers="block",
                        viewport={"width": 320, "height": 800},
                    )
                    await asyncio.wait_for(exercise(context, f"http://127.0.0.1:{port}"), 60)
                finally:
                    await browser.close()
        finally:
            if process.returncode is None:
                with suppress(ProcessLookupError):
                    process.kill()
            await process.wait()


if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: local feature switches, localization, reload, denied write, and cross-tab updates")
