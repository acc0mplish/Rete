"""Check private viewer entry loading, QR quiet zone, failures, and 320px layout."""

import asyncio
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

CLIENT = Path(__file__).resolve().parents[2]
TIMEOUT_MS = 5_000
ORIGIN = "https://private-viewer.invalid"
API = ORIGIN + "/api/management/private-entry"
CSP = ("default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
       "img-src data:; font-src data:; connect-src 'self'; form-action 'none'")
ROWS = ["".join("1" if (y == 0 and x in (0, 2)) or (y == 1 and x == 0) else "0"
                for x in range(21)) for y in range(21)]
VITE_BUNDLE = r"""
import { build } from "vite";
const backend = "\0private-viewer-fixture-backend";
const result = await build({
  configFile: false, envFile: false, publicDir: false, cacheDir: process.argv[1], logLevel: "error",
  css: { postcss: { plugins: [] } }, oxc: { jsx: { runtime: "automatic" } },
  define: { "import.meta.env.RETE_DESKTOP": "false" },
  plugins: [{ name: "private-viewer-fixture-backend", enforce: "pre",
    resolveId(id, importer) {
      if (importer?.endsWith("/lib/api.ts") && ["./backend/web", "./backend/tauri"].includes(id)) return backend;
    },
    load(id) {
      if (id === backend) return 'export const webBackend = () => ({ kind: "web" }); export const tauriBackend = () => { throw new Error("Unexpected desktop backend"); };';
    } }],
  build: { write: false, modulePreload: false, cssCodeSplit: false, assetsInlineLimit: () => true,
    rolldownOptions: { input: "tests/browser/private-viewer-entry.js",
      output: { codeSplitting: false, entryFileNames: "fixture.js", assetFileNames: "fixture[extname]" } } },
});
const files = new Map(result.output.map((item) => ["/" + item.fileName, item.type === "chunk" ? item.code : item.source]));
if (files.size !== 2 || !files.get("/fixture.js") || !files.get("/fixture.css"))
  throw new Error("Unexpected private viewer entry fixture bundle");
files.set("/", '<!doctype html><html><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width, initial-scale=1">' +
  '<link rel="icon" href="data:,"><link rel="stylesheet" href="/fixture.css">' +
  '<div id="root" class="rete-ms" style="overflow: auto"></div><script type="module" src="/fixture.js"></script>');
const types = { "/": "text/html", "/fixture.js": "text/javascript", "/fixture.css": "text/css" };
const assets = Object.fromEntries([...files].map(([path, body]) =>
  [path, { body: String(body), content_type: types[path] }]));
process.stdout.write(JSON.stringify(assets));
"""
MESSAGES = {
    "en-US": {"load": "Load private viewer address", "retry": "Retry", "refresh": "Reload",
              "unavailable": "not configured or available", "invalid": "invalid address or QR code"},
    "ko-KR": {"load": "사설 뷰어 주소 불러오기", "retry": "다시 시도", "refresh": "다시 불러오기",
              "unavailable": "설정되지 않았거나 사용할 수 없습니다", "invalid": "올바르지 않은 주소나 QR 코드"},
}
PIXEL_CHECK = "(svg, rows) => window.checkPrivateEntryQr(svg, rows)"


