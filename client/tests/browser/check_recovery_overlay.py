"""Exercise an actual SessionOverlay in offline 320px Chrome with synthetic sessions."""

import asyncio
import os
from contextlib import suppress
from pathlib import Path
from tempfile import TemporaryDirectory

TIMEOUT_MS = 5_000
SERVER = r"""
import { createServer } from "node:http";
import { build } from "vite";

globalThis.fetch = () => { throw new Error("Network access disabled"); };
const result = await build({
  configFile: false, envFile: false, publicDir: false, cacheDir: process.argv[1],
  logLevel: "error", css: { postcss: { plugins: [] } },
  plugins: [{
    name: "fake-overlay-io", enforce: "pre",
    resolveId(id, importer) {
      if (importer?.endsWith("/components/SessionOverlay.tsx") && /^\.\.\/lib\/actions(?:\.ts)?$/.test(id)) return "\0close";
      if (importer?.endsWith("/lib/api.ts") && /^\.\/backend\/(?:web|tauri)(?:\.ts)?$/.test(id)) return "\0backend";
    },
    load(id) {
      if (id === "\0backend") return "export const webBackend = () => ({}), tauriBackend = webBackend;";
      if (id === "\0close") return `export function closeTab(id) {
        dispatchEvent(new CustomEvent("fixture-close-tab", { detail: id }));
      }`;
    },
  }],
  oxc: { jsx: { runtime: "automatic" } },
  build: {
    write: false, modulePreload: false, cssCodeSplit: false, assetsInlineLimit: 0,
    rolldownOptions: {
      input: "tests/browser/recovery-overlay.js",
      output: { codeSplitting: false, entryFileNames: "fixture.js", assetFileNames: "fixture[extname]" },
    },
  },
});
const files = new Map(result.output.map((asset) => [
  "/" + asset.fileName, asset.type === "chunk" ? asset.code : asset.source,
]));
const assets = ["/fixture.js", "/fixture.css", "/fixture.webp"];
if (files.size !== assets.length || !assets.every((path) => files.has(path))) {
  throw new Error("Unexpected recovery fixture assets");
}
files.set("/", '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width, initial-scale=1">' +
  '<link rel="icon" href="/favicon.svg"><link rel="stylesheet" href="/fixture.css">' +
  '</head><body><main id="root" class="stage"></main>' +
  '<script type="module" src="/fixture.js"></script></body></html>');
files.set("/favicon.svg", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16">' +
  '<rect width="16" height="16" rx="3" fill="#2641b9"/></svg>');

const types = {
  "/": "text/html", "/fixture.js": "text/javascript", "/fixture.css": "text/css",
  "/favicon.svg": "image/svg+xml", "/fixture.webp": "image/webp",
};
const server = createServer((req, res) => {
  if (req.method !== "GET" || req.headers.host !== "127.0.0.1:" + server.address().port ||
      req.headers.cookie || req.headers.authorization || !Object.hasOwn(types, req.url)) {
    return res.writeHead(403).end();
  }
  res.writeHead(200, {
    "Content-Type": types[req.url] + "; charset=utf-8",
    "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; " +
      "img-src 'self'; connect-src 'none'; form-action 'none'; base-uri 'none'",
  }).end(files.get(req.url));
});
server.listen(0, "127.0.0.1", () => console.log(server.address().port));
"""

