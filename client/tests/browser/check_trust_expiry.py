"""Check trust rollout expiry in an isolated 320px Chrome context."""

import asyncio
import os
from contextlib import suppress
from datetime import datetime, timedelta, timezone
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect


CLIENT = Path(__file__).resolve().parents[2]
TIMEOUT_MS = 5_000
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
      input: "tests/browser/trust-expiry.js",
      output: { codeSplitting: false, entryFileNames: "fixture.js", assetFileNames: "fixture[extname]" },
    },
  },
});
const files = new Map(result.output.map((item) => [
  "/" + item.fileName, item.type === "chunk" ? item.code : item.source,
]));
if (!files.has("/fixture.js") || !files.has("/fixture.css")) throw new Error("Missing trust rollout fixture bundle");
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
    start = datetime(2026, 1, 1, tzinfo=timezone.utc)
    await page.clock.set_fixed_time(start)
    await page.goto(origin + "/")

    panel = page.get_by_test_id("trust-rollout")
    rows = panel.get_by_test_id("trust-rollout-row")
    summary = panel.get_by_test_id("trust-rollout-summary")
    target = panel.get_by_test_id("trust-rollout-filter-target")
    all_devices = panel.get_by_test_id("trust-rollout-filter-all")
    previous = panel.get_by_test_id("trust-rollout-prev")
    refresh = panel.get_by_test_id("trust-rollout-refresh")
    alert = panel.get_by_role("alert")

    await page.get_by_test_id("trust-rollout-toggle").click()
    await expect(rows).to_have_count(20)
    await target.click()
    await expect(target).to_have_attribute("aria-pressed", "true")
    await panel.get_by_test_id("trust-rollout-next").click()
    await expect(rows).to_have_count(2)
    await expect(rows.first).to_have_attribute("data-device-id", "device-21")
    await expect(previous).to_be_enabled()
    await expect(summary).to_be_visible()
    await expect(target).to_have_text("새 키 보고 · 22대")
    assert await page.evaluate(
        "innerWidth === 320 && document.documentElement.scrollWidth <= innerWidth"
    ), "Trust rollout overflows the 320px viewport"

    reads = [{"offset": 0}, {"offset": 0, "status": "target"},
             {"offset": 20, "status": "target"}]
    assert await page.evaluate("window.trustFixture.reads") == reads

    # Fixed time moves Date without advancing timer callbacks.
    # The oldest active report is already 120001 ms old at asOf.
    await page.clock.set_fixed_time(start + timedelta(milliseconds=60_000))
    await expect(rows.first).to_have_attribute("data-device-id", "device-21")
    await page.evaluate('window.dispatchEvent(new Event("focus"))')
    await expect(alert).to_contain_text("조회 유효 시간이 지났습니다")
    await expect(rows).to_have_count(0)
    await expect(summary).to_have_count(0)
    await expect(panel.get_by_text("전체 22대 · 일치 22대", exact=False)).to_have_count(0)
    await expect(panel.get_by_role("group", name="기기 상태 필터")).not_to_contain_text("대")
    await expect(previous).to_have_count(0)
    await expect(refresh).to_have_text("다시 시도")
    assert await page.evaluate("window.trustFixture.reads") == reads

    await refresh.click()
    await expect(alert).to_have_count(0)
    await expect(rows).to_have_count(20)
    await expect(rows.first).to_have_attribute("data-device-id", "device-01")
    await expect(previous).to_be_disabled()
    await expect(all_devices).to_have_attribute("aria-pressed", "true")
    await expect(target).to_have_text("새 키 보고 · 22대")
    assert await page.evaluate("window.trustFixture.reads") == [*reads, {"offset": 0}]
    assert await page.evaluate("window.policyViolations") == []
    assert not failures, failures


async def run():
    with TemporaryDirectory(prefix="rete-trust-expiry-") as directory:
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
    print("PASS: 320px trust rollout expires on focus and retries from the first page")
