"""Exercise an isolated Vite fixture in offline 320px Chrome with synthetic sessions."""

import asyncio
import os
from contextlib import suppress
from pathlib import Path
from tempfile import TemporaryDirectory

CLIENT = Path(__file__).resolve().parents[2]
TIMEOUT_MS = 5_000
SERVER = r"""
import { createServer } from "node:http";
import { build } from "vite";

globalThis.fetch = () => { throw new Error("Network access disabled"); };
const result = await build({
  configFile: false, envFile: false, publicDir: false, cacheDir: process.argv[1],
  logLevel: "error", css: { postcss: { plugins: [] } },
  oxc: { jsx: { runtime: "automatic" } },
  build: {
    write: false, modulePreload: false, cssCodeSplit: false, assetsInlineLimit: 0,
    rolldownOptions: {
      input: "tests/browser/recovery-window.js",
      output: { codeSplitting: false, entryFileNames: "fixture.js", assetFileNames: "fixture[extname]" },
    },
  },
});
const files = new Map(result.output.map((asset) => [
  "/" + asset.fileName, asset.type === "chunk" ? asset.code : asset.source,
]));
if (files.size !== 2 || !files.has("/fixture.js") || !files.has("/fixture.css")) {
  throw new Error("Unexpected recovery fixture assets");
}
files.set("/", '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width, initial-scale=1">' +
  '<link rel="icon" href="/favicon.svg"><link rel="stylesheet" href="/fixture.css">' +
  '</head><body><main id="root" class="rete-ms"></main>' +
  '<script type="module" src="/fixture.js"></script></body></html>');
files.set("/favicon.svg", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16">' +
  '<rect width="16" height="16" rx="3" fill="#2641b9"/></svg>');

const types = {
  "/": "text/html", "/fixture.js": "text/javascript", "/fixture.css": "text/css",
  "/favicon.svg": "image/svg+xml",
};
const server = createServer((req, res) => {
  if (req.method !== "GET" || req.headers.host !== "127.0.0.1:" + server.address().port ||
      req.headers.cookie || req.headers.authorization || !Object.hasOwn(types, req.url)) {
    return res.writeHead(403).end();
  }
  res.writeHead(200, {
    "Content-Type": types[req.url] + "; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; " +
      "img-src 'self'; connect-src 'none'; form-action 'none'; base-uri 'none'",
  }).end(files.get(req.url));
});
server.listen(0, "127.0.0.1", () => console.log(server.address().port));
"""

CASES = (
    ({"enabled": False}, "Session view recovery is disabled.", "세션 보기 복구가 꺼져 있습니다."),
    ({"approved": False}, "Approve the session again", "세션을 다시 승인하세요"),
    ({"approvalGeneration": 2}, "Approve the session again", "세션을 다시 승인하세요"),
    ({"visible": False}, "The viewer was hidden.", "보기 화면이 숨겨졌습니다."),
    ({"target": "other-synthetic-target"}, "The target device changed.", "대상 장치가 바뀌었습니다."),
    ({"session": "other-synthetic-session"}, "The session changed.", "세션이 바뀌었습니다."),
)

async def exercise(context, origin, expect):
    failures = []
    allowed = {origin + path for path in ("/", "/fixture.js", "/fixture.css", "/favicon.svg")}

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
    page.on("response", lambda response: failures.append(f"HTTP {response.status}")
            if response.status >= 400 else None)
    await page.add_init_script("""window.violations = [];
        addEventListener("securitypolicyviolation", event => {
            window.violations.push(event.violatedDirective);
        });""")
    await page.goto(origin + "/")
    await page.wait_for_function("window.fixture !== undefined")
    panel = page.locator(".recovery-status")
    preview = panel.locator(".recovery-status-preview")
    status = panel.get_by_role("status")
    result = {"restores": 1, "applied": {
        "monitor": "synthetic-secondary", "scale": 1.25, "scrollX": 32, "scrollY": 64,
    }}

    async def reset(lang, patch=None):
        await page.evaluate("([lang, patch]) => fixture.reset(lang, patch)", [lang, patch or {}])

    async def check_layout():
        assert await page.evaluate("innerWidth === 320 && document.documentElement.scrollWidth <= 320")
        assert await panel.evaluate("node => node.scrollWidth <= node.clientWidth")
        assert await panel.evaluate("""node => Boolean(getComputedStyle(node)
            .getPropertyValue('--klic-component-block-color-panel').trim())""")

    for lang, action, elapsed, restoring, expired in (
        ("en", "Restore view", "1s elapsed · 15s limit", "Restoring the approved", "window expired"),
        ("ko", "보기 복구", "1초 경과 · 최대 15초", "승인된 세션 보기를 복구 중", "가능 시간이 지났습니다"),
    ):
        button = panel.get_by_role("button", name=action, exact=True)
        await reset(lang)
        await expect(panel).to_have_attribute("lang", lang)
        await expect(panel.get_by_role("timer")).to_have_text(elapsed)
        await expect(preview).to_have_css("filter", "blur(3px)")
        await check_layout()
        assert await page.evaluate("fixture.programmaticClick()")
        await button.focus()
        await button.press("Enter")
        await expect(status).to_contain_text(restoring)
        await expect(button).to_have_count(0)
        await check_layout()
        assert await page.evaluate("fixture.result()") == result
        assert await page.evaluate("fixture.result()") == result
        await expect(panel).to_have_count(0)

        await reset(lang)
        await button.click()
        await page.evaluate("fixture.expire()")
        assert await page.evaluate("fixture.result()") == {"restores": 0, "applied": None}
        await expect(status).to_contain_text(expired)
        await expect(preview).to_have_count(0)
        await check_layout()

        for patch, en, ko in CASES:
            await reset(lang)
            await button.click()
            await page.evaluate("patch => fixture.change(patch)", patch)
            await page.evaluate("fixture.change({})")
            assert await page.evaluate("fixture.result()") == {"restores": 0, "applied": None}
            await expect(status).to_contain_text(en if lang == "en" else ko)
            await expect(button).to_have_count(0)
            await expect(preview).to_have_count(0)
            await check_layout()

        await reset(lang, {"enabled": False})
        await expect(status).to_contain_text(CASES[0][1 if lang == "en" else 2])
        await expect(button).to_have_count(0)
        await check_layout()

    assert await page.evaluate("localStorage.length === 0 && sessionStorage.length === 0")
    assert await page.evaluate("violations") == []
    assert not failures, failures

async def run():
    from playwright.async_api import async_playwright, expect

    with TemporaryDirectory(prefix="rete-recovery-window-") as cache:
        process = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", SERVER, cache, cwd=CLIENT,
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
    print("PASS: synthetic recovery window in offline 320px English and Korean Chrome")
