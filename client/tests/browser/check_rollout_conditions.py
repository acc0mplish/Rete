"""Check the original rollout fixture with isolated Chrome at 320px."""

import asyncio
import os
from contextlib import suppress
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

CLIENT = Path(__file__).resolve().parents[2]
TIMEOUT_MS = 5_000
VITE_SERVER = r"""
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { build } from "vite";

const bundle = await build({
  configFile: false, envFile: false, publicDir: false,
  cacheDir: process.argv[1], logLevel: "error",
  css: { postcss: { plugins: [] } },
  oxc: { jsx: { runtime: "automatic" } },
  build: {
    write: false, modulePreload: false, cssCodeSplit: false, assetsInlineLimit: 0,
    rolldownOptions: {
      input: "tests/browser/rollout-conditions.js",
      output: { codeSplitting: false, entryFileNames: "fixture.js", assetFileNames: "fixture[extname]" },
    },
  },
});
const files = new Map(bundle.output.map(item => [
  "/" + item.fileName, item.type === "chunk" ? item.code : item.source,
]));
if (files.size !== 2 || !files.has("/fixture.js") || !files.has("/fixture.css")) {
  throw new Error("Unexpected rollout fixture assets");
}
files.set("/favicon.ico", readFileSync("src-tauri/icons/icon.ico"));
files.set("/", '<!doctype html><html lang="ko"><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width, initial-scale=1">' +
  '<link rel="icon" href="/favicon.ico"><link rel="stylesheet" href="/fixture.css">' +
  '<main id="root" class="rete-ms"></main><script type="module" src="/fixture.js"></script>');
const types = { "/": "text/html", "/fixture.js": "text/javascript", "/fixture.css": "text/css",
  "/favicon.ico": "image/x-icon" };
const server = createServer((request, response) => {
  if (request.method !== "GET" || request.headers.host !== "127.0.0.1:" + server.address().port ||
      request.headers.cookie || request.headers.authorization || !files.has(request.url)) {
    return response.writeHead(403).end();
  }
  response.writeHead(200, {
    "Content-Type": types[request.url],
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; " +
      "img-src 'self'; base-uri 'none'; form-action 'none'",
  }).end(files.get(request.url));
});
server.listen(0, "127.0.0.1", () => console.log(server.address().port));
"""


async def exercise(context, origin):
    failures = []
    allowed = {origin + path for path in ("/", "/fixture.js", "/fixture.css", "/favicon.ico")}

    async def restrict(route):
        if route.request.method == "GET" and route.request.url in allowed:
            await route.continue_()
        else:
            failures.append(f"Unexpected HTTP request {route.request.url}")
            await route.abort()

    async def reject_socket(socket):
        failures.append("Unexpected WebSocket")
        await socket.close()

    await context.route("**/*", restrict)
    await context.route_web_socket("**/*", reject_socket)
    context.set_default_timeout(TIMEOUT_MS)
    page = await context.new_page()
    page.on("pageerror", lambda error: failures.append(str(error)))
    page.on("console", lambda message: failures.append(message.text) if message.type == "error" else None)
    await page.goto(origin + "/")
    followup = page.get_by_test_id("rollout-followup")
    panels = followup.get_by_test_id("rollout-conditions")
    await expect(panels).to_have_count(4)
    await expect(followup).to_contain_text("최초 후보 112대 · 최초 제외 8대")
    for index, count in enumerate((5, 20, 40, 47)):
        panel = panels.nth(index)
        await expect(panel).to_have_attribute("data-status", "unknown")
        await expect(panel).to_contain_text(f"최초 확정 {count}대")
        await expect(panel).to_contain_text("정책 승인 확인 불가")
        await expect(panel).to_contain_text(f"설치 시작 확인 불가 · 시각 누락 {count}대")
        await expect(panel.locator("button, a, input, select, textarea, [role=button]")).to_have_count(0)

    await expect(panels.first).to_contain_text("15분 결과 확인 불가")
    await expect(panels.nth(1)).to_contain_text("성공률 확인 불가 · 실패율 확인 불가")
    await followup.get_by_test_id("rollout-followup-more").click()
    await expect(followup.get_by_test_id("rollout-followup-row")).to_have_count(20)
    await followup.get_by_test_id("rollout-followup-search").fill("fixture-device-8")
    row = followup.locator('[data-device-id="fixture-device-8"]')
    await expect(row).to_contain_text("기준 등록 세대")
    await expect(row.locator("dd").nth(1)).to_have_text("10")
    await expect(panels).to_have_count(4)
    await expect(panels.nth(3)).to_contain_text("최초 확정 47대")

    await page.goto(origin + "/#installation-evidence")
    await page.reload()
    await expect(panels.first).to_have_attribute("data-status", "met")
    await expect(panels.first).to_contain_text("15분 결과 정상 복귀 5/5대")
    await expect(panels.first.locator("time")).to_have_attribute("datetime", "2026-12-30T00:01:00.000Z")
    await expect(panels.nth(1)).to_have_attribute("data-status", "held")
    await expect(panels.nth(1)).to_contain_text("성공률 95% · 실패율 5%")
    await expect(panels.nth(2)).to_have_attribute("data-status", "met")
    await expect(panels.nth(2)).to_contain_text("성공률 97.5% · 실패율 2.5%")
    await expect(panels.nth(3)).to_have_attribute("data-status", "met")
    assert await panels.evaluate_all("""elements => innerWidth === 320 &&
        document.documentElement.scrollWidth <= 320 &&
        elements.every(element => {
            const rect = element.getBoundingClientRect();
            return rect.left >= 0 && rect.right <= 320 &&
                element.scrollWidth <= element.clientWidth + 1;
        })"""), "Rollout panel overflows at 320px"
    assert not failures, failures


async def run():
    with TemporaryDirectory(prefix="rete-rollout-conditions-") as directory:
        environment = {name: directory for name in ("HOME", "USERPROFILE", "TMPDIR")}
        environment["PATH"] = os.environ.get("PATH", os.defpath)
        process = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", VITE_SERVER, directory,
            cwd=CLIENT, env=environment, stdout=asyncio.subprocess.PIPE,
        )
        try:
            port = int(await asyncio.wait_for(process.stdout.readline(), 30))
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
    print("PASS: rollout evidence and strict rate boundaries at 320px")