async def exercise(context, origin, expect):
    failures = []
    allowed = {origin + path for path in ("/", "/fixture.js", "/fixture.css", "/fixture.webp", "/favicon.svg")}

    async def restrict(route):
        if route.request.method == "GET" and route.request.url in allowed:
            return await route.continue_()
        failures.append(route.request.url)
        await route.abort()

    async def reject_socket(socket):
        failures.append("Unexpected WebSocket")
        await socket.close()

    await context.route("**/*", restrict)
    await context.route_web_socket("**/*", reject_socket)
    context.set_default_timeout(TIMEOUT_MS)
    page = await context.new_page()
    page.on("pageerror", lambda error: failures.append(str(error)))
    page.on("response", lambda response: failures.append(f"HTTP {response.status}")
            if response.status >= 400 else None)
    await page.add_init_script("""window.violations = 0;
        addEventListener("securitypolicyviolation", () => window.violations++);""")
    await page.goto(origin + "/")
    overlay = page.locator(".stage-overlay")
    panel = overlay.locator(".recovery-status")
    status = panel.get_by_role("status")
    for lang, restore, retry, retrying, close, pairing, reapprove, revoked, expired, target in (
        ("en", "Restore view", "Reconnect", "Reconnecting", "Close", "Pairing code",
         "Approve the session again", "approval was withdrawn", "window expired", "target device changed"),
        ("ko", "보기 복구", "다시 연결", "다시 연결 중", "닫기", "페어링 코드",
         "세션을 다시 승인", "승인이 회수", "가능 시간이 지났습니다", "대상 장치가 바뀌었습니다"),
    ):
        async def reset(options=None):
            await page.evaluate("([lang, options]) => fixture.reset(lang, options)", [lang, options or {}])
        action = panel.get_by_role("button", name=restore, exact=True)
        reconnect = overlay.get_by_role("button", name=retry, exact=True)
        await reset()
        assert await panel.evaluate("""node => innerWidth === 320 && document.documentElement.scrollWidth <= 320
            && node.scrollWidth <= node.clientWidth && node.getBoundingClientRect().right <= 320
            && Boolean(getComputedStyle(node).getPropertyValue('--klic-component-block-color-panel').trim())""")
        await expect(overlay).to_have_css("backdrop-filter", "none")
        await expect(panel.locator(".recovery-status-preview")).to_have_count(0)
        await action.evaluate("button => button.click()")
        assert not await page.evaluate("fixture.hasConsent()")
        assert await page.evaluate("fixture.calls()") == {"reconnect": 0, "pairing": [], "close": 0}
        for outcome in ("accepted", "expired", "revoked", "target", "closed"):
            await reset()
            await action.press("Enter")
            assert await page.evaluate("fixture.hasConsent() && fixture.calls().reconnect === 0")
            await reconnect.press("Enter")
            await expect(overlay.locator(".overlay-title")).to_contain_text(retrying)
            if outcome == "accepted":
                await page.evaluate("fixture.time(-1)")
                assert await page.evaluate("fixture.result()") == {
                    "monitor": "secondary", "scale": 1.25, "scrollX": 32, "scrollY": 64,
                }
            elif outcome == "expired":
                await page.evaluate("fixture.time(0)")
                await expect(status).to_contain_text(expired)
            elif outcome == "revoked":
                await page.evaluate("fixture.update({ approved: false }); fixture.update({});")
                await expect(status).to_contain_text(revoked)
            elif outcome == "target":
                assert await page.evaluate("fixture.result({ target: 'wrong-device' })") is None
                await expect(status).to_contain_text(target)
            else:
                await overlay.get_by_role("button", name=close, exact=True).press("Enter")
                await expect(overlay).to_have_count(0)
                assert await page.evaluate("fixture.calls().close") == 1
            assert await page.evaluate("fixture.result()") is None
        for options in ({"approved": False}, {"wrongOwner": True}):
            await reset(options)
            await expect(status).to_contain_text(reapprove)
            await expect(action).to_have_count(0)
        await reset({"legacy": True})
        await expect(panel).to_have_count(0)
        await reconnect.press("Enter")
        assert await page.evaluate("fixture.calls().reconnect") == 1
        await reset({"pairing": True})
        await expect(panel).to_have_count(0)
        field = overlay.get_by_role("textbox", name=pairing)
        await field.fill("１２３４５６")
        await field.press("Enter")
        assert await page.evaluate("fixture.calls().pairing") == ["123456"]

    assert await page.evaluate("localStorage.length === 0 && sessionStorage.length === 0 && !window.violations")
    assert not failures, failures

async def run():
    from playwright.async_api import async_playwright, expect

    with TemporaryDirectory(prefix="rete-recovery-overlay-") as cache:
        process = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", SERVER, cache, cwd=Path(__file__).resolve().parents[2],
            env={"PATH": os.environ.get("PATH", os.defpath), "HOME": cache},
            stdout=asyncio.subprocess.PIPE,
        )
        try:
            line = await asyncio.wait_for(process.stdout.readline(), timeout=20)
            port = int(line)
            async with async_playwright() as playwright:
                browser = await playwright.chromium.launch(
                    channel="chrome", headless=True, timeout=TIMEOUT_MS,
                    args=["--disable-background-networking", "--no-proxy-server",
                          "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
                )
                try:
                    context = await browser.new_context(
                        viewport={"width": 320, "height": 740}, service_workers="block",
                    )
                    await asyncio.wait_for(exercise(context, f"http://127.0.0.1:{port}", expect), 75)
                finally:
                    await browser.close()
        finally:
            with suppress(ProcessLookupError):
                process.terminate()
            try:
                await asyncio.wait_for(process.wait(), timeout=5)
            except TimeoutError:
                with suppress(ProcessLookupError):
                    process.kill()
                await process.wait()

if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: actual session recovery overlay in offline 320px English and Korean Chrome")
