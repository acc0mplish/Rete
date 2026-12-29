"""Check localized watermark status in an isolated synthetic Chrome page."""

import asyncio
import os
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

CLIENT = Path(__file__).resolve().parents[2]
ORIGIN = "http://watermark-status.test"
CSP = "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src 'self'"
BUNDLE = """
import { build } from "vite";
const { output } = await build({
  configFile: false, envFile: false, publicDir: false, logLevel: "error",
  cacheDir: process.argv[1], css: { postcss: { plugins: [] } },
  define: { "import.meta.env.VITE_RETE_SESSION_WATERMARK_PREVIEW": JSON.stringify("1") },
  oxc: { jsx: { runtime: "automatic" } },
  build: {
    write: false, modulePreload: false,
    rolldownOptions: {
      input: "tests/browser/watermark-status.js",
      output: { format: "iife", codeSplitting: false },
    },
  },
});
const [entry] = output;
if (output.length !== 1 || entry.type !== "chunk" || !entry.isEntry) {
  throw new Error("Expected one self-contained watermark status fixture");
}
process.stdout.write(entry.code);
"""
COPY = {
    "en": (
        "Synthetic watermark preview",
        "Screen, recording, and recognition samples were withheld.",
        {
            "applied": "The trace number was applied to the synthetic frame.",
            "entitlementRequired": "This session has no verified watermark entitlement.",
            "unsupportedSource": "The frame source is unsupported.",
            "hostCapabilityUnavailable": "Host watermark support is unavailable.",
            "viewerCapabilityUnavailable": "Viewer watermark support is unavailable.",
            "captureProtectionUnavailable": "Required OS capture protection is unavailable.",
            "unsupportedFormat": "The preview requires a synthetic BGRA frame.",
            "hardwareOnly": "Hardware-only surfaces are unsupported.",
            "invalidLayout": "The frame has an invalid size, row stride, or buffer length.",
            "missingApproval": "An approved trace number for this organization is required.",
            "inactive": "Watermark preview is off.",
        },
    ),
    "ko": (
        "합성 워터마크 미리보기",
        "화면, 녹화, 인식 표본을 제공하지 않았습니다.",
        {
            "applied": "합성 프레임에 추적 번호를 표시했습니다.",
            "entitlementRequired": "이 세션의 워터마크 사용 자격을 확인할 수 없습니다.",
            "unsupportedSource": "이 프레임 출처는 지원되지 않습니다.",
            "hostCapabilityUnavailable": "호스트 워터마크 지원을 사용할 수 없습니다.",
            "viewerCapabilityUnavailable": "뷰어 워터마크 지원을 사용할 수 없습니다.",
            "captureProtectionUnavailable": "정책에서 요구하는 OS 캡처 보호를 사용할 수 없습니다.",
            "unsupportedFormat": "미리보기에는 합성 BGRA 프레임이 필요합니다.",
            "hardwareOnly": "하드웨어 전용 표면은 지원되지 않습니다.",
            "invalidLayout": "프레임 크기, 행 간격 또는 버퍼 길이가 올바르지 않습니다.",
            "missingApproval": "이 조직에서 승인한 추적 번호가 필요합니다.",
            "inactive": "워터마크 미리보기가 꺼져 있습니다.",
        },
    ),
}


async def exercise(context, script, language):
    errors = []
    html = (
        f'<!doctype html><html lang="{language}"><meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width, initial-scale=1">'
        '<link rel="icon" href="/favicon.ico"><div id="root"></div>'
        '<script defer src="/fixture.js"></script>'
    )

    async def serve(route):
        url = route.request.url
        if route.request.method == "GET" and url == ORIGIN + "/":
            await route.fulfill(content_type="text/html", body=html,
                                headers={"Content-Security-Policy": CSP})
        elif route.request.method == "GET" and url == ORIGIN + "/fixture.js":
            await route.fulfill(content_type="text/javascript", body=script)
        elif route.request.method == "GET" and url == ORIGIN + "/favicon.ico":
            await route.fulfill(status=204)
        else:
            errors.append(url)
            await route.abort()

    await context.route("**/*", serve)
    page = await context.new_page()
    page.on("pageerror", lambda error: errors.append(str(error)))
    await page.goto(ORIGIN + "/")
    title, withheld, messages = COPY[language]
    panel = page.get_by_role("region", name=title)
    status = panel.get_by_role("status")
    await expect(panel).to_have_attribute("lang", language)
    for code, message in messages.items():
        await page.evaluate("(code) => window.showWatermarkStatus(code)", code)
        blocked = code not in ("applied", "inactive")
        paragraphs = status.locator("p")
        await expect(paragraphs).to_have_count(3 if blocked else 2 if code == "inactive" else 1)
        await expect(paragraphs.first).to_have_text(message)
        if code != "applied":
            await expect(paragraphs.last).to_have_text(withheld)
        await expect(status).to_be_visible()
        surface = panel.locator(".watermark-status-panel")
        await expect(surface).to_have_attribute("data-blocked", str(blocked).lower())
        color = "rgb(255, 244, 221)" if blocked else "rgb(255, 255, 255)"
        await expect(surface).to_have_css("background-color", color)
        assert await status.evaluate(
            "(el) => innerWidth === 320 && document.documentElement.scrollWidth <= innerWidth"
            " && el.scrollWidth <= el.clientWidth"
        ), (language, code)
    assert not errors, errors


async def run():
    with TemporaryDirectory(prefix="rete-watermark-status-") as directory:
        env = dict.fromkeys(("HOME", "USERPROFILE", "TMPDIR"), directory)
        env["PATH"] = os.environ.get("PATH", os.defpath)
        process = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", BUNDLE, directory,
            cwd=CLIENT, env=env, stdout=asyncio.subprocess.PIPE,
        )
        try:
            stdout, _ = await asyncio.wait_for(process.communicate(), 30)
        finally:
            if process.returncode is None:
                process.kill()
                await process.wait()
        if process.returncode or not stdout:
            raise RuntimeError("Could not bundle the watermark status fixture")

        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(
                channel="chrome", env=env, timeout=5000,
                args=["--disable-background-networking", "--disable-component-update",
                      "--disable-sync", "--no-proxy-server",
                      "--host-resolver-rules=MAP * ~NOTFOUND"],
            )
            try:
                for language, locale in (("en", "en-US"), ("ko", "ko-KR")):
                    context = await browser.new_context(
                        locale=locale, offline=True, service_workers="block",
                        viewport={"width": 320, "height": 800},
                    )
                    context.set_default_timeout(5000)
                    try:
                        await asyncio.wait_for(exercise(context, stdout.decode(), language), 30)
                    finally:
                        await context.close()
            finally:
                await browser.close()


if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: synthetic watermark status and distinct refusal reasons at 320px in English and Korean")
