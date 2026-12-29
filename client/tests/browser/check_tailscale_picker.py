"""Exercise the synthetic picker in Chrome with intercepted requests only."""

import asyncio
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect


CLIENT = Path(__file__).resolve().parents[2]
ORIGIN = "http://rete-picker.invalid"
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
      input: "tests/browser/tailscale-picker.js",
      output: { codeSplitting: false, entryFileNames: "fixture.js", assetFileNames: "fixture[extname]" },
    },
  },
});
console.log(JSON.stringify(Object.fromEntries(result.output.map((item) => [
  "/" + item.fileName, item.type === "chunk" ? item.code : item.source,
]))));
"""
HTML = """<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" href="data:,">
<link rel="stylesheet" href="/fixture.css">
<div id="root"></div>
<script type="module" src="/fixture.js"></script>
"""
CSP = ("default-src 'none'; script-src 'self'; style-src 'self'; "
       "img-src data:; font-src data:; form-action 'none'")
PEERS = {
    "status": "ok",
    "truncated": True,
    "peers": [{
        "dnsName": "relay.example.ts.net.",
        "ipv4": "100.64.0.2",
        "ipv6": "fd7a:115c:a1e0::2",
        "owner": "private fixture owner",
    }],
}


async def exercise(browser, files, locale):
    context = await browser.new_context(
        locale=locale, service_workers="block", viewport={"width": 320, "height": 800},
    )
    context.set_default_timeout(TIMEOUT_MS)
    failures = []

    async def route_request(route):
        request = route.request
        if request.method == "GET" and request.url in files:
            body, content_type = files[request.url]
            await route.fulfill(body=body, content_type=content_type,
                                headers={"Content-Security-Policy": CSP, "Cache-Control": "no-store"})
        else:
            failures.append("Unexpected HTTP request")
            await route.abort()

    async def reject_socket(socket):
        failures.append("Unexpected WebSocket")
        await socket.close()

    try:
        await context.route("**/*", route_request)
        await context.route_web_socket("**/*", reject_socket)
        page = await context.new_page()
        page.on("pageerror", lambda error: failures.append(str(error)))
        await page.goto(ORIGIN + "/")
        find = page.get_by_test_id("tailscale-open")
        manual = page.get_by_test_id("manual-address")
        host = page.get_by_test_id("tailscale-host")
        port = page.get_by_test_id("tailscale-port")
        preview = page.get_by_test_id("tailscale-preview")
        apply = page.get_by_test_id("tailscale-apply")
        cancel = page.get_by_test_id("tailscale-cancel")
        await expect(find).to_have_text(
            "Tailscale 기기 찾기" if locale == "ko-KR" else "Find Tailscale devices"
        )
        assert await page.evaluate("fixture.calls.lookup") == 0

        await find.click()
        await cancel.click()
        await find.click()
        await page.evaluate("result => fixture.resolve(result)", PEERS)
        await page.evaluate("fixture.reject()")
        await expect(page.get_by_role("status")).to_have_text(
            "Tailscale 기기 목록을 읽을 수 없습니다."
            if locale == "ko-KR" else "Could not read the Tailscale device list."
        )
        await expect(host).to_have_count(0)
        await expect(manual).to_have_value("relay.invalid:41641")
        await cancel.click()

        await find.click()
        await manual.fill("manual.invalid:443")
        await page.evaluate("result => fixture.resolve(result)", PEERS)
        await expect(find).to_have_attribute("aria-expanded", "false")
        await expect(host).to_have_count(0)
        await expect(manual).to_have_value("manual.invalid:443")

        await find.click()
        await page.evaluate("result => fixture.resolve(result)", PEERS)
        await expect(host.locator("option")).to_have_count(4)
        await expect(host).to_have_value("")
        await expect(port).to_have_value("443")
        await expect(apply).to_be_disabled()
        for candidate, endpoint in [
            ("relay.example.ts.net", "relay.example.ts.net:443"),
            ("100.64.0.2", "100.64.0.2:443"),
            ("fd7a:115c:a1e0::2", "[fd7a:115c:a1e0::2]:443"),
        ]:
            await host.select_option(candidate)
            await expect(preview).to_have_text(endpoint)
            await expect(manual).to_have_value("manual.invalid:443")
        await expect(page.locator("body")).not_to_contain_text("private fixture")
        await port.fill("65536")
        await expect(apply).to_be_disabled()
        await port.press("Enter")
        await port.fill("7383")
        await apply.click()
        await expect(manual).to_have_value("[fd7a:115c:a1e0::2]:7383")
        await expect(host).to_have_count(0)

        await manual.fill("")
        await find.click()
        await page.evaluate("result => fixture.resolve(result)", PEERS)
        await expect(port).to_have_value("7383")
        await host.select_option("relay.example.ts.net")
        assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        await cancel.press("Escape")
        await expect(manual).to_have_value("")
        assert await page.evaluate("fixture.calls") == {"lookup": 5, "apply": 1, "submit": 0}
        assert not failures, failures
    finally:
        await context.close()


async def run():
    with TemporaryDirectory(prefix="rete-tailscale-picker-") as directory:
        environment = {name: directory for name in ("HOME", "USERPROFILE", "TMPDIR")}
        environment["PATH"] = os.environ.get("PATH", os.defpath)
        process = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", VITE_BUNDLE, directory,
            cwd=CLIENT, env=environment, stdout=asyncio.subprocess.PIPE,
        )
        try:
            stdout, _ = await asyncio.wait_for(process.communicate(), 30)
        finally:
            if process.returncode is None:
                process.kill()
                await process.wait()
        assert process.returncode == 0, "Fixture bundle failed"
        bundle = json.loads(stdout)
        files = {
            ORIGIN + "/": (HTML, "text/html; charset=utf-8"),
            ORIGIN + "/fixture.js": (bundle["/fixture.js"], "text/javascript; charset=utf-8"),
            ORIGIN + "/fixture.css": (bundle["/fixture.css"], "text/css; charset=utf-8"),
        }
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(
                channel="chrome", headless=True, env=environment, timeout=TIMEOUT_MS,
                args=["--disable-background-networking", "--disable-component-update",
                      "--disable-sync", "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND"],
            )
            try:
                for locale in ("ko-KR", "en-US"):
                    await asyncio.wait_for(exercise(browser, files, locale), 30)
            finally:
                await browser.close()


if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: offline Korean and English Tailscale picker")
