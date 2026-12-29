"""Check group device filter IME submission in an isolated 320px Chrome context."""

import asyncio
import os
from contextlib import suppress
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect


CLIENT = Path(__file__).resolve().parents[2]
TIMEOUT_MS = 5_000
CASES = (
    ("group-changes", "getGroupChanges", {"field": None},
     "분류 변경 이력을 불러올 수 없습니다.", "이력 다시 조회"),
    ("group-preflight", "getGroupPreflight", {"reason": None},
     "그룹 설치 전 점검을 불러올 수 없습니다.", "다시 조회"),
    ("group-recovery", "getGroupRecoveries", {"phase": None, "includeCollection": True},
     "지연 후 수신 근거를 불러올 수 없습니다.", "다시 조회"),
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
      input: "tests/browser/group-ime.js",
      output: { codeSplitting: false, entryFileNames: "fixture.js", assetFileNames: "fixture[extname]" },
    },
  },
});
const files = new Map(result.output.map((item) => [
  "/" + item.fileName, item.type === "chunk" ? item.code : item.source,
]));
if (!files.has("/fixture.js") || !files.has("/fixture.css")) throw new Error("Missing group IME fixture bundle");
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

    for panel, method, filters, message, retry_label in CASES:
        await page.get_by_test_id(f"{panel}-toggle").click()
        region = page.get_by_test_id(panel)
        device = region.get_by_test_id(f"{panel}-device")
        retry = region.get_by_test_id(f"{panel}-read")
        alert = region.get_by_role("alert")
        await device.fill("fixture-device")
        await expect(device).to_be_focused()

        # Synthetic keydown has no native submit default. Request one explicitly
        # after compositionend, while the composing Enter is still held.
        before_keyup = await device.evaluate("""input => {
          input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
          input.dispatchEvent(new KeyboardEvent("keydown", {
            key: "Enter", code: "Enter", bubbles: true, cancelable: true, isComposing: true,
          }));
          input.dispatchEvent(new CompositionEvent("compositionend", {
            bubbles: true, data: "기기",
          }));
          input.form.requestSubmit();
          const requests = window.groupImeFixture.requests.slice();
          input.dispatchEvent(new KeyboardEvent("keyup", {
            key: "Enter", code: "Enter", bubbles: true,
          }));
          return requests;
        }""")
        assert before_keyup == [], f"{panel}: composing Enter submitted {before_keyup!r}"
        assert await page.evaluate("window.groupImeFixture.requests") == []
        await expect(alert).to_have_count(0)
        await expect(device).to_have_value("fixture-device")

        await device.press("Enter")
        await expect(alert).to_have_text(f"{message} 잠시 후 같은 그룹 필터로 다시 조회하세요.")
        await expect(retry).to_have_text(retry_label)
        await expect(retry).to_be_enabled()
        await expect(device).to_have_value("fixture-device")
        assert await page.evaluate("window.groupImeFixture.requests.splice(0)") == [{
            "method": method,
            "query": {
                "siteId": "fixture-site", "groupId": "fixture-group",
                "device": "fixture-device", **filters,
            },
            "scopeRevision": "fixture-scope",
            "hasSignal": True,
        }], f"{panel}: normal Enter must make exactly one scoped request"
        await page.get_by_test_id(f"{panel}-toggle").click()

    assert await page.evaluate("window.policyViolations") == []
    assert not failures, failures


async def run():
    with TemporaryDirectory(prefix="rete-group-ime-") as directory:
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
    print("PASS: 320px group filters suppress IME submission and show Korean 503 recovery")
