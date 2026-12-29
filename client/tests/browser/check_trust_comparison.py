"""Check exact-device trust report comparison in isolated 320px Chrome."""

import asyncio
import json
import os
from datetime import datetime, timedelta, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
from playwright.async_api import async_playwright, expect

CLIENT = Path(__file__).resolve().parents[2]
TIMEOUT_MS = 5_000
VITE_BUNDLE = r"""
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
      input: "tests/browser/trust-comparison.js",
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
console.log(JSON.stringify(Object.fromEntries(
  [...files].map(([path, body]) => [path, { body: String(body), content_type: types[path] }]),
)));
"""
ORIGIN = "http://trust-comparison.invalid"
DEVICE = "device-01"
NEIGHBOR = "device-010"
START = datetime(2026, 1, 1, tzinfo=timezone.utc)


async def exercise(context, assets):
    failures, reads = [], []

    async def restrict(route):
        asset = assets.get(route.request.url)
        if route.request.method == "GET" and asset:
            await route.fulfill(**asset, headers={
                "Content-Security-Policy": "default-src 'none'; script-src 'self'; "
                "style-src 'self' 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'",
            })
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
        addEventListener("securitypolicyviolation", e => policyViolations.push(e.violatedDirective));""")
    async def advance(seconds, *, focus=False):
        await page.clock.set_fixed_time(START + timedelta(seconds=seconds))
        if focus:
            await page.evaluate('window.dispatchEvent(new Event("focus"))')
    await advance(0)
    await page.goto(ORIGIN + "/")
    panel = page.get_by_test_id("trust-rollout")
    rows = panel.get_by_test_id("trust-rollout-row")
    delta = panel.get_by_test_id("trust-report-delta")
    device_input = panel.get_by_test_id("trust-rollout-device")
    refresh_button = panel.get_by_test_id("trust-rollout-refresh")
    target = panel.get_by_test_id("trust-rollout-filter-target")
    alert = panel.get_by_role("alert")
    async def exact_row(device, status):
        await expect(rows).to_have_count(1)
        await expect(rows).to_have_attribute("data-device-id", device)
        await expect(rows).to_have_attribute("data-status", status)
    async def search(device, status):
        await device_input.fill(device)
        await panel.get_by_test_id("trust-rollout-search").click()
        reads.append({"offset": 0, "device": device})
        await exact_row(device, status)
        await expect(delta).to_have_count(0)
    async def report(device, status, seconds, generation=1):
        await advance(seconds)
        await page.evaluate("report => window.trustFixture.report(report)",
                            {"id": device, "status": status, "generation": generation})
    async def refresh(device, status):
        await refresh_button.click()
        reads.append({"offset": 0, "device": device})
        await exact_row(device, status)
        assert await page.evaluate("window.trustFixture.reads") == reads
    await page.get_by_test_id("trust-rollout-toggle").click()
    reads.append({"offset": 0})
    await expect(rows).to_have_count(2)
    await search(DEVICE, "previous")
    await report(DEVICE, "target", 1)
    await refresh(DEVICE, "target")
    for label in ("새 보고 수신", "이전 키 보고", "새 키 보고"):
        await expect(delta).to_contain_text(label)
    assert await page.evaluate(
        "innerWidth === 320 && document.documentElement.scrollWidth <= innerWidth"
    ), "Trust report comparison overflows the 320px viewport"

    await advance(17, focus=True)  # Previous report is 182s old, target only 16s.
    await expect(delta).to_have_count(0)
    await exact_row(DEVICE, "target")
    await expect(alert).to_have_count(0)
    assert await page.evaluate("window.trustFixture.reads") == reads
    await advance(18)
    await refresh(DEVICE, "target")
    await expect(delta).to_contain_text("새 보고 미확인")
    await expect(delta).not_to_contain_text("새 보고 수신")

    await report(DEVICE, "target", 19, generation=2)
    await refresh(DEVICE, "target")
    await expect(rows.get_by_text("2", exact=True)).to_be_visible()
    await expect(delta).to_have_count(0)

    await search(NEIGHBOR, "previous")
    await report(NEIGHBOR, "target", 20)
    await refresh(NEIGHBOR, "target")
    await expect(delta).to_contain_text("새 보고 수신")
    await search(DEVICE, "target")

    await report(DEVICE, "target", 21, generation=2)
    await refresh(DEVICE, "target")
    await expect(delta).to_contain_text("새 보고 수신")
    await target.click()
    reads.append({"offset": 0, "status": "target"})
    await expect(target).to_have_attribute("aria-pressed", "true")
    await expect(rows).to_have_count(2)
    await expect(delta).to_have_count(0)

    await search(DEVICE, "target")
    await report(DEVICE, "target", 22, generation=2)
    await refresh(DEVICE, "target")
    await expect(delta).to_contain_text("새 보고 수신")
    await advance(203, focus=True)
    await expect(alert).to_contain_text("조회 유효 시간이 지났습니다")
    await expect(delta).to_have_count(0)
    await expect(rows).to_have_count(0)
    await expect(device_input).to_have_value("")
    assert await page.evaluate("window.trustFixture.reads") == reads
    assert await page.evaluate("window.policyViolations") == []
    assert not failures, failures


async def run():
    with TemporaryDirectory(prefix="rete-trust-comparison-") as directory:
        environment = {name: directory for name in ("HOME", "USERPROFILE", "TMPDIR")}
        environment["PATH"] = os.environ.get("PATH", os.defpath)
        process = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", VITE_BUNDLE, directory,
            cwd=CLIENT, env=environment, stdout=asyncio.subprocess.PIPE,
        )
        try:
            output, _ = await asyncio.wait_for(process.communicate(), 30)
        finally:
            if process.returncode is None:
                process.kill()
                await process.wait()
        if process.returncode:
            raise RuntimeError("Could not bundle trust comparison fixture")
        assets = {ORIGIN + path: asset for path, asset in json.loads(output).items()}
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(
                channel="chrome", headless=True, env=environment, timeout=TIMEOUT_MS,
                args=["--disable-background-networking", "--disable-component-update",
                      "--disable-sync", "--no-proxy-server",
                      "--host-resolver-rules=MAP * ~NOTFOUND",
                      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
            )
            try:
                context = await browser.new_context(
                    locale="ko-KR", service_workers="block", reduced_motion="reduce",
                    viewport={"width": 320, "height": 800},
                )
                try:
                    await asyncio.wait_for(exercise(context, assets), 30)
                finally:
                    await context.close()
            finally:
                await browser.close()


if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: 320px exact-device trust report comparison")