async def exercise(context, assets, messages, failures):
    asset_headers = {"Content-Security-Policy": CSP, "Cache-Control": "no-store"}
    api = {"status": 200, "body": json.dumps({"origin": ORIGIN, "rows": ROWS})}

    async def restrict(route):
        request = route.request
        if request.method == "GET" and request.url == API:
            await route.fulfill(status=api["status"], body=api["body"], headers={
                **asset_headers, "Content-Type": "application/json"})
        elif request.method == "GET" and request.url in assets:
            asset = assets[request.url]
            await route.fulfill(status=200, body=asset["body"], headers={
                **asset_headers, "Content-Type": asset["content_type"] + "; charset=utf-8"})
        else:
            failures.append("Unexpected HTTP request: " + request.url)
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
        window.fetchCalls = [];
        const realFetch = window.fetch.bind(window);
        window.fetch = (input, init = {}) => {
          window.fetchCalls.push({
            url: typeof input === "string" ? input : input.url,
            method: init.method, mode: init.mode, credentials: init.credentials,
            cache: init.cache, redirect: init.redirect, referrerPolicy: init.referrerPolicy,
            headers: init.headers, body: init.body ?? null,
            hasSignal: init.signal instanceof AbortSignal,
          });
          return realFetch(input, init);
        };
        addEventListener("securitypolicyviolation", (event) => {
          policyViolations.push(event.violatedDirective);
        });""")
    await page.goto(ORIGIN + "/")
    load = page.get_by_test_id("private-entry-load")
    await expect(load).to_have_text(messages["load"])
    assert await page.evaluate("window.fetchCalls.length") == 0, "Fetched before the user asked"
    await load.click()
    origin = page.get_by_test_id("private-entry-origin")
    qr = page.get_by_test_id("private-entry-qr")
    await expect(origin.locator("code")).to_have_text(ORIGIN)
    await expect(qr).to_have_attribute("viewBox", "-4 -4 29 29")
    assert await qr.evaluate(PIXEL_CHECK, ROWS), "QR matrix or four-module quiet zone is wrong"
    assert await page.evaluate("""() => innerWidth === 320 &&
      document.documentElement.scrollWidth <= innerWidth &&
      document.getElementById("root").scrollWidth <= document.getElementById("root").clientWidth
    """), "Private viewer entry overflows the 320px viewport"
    refresh = page.get_by_test_id("private-entry-refresh")
    await expect(refresh).to_have_text(messages["refresh"])
    await refresh.click()
    await expect(origin.locator("code")).to_have_text(ORIGIN)

    api.update(status=500, body="synthetic-secret")
    await refresh.click()
    alert = page.get_by_role("alert")
    await expect(alert).to_be_visible()
    await expect(qr).to_have_count(0)
    assert "synthetic-secret" not in await page.locator("body").inner_text()
    await expect(page.get_by_test_id("private-entry-retry")).to_have_text(messages["retry"])

    api.update(status=200, body=json.dumps({
        "origin": ORIGIN + "/?token=synthetic-secret", "rows": ROWS, "token": "synthetic-secret"}))
    await page.get_by_test_id("private-entry-retry").click()
    await expect(alert).to_contain_text(messages["invalid"])
    assert await qr.count() == 0
    assert "synthetic-secret" not in await page.locator("body").inner_text()

    api.update(status=404, body="")
    await page.get_by_test_id("private-entry-retry").click()
    await expect(alert).to_contain_text(messages["unavailable"])
    assert await qr.count() == 0

    api.update(status=200, body=json.dumps({"origin": ORIGIN, "rows": ROWS}))
    await page.get_by_test_id("private-entry-retry").click()
    await expect(origin.locator("code")).to_have_text(ORIGIN)
    assert await qr.evaluate(PIXEL_CHECK, ROWS)

    calls = await page.evaluate("window.fetchCalls")
    assert len(calls) == 6, calls
    for call in calls:
        assert call == {
            "url": "/api/management/private-entry", "method": "GET", "mode": "same-origin",
            "credentials": "same-origin", "cache": "no-store", "redirect": "error",
            "referrerPolicy": "no-referrer", "headers": {"Accept": "application/json"},
            "body": None, "hasSignal": True,
        }, call
    assert await page.evaluate("window.policyViolations") == []
    await page.close()

async def run():
    with TemporaryDirectory(prefix="rete-private-viewer-entry-") as directory:
        environment = {name: directory for name in ("HOME", "USERPROFILE", "TMPDIR")}
        environment["PATH"] = os.environ.get("PATH", os.defpath)
        process = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", VITE_BUNDLE, directory,
            cwd=CLIENT, env=environment, stdout=asyncio.subprocess.PIPE)
        try:
            output, _ = await asyncio.wait_for(process.communicate(), 30)
        finally:
            if process.returncode is None:
                process.kill()
                await process.wait()
        if process.returncode != 0 or not output:
            raise RuntimeError("Could not bundle private viewer entry fixture")
        assets = {ORIGIN + path: asset for path, asset in json.loads(output).items()}
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(
                channel="chrome", headless=True, env=environment, timeout=TIMEOUT_MS,
                args=["--disable-background-networking", "--disable-component-update", "--disable-sync",
                      "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
                      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"])
            try:
                for locale, messages in MESSAGES.items():
                    failures = []
                    context = await browser.new_context(
                        locale=locale, service_workers="block", reduced_motion="reduce",
                        viewport={"width": 320, "height": 800})
                    try:
                        await asyncio.wait_for(exercise(context, assets, messages, failures), 30)
                        assert not failures, failures
                    finally:
                        await context.close()
            finally:
                await browser.close()


if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: 320px Korean and English private viewer entry, QR, failures, and retries")
