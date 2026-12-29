"""Check management queue device filter IME submission in an isolated 320px Chrome context."""

import asyncio
import os
from contextlib import suppress
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect


CLIENT = Path(__file__).resolve().parents[2]
TIMEOUT_MS = 5_000
DEVICE_ID = "fixture-device"
CASES = (
    ("onboarding", "onboarding-search", "listOnboarding",
     {"q": "", "site": None, "stage": None, "collection": "all"}, "q",
     "등록·첫 보고 대기 목록을 조회할 수 없습니다."),
    ("field-queue", "field-queue-search", "listFieldRecovery",
     {"q": "", "site": None, "state": "all"}, "q",
     "현장 회수 목록을 조회할 수 없습니다."),
    ("batch-history", "batch-history-device", "listWatchBatches",
     {"device": None}, "device", "작업 목록을 불러오지 못했습니다."),
)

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
      input: "tests/browser/queue-ime.js",
      output: { codeSplitting: false, entryFileNames: "fixture.js", assetFileNames: "fixture[extname]" },
    },
  },
});
const files = new Map(result.output.map((item) => [
  "/" + item.fileName, item.type === "chunk" ? item.code : item.source,
]));
if (!files.has("/fixture.js") || !files.has("/fixture.css")) throw new Error("Missing queue IME fixture bundle");
files.set("/", '<!doctype html><html lang="ko"><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width, initial-scale=1">' +
  '<link rel="icon" href="data:,"><link rel="stylesheet" href="/fixture.css">' +
  '<div id="root" class="rete-ms" style="overflow: auto"></div>' +
  '<script type="module" src="/fixture.js"></script>');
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
    assert await page.evaluate("innerWidth") == 320

    for panel, input_id, method, defaults, filter_key, message in CASES:
        toggle = page.get_by_test_id(f"{panel}-toggle")
        await toggle.click()
        region = page.get_by_test_id(panel)
        device = region.get_by_test_id(input_id)
        alert = region.get_by_role("alert")
        expected = {
            "method": method,
            "query": {**defaults, "cursor": None},
            "scopeRevision": "fixture-scope",
            "hasSignal": True,
        }
        await expect(alert).to_contain_text(message)
        assert await page.evaluate("window.queueImeRequests.splice(0)") == [expected]
        await device.fill(DEVICE_ID)
        await expect(device).to_be_focused()
        await expect(alert).to_have_count(0)

        # Synthetic keydown has no native submit default. Submit explicitly
        # after compositionend, while the confirming Enter is still held.
        await device.evaluate("""input => {
          input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
          input.dispatchEvent(new KeyboardEvent("keydown", {
            key: "Enter", code: "Enter", bubbles: true, cancelable: true, isComposing: true,
          }));
          input.dispatchEvent(new CompositionEvent("compositionend", {
            bubbles: true, data: "기기",
          }));
          input.form.requestSubmit();
        }""")
        before_keyup = await page.evaluate("window.queueImeRequests.slice()")
        await device.evaluate("""input => input.dispatchEvent(new KeyboardEvent("keyup", {
          key: "Enter", code: "Enter", bubbles: true,
        }))""")
        composing = await page.evaluate("window.queueImeRequests.splice(0)")
        if before_keyup or composing:
            failures.append(f"{panel}: IME submitted before keyup {before_keyup!r}, "
                            f"through keyup {composing!r}")

        await expect(device).to_have_value(DEVICE_ID)
        await device.press("Enter")
        await page.wait_for_function("window.queueImeRequests.length > 0")
        await expect(alert).to_contain_text(message)
        expected["query"][filter_key] = DEVICE_ID
        actual = await page.evaluate("window.queueImeRequests.splice(0)")
        if actual != [expected]:
            failures.append(f"{panel}: expected one filtered request, got {actual!r}")
        await toggle.click()

    assert await page.evaluate("window.policyViolations") == []
    assert not failures, failures


async def run():
    with TemporaryDirectory(prefix="rete-queue-ime-") as directory:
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
                    context = await browser.new_context(
                        locale="ko-KR", service_workers="block", reduced_motion="reduce",
                        viewport={"width": 320, "height": 800},
                    )
                    try:
                        await asyncio.wait_for(exercise(context, f"http://127.0.0.1:{port}"), 30)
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
    print("PASS: 320px management queue filters suppress IME submission")
