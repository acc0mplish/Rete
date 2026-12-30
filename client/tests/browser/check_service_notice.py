"""Exercise the real home service notices in Chrome with synthetic host states."""

import asyncio
import json
import os
from contextlib import suppress
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

CLIENT = Path(__file__).resolve().parents[2]
ORIGIN = "http://service-notice-fixture.test"
BUNDLE = r"""
import { build } from "vite";
const result = await build({
  envFile: false, publicDir: false,
  cacheDir: process.argv[1], logLevel: "error",
  css: { postcss: { plugins: [] } },
  plugins: [{
    name: "synthetic-host-backend",
    enforce: "pre",
    resolveId(id, importer) {
      if (importer?.endsWith("/lib/api.ts") && ["./backend/tauri", "./backend/web"].includes(id)) {
        return "\0synthetic-host-backend";
      }
    },
    load(id) {
      if (id === "\0synthetic-host-backend") {
        return 'export const tauriBackend = () => ({ kind: "desktop" }); export const webBackend = tauriBackend;';
      }
    },
  }],
  build: {
    write: false, modulePreload: false, cssCodeSplit: false,
    assetsInlineLimit: () => true,
    rolldownOptions: {
      input: "tests/browser/service-notice.js",
      output: { codeSplitting: false, entryFileNames: "fixture.js", assetFileNames: "fixture[extname]" },
    },
  },
});
console.log(JSON.stringify(Object.fromEntries(result.output.map((item) => [
  "/" + item.fileName, item.type === "chunk" ? item.code : item.source,
]))));
"""
HTML = """<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" href="data:,"><link rel="stylesheet" href="/fixture.css">
<div id="root"></div><script type="module" src="/fixture.js"></script>"""
CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src data:; font-src data:"
COPY = {
    "en": (
        "Service status unconfirmed", "Check the Rete host service status in Windows Services, then return here to recheck.",
        "No active console", "Open the desktop on this computer, then check the status in Rete again.",
        "A different console session is active", "Check the host status in Rete in the active console session.",
        "Starting", "Starting the host service…", "Service not running", "Start the service",
        "Ready to connect", "Not connected to the server", "Connecting to the server",
    ),
    "ko": (
        "서비스 상태 미확인", "Windows 서비스에서 Rete 호스트 서비스 상태를 확인한 뒤 여기에서 다시 확인하세요.",
        "활성 콘솔 없음", "이 컴퓨터에서 바탕 화면을 연 뒤 Rete에서 상태를 다시 확인하세요.",
        "다른 콘솔 세션 활성화됨", "활성 콘솔 세션에서 Rete의 호스트 상태를 확인하세요.",
        "시작 중", "호스트 서비스 시작 중…", "서비스 중지됨", "서비스 시작",
        "연결 가능", "서버 연결 끊김", "서버에 연결 중",
    ),
}


async def exercise(context, files, lang):
    errors = []

    async def serve(route):
        url = route.request.url
        path = url.removeprefix(ORIGIN)
        if route.request.method != "GET" or url != ORIGIN + path or path not in files:
            errors.append(f"Unexpected request: {url}")
            await route.abort()
            return
        body, content_type = files[path]
        await route.fulfill(body=body, content_type=content_type, headers={"Content-Security-Policy": CSP})

    async def reject_socket(socket):
        errors.append("Unexpected WebSocket")
        await socket.close()

    await context.route("**/*", serve)
    await context.route_web_socket("**/*", reject_socket)
    context.set_default_timeout(5_000)
    page = await context.new_page()
    page.on("pageerror", lambda error: errors.append(str(error)))
    await page.goto(ORIGIN + "/")
    await expect(page.locator("html")).to_have_attribute("lang", lang)
    host = page.locator(".host-card")
    pill = host.locator(".status-pill")
    notice = host.locator(".alert")
    (unknown, unknown_hint, no_console, console_hint, elsewhere, elsewhere_hint, starting, starting_hint,
     stopped, start_label, online, offline, connecting) = COPY[lang]
    start = host.get_by_role("button", name=start_label, exact=True)

    async def set_host(runtime, server="connected"):
        await page.evaluate("([runtime, server]) => serviceFixture.setHost(runtime, server)", [runtime, server])

    await expect(host.locator(".status-pill.muted")).to_have_text(starting)
    await expect(notice).to_have_count(0)
    await expect(start).to_have_count(0)
    for runtime, status, hint, tone, role in (
        ("unknown", unknown, unknown_hint, "warn", "alert"),
        ("no-console", no_console, console_hint, "warn", "alert"),
        ("elsewhere", elsewhere, elsewhere_hint, "muted", "status"),
        ("starting", starting, starting_hint, "warn", "status"),
    ):
        await set_host(runtime)
        await expect(host.locator(f".status-pill.{tone}")).to_have_text(status)
        await expect(host.get_by_role(role)).to_have_text(hint)
        await expect(start).to_have_count(0)
        await expect(host.locator(".codes")).to_have_count(0)
        if role == "alert":
            await expect(host.locator(".alert.warn")).to_be_visible()
        assert await notice.evaluate("""element =>
            element.scrollWidth <= element.clientWidth &&
            document.documentElement.scrollWidth <= innerWidth""")

    assert await page.evaluate("serviceFixture.calls") == []
    await set_host("stopped")
    await expect(pill).to_have_text(stopped)
    await expect(host.locator(".alert.bad")).to_be_visible()
    await expect(host.locator(".codes")).to_have_count(0)
    await start.click()
    for server, status in (("connected", online), ("disconnected", offline), ("connecting", connecting)):
        await set_host("running", server)
        await expect(pill).to_have_text(status)
        await expect(notice).to_have_count(0)
        await expect(start).to_have_count(0)
        code = host.locator(".big-code")
        if server == "connected":
            await expect(code).to_be_enabled()
        else:
            await expect(code).to_be_disabled()
    assert await page.evaluate("serviceFixture.calls") == [{"cmd": "startService"}]
    assert not errors, errors


async def run():
    with TemporaryDirectory(prefix="rete-service-notice-") as directory:
        env = dict.fromkeys(("HOME", "USERPROFILE", "TMPDIR"), directory)
        env["PATH"] = os.environ.get("PATH", os.defpath)
        process = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", BUNDLE, directory,
            cwd=CLIENT, env=env, stdout=asyncio.subprocess.PIPE,
        )
        try:
            output, _ = await asyncio.wait_for(process.communicate(), 30)
            if process.returncode != 0:
                raise RuntimeError(f"Fixture build failed ({process.returncode})")
            bundle = json.loads(output)
        finally:
            if process.returncode is None:
                with suppress(ProcessLookupError):
                    process.kill()
                await process.wait()
        files = {"/": (HTML, "text/html"), "/fixture.js": (bundle["/fixture.js"], "text/javascript"),
                 "/fixture.css": (bundle["/fixture.css"], "text/css")}
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(
                channel="chrome", headless=True, env=env,
                args=["--disable-background-networking", "--disable-component-update", "--disable-sync",
                      "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND"],
            )
            try:
                for lang, locale in (("en", "en-US"), ("ko", "ko-KR")):
                    for width in (320, 1280):
                        context = await browser.new_context(
                            locale=locale, viewport={"width": width, "height": 800}, service_workers="block",
                        )
                        try:
                            await exercise(context, files, lang)
                        finally:
                            await context.close()
            finally:
                await browser.close()

if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: English/Korean home service notices at 320px and 1280px")
