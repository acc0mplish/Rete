"""Check the real local power toolbar in isolated Chrome contexts."""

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
const result = await build({
  configFile: false, envFile: false, publicDir: false,
  cacheDir: process.argv[1], logLevel: "error",
  css: { postcss: { plugins: [] } },
  oxc: { jsx: { runtime: "automatic" } },
  plugins: [{
    name: "power-only-runtime", enforce: "pre",
    resolveId(id) {
      if (id === "./riv-module.ts") return "virtual:power-no-riv";
      if (id === "virtual:rete-module-routes") return routes;
      if (id === "./backend/web" || id === "./backend/tauri") return backend;
    },
    load(id) {
      if (id === "virtual:power-no-riv") return "export const rivBackend = Promise.resolve(null);";
      if (id === backend) return 'export const tauriBackend = () => {throw Error("no desktop")}; export const webBackend = () => ({ kind: "web" });';
      if (id === routes) return 'export const BUILD_PROFILE = "full"; export const EXCLUDED_MODULE_IDS = []; export const ACTIVE_MODULE_ROUTES = [];';
    },
  }],
  build: {
    write: false, modulePreload: false, cssCodeSplit: false,
    assetsInlineLimit: () => true,
    rolldownOptions: {
      input: "tests/browser/power-toggle.js",
      output: { codeSplitting: false, entryFileNames: "fixture.js", assetFileNames: "fixture[extname]" },
    },
  },
});
const files = new Map(result.output.map((item) => [
  "/" + item.fileName, item.type === "chunk" ? item.code : item.source,
]));
if (!files.has("/fixture.js") || !files.has("/fixture.css")) throw new Error("Missing power toolbar fixture bundle");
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


COPY = {"ko": ("이 기기 전원", "배터리 사용 중"), "en": ("This device’s power", "On battery")}
NO_LISTENERS = {"chargingchange": 0, "levelchange": 0}
ACTIVE_LISTENERS = dict.fromkeys(NO_LISTENERS, 1)


async def inspect(page):
    return await page.evaluate("window.powerFixture.inspect()")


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
    await page.add_init_script("""window.policyViolations = [];
        addEventListener("securitypolicyviolation", (event) => {
          policyViolations.push(event.violatedDirective);
        });""")
    await page.goto(origin + "/")
    toolbar = page.locator("header.toolbar")
    power = toolbar.locator(".local-power-button")
    panel = toolbar.get_by_role("status")
    await expect(page.locator("html")).to_have_attribute("lang", lang)
    await expect(toolbar).to_be_visible()
    # Observe the initial off state through React's lazy Suspense reveal window.
    await page.evaluate("() => new Promise((resolve) => setTimeout(resolve, 500))")
    await expect(power).to_have_count(0)
    assert await inspect(page) == {
        "enabled": False, "stored": None, "requests": 0, "additions": 0,
        "listeners": NO_LISTENERS, "pending": False,
    }

    title, status = COPY[lang]
    await page.evaluate("window.powerFixture.set(true)")
    await expect(power).to_be_visible()
    await expect(power).to_have_accessible_name(f"{title} · 67% · {status}")
    await power.click()
    await expect(panel).to_contain_text(title)
    await expect(panel).to_contain_text(f"{status} · 67%")
    assert await page.evaluate("""() => {
      const panel = document.querySelector(".local-power-panel").getBoundingClientRect();
      return innerWidth === 320 && document.documentElement.scrollWidth <= innerWidth
        && panel.left >= 0 && panel.right <= innerWidth;
    }"""), "Power panel overflows the 320px viewport"
    assert await inspect(page) == {
        "enabled": True, "stored": "1", "requests": 1, "additions": 2,
        "listeners": ACTIVE_LISTENERS, "pending": False,
    }
    await page.evaluate("window.powerFixture.changeLevel()")
    await expect(panel).to_contain_text(f"{status} · 48%")

    await page.evaluate("window.powerFixture.set(false)")
    await expect(power).to_have_count(0)
    await expect(panel).to_have_count(0)
    disabled = {
        "enabled": False, "stored": "0", "requests": 1, "additions": 2,
        "listeners": NO_LISTENERS, "pending": False,
    }
    assert await inspect(page) == disabled

    await page.evaluate("window.powerFixture.defer()")
    await page.evaluate("window.powerFixture.set(true)")
    await page.wait_for_function("window.powerFixture.inspect().pending")
    await expect(power).to_have_count(0)
    await page.evaluate("window.powerFixture.set(false)")
    assert await inspect(page) == dict(disabled, requests=2, pending=True)
    await page.evaluate("window.powerFixture.resolve()")
    await expect(power).to_have_count(0)
    assert await inspect(page) == dict(disabled, requests=2)
    assert await page.evaluate("window.policyViolations") == []
    assert not failures, failures


async def run():
    with TemporaryDirectory(prefix="rete-power-toggle-") as directory:
        environment = {name: directory for name in ("HOME", "USERPROFILE", "TMPDIR")}
        environment["PATH"] = os.environ.get("PATH", os.defpath)
        environment["VITE_RETE_LOCAL_POWER"] = "1"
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
    print("PASS: 320px Korean/English local power toolbar and battery request cleanup")
