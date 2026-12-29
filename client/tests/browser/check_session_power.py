"""Exercise session power and local battery in real Chrome with synthetic inputs."""

import asyncio
import os
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect


CLIENT = Path(__file__).resolve().parents[2]
BUNDLE = """
import { build } from "vite";
const result = await build({
  configFile: false, envFile: false, publicDir: false, logLevel: "error",
  cacheDir: process.argv[1], css: { postcss: { plugins: [] } },
  oxc: { jsx: { runtime: "automatic" } },
  build: {
    write: false,
    rolldownOptions: {
      input: "tests/browser/session-power.js",
      output: { format: "iife", codeSplitting: false },
    },
  },
});
const [entry] = result.output;
if (result.output.length !== 1 || entry.type !== "chunk") {
  throw new Error("Expected one self-contained fixture script");
}
process.stdout.write(entry.code);
"""
COPY = {
    "en": (
        "Remote host power", "This device’s power", "Hold sleep for this session",
        "Requesting sleep hold", "Host session disconnected.",
        "Could not release your sleep hold.", "Retry release",
    ),
    "ko": (
        "원격 호스트 전원", "이 기기 전원", "이 세션 동안 절전 보류",
        "절전 보류 요청 중", "호스트 세션 연결이 종료되었습니다.",
        "내 절전 보류를 해제하지 못했습니다.", "해제 재시도",
    ),
}


async def exercise(context, bundle, lang):
    errors = []
    page = await context.new_page()
    page.on("pageerror", lambda error: errors.append(str(error)))
    await page.set_content(
        '<!doctype html><meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width, initial-scale=1">'
        '<meta http-equiv="Content-Security-Policy" '
        "content=\"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'\">"
        '<div id="root"></div>'
    )
    await page.add_script_tag(content=bundle)
    host, local, request, pending, disconnected, failed, retry = COPY[lang]
    panel = page.get_by_role("region", name=host)
    status = panel.get_by_role("status")
    await expect(page.locator("html")).to_have_attribute("lang", lang)
    await expect(panel).to_contain_text("42%")
    device = page.get_by_role("button", name=f"{local} · 67%", exact=False)
    await expect(device).to_be_visible()
    await panel.get_by_role("button", name=request).click()
    await expect(status).to_contain_text(pending)
    await page.evaluate("window.sessionPowerFixture.end()")
    await expect(status).to_contain_text(disconnected)
    await page.evaluate("window.sessionPowerFixture.grant()")
    await expect(status).to_contain_text(failed)
    await panel.get_by_role("button", name=retry).click()
    await expect(panel.get_by_role("button")).to_have_count(0)
    await expect(status).to_have_text(disconnected)
    assert await page.evaluate("window.sessionPowerFixture.releases()") == 2
    await expect(device).to_be_visible()
    assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    assert not errors, errors


async def run():
    with TemporaryDirectory(prefix="rete-session-power-") as directory:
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
            raise RuntimeError("Could not bundle the synthetic session power fixture")

        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(
                channel="chrome", env=env, timeout=5000,
                args=["--disable-background-networking", "--disable-component-update",
                      "--disable-sync", "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND"],
            )
            try:
                for lang, locale in (("en", "en-US"), ("ko", "ko-KR")):
                    context = await browser.new_context(
                        locale=locale, offline=True, service_workers="block",
                        viewport={"width": 320, "height": 800},
                    )
                    try:
                        await asyncio.wait_for(exercise(context, stdout.decode(), lang), 30)
                    finally:
                        await context.close()
            finally:
                await browser.close()


if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: Korean and English session power, late cleanup, and local battery distinction")
