"""Check the KLIC guest grade receipt presentation in offline 320px Chrome."""
import asyncio
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

CLIENT = Path(__file__).resolve().parents[2]
ORIGIN = "https://rete-room-guest-fixture.invalid"
PAGE = """<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/fixture.css">
<div id="root" class="rete-ms"></div><script type="module" src="/fixture.js"></script>"""
CSP = "default-src 'none'; script-src 'self'; style-src 'self'; base-uri 'none'; form-action 'none'"
BUNDLE = """
import { build } from "vite";
const result = await build({
  configFile: false, envFile: false, publicDir: false, cacheDir: process.argv[1],
  logLevel: "error", css: { postcss: { plugins: [] } }, oxc: { jsx: { runtime: "automatic" } },
  build: { write: false, modulePreload: false, cssCodeSplit: false,
    rolldownOptions: { input: "tests/browser/guest-grade.js",
      output: { codeSplitting: false, entryFileNames: "fixture.js", assetFileNames: "fixture[extname]" } },
  },
});
process.stdout.write(JSON.stringify(Object.fromEntries(result.output.map(item => [
  "/" + item.fileName, String(item.type === "chunk" ? item.code : item.source),
]))));
"""
COPY = {
    "en-US": (
        "Web guest access", "Viewing only by default", "Denied. Current host approval required.",
        "Allowed. Current host approval confirmed.",
        "Denied. Tab, room participation or sign-in is no longer valid.",
        "Denied. This action is outside web guest access.", "Decision unavailable.",
    ),
    "ko-KR": (
        "웹 게스트 접근", "기본은 보기 전용", "거부. 현재 호스트 승인이 필요합니다.",
        "허용. 현재 호스트 승인을 확인했습니다.",
        "거부. 탭, 룸 참여 또는 로그인이 더 이상 유효하지 않습니다.",
        "거부. 웹 게스트 접근 범위를 벗어난 작업입니다.", "판정을 표시할 수 없습니다.",
    ),
}


async def bundle(directory, environment):
    process = await asyncio.create_subprocess_exec(
        "node", "--input-type=module", "--eval", BUNDLE, directory,
        cwd=CLIENT, env=environment, stdout=asyncio.subprocess.PIPE,
    )
    try:
        output, _ = await asyncio.wait_for(process.communicate(), 30)
    finally:
        if process.returncode is None:
            process.kill()
            await process.wait()
    if process.returncode != 0 or not output:
        raise RuntimeError("Could not bundle the guest grade fixture")
    files = json.loads(output)
    assert set(files) == {"/fixture.css", "/fixture.js"}
    return {
        ORIGIN + "/": ("text/html", PAGE),
        ORIGIN + "/fixture.css": ("text/css", files["/fixture.css"]),
        ORIGIN + "/fixture.js": ("text/javascript", files["/fixture.js"]),
    }


async def exercise(context, assets, labels):
    remaining = dict(assets)
    violations = []

    async def fulfill(route):
        if route.request.url == ORIGIN + "/favicon.ico" and route.request.method == "GET":
            await route.fulfill(status=204)
            return
        asset = remaining.pop(route.request.url, None) if route.request.method == "GET" else None
        if asset is None:
            violations.append(route.request.url)
            await route.abort()
            return
        mime, body = asset
        await route.fulfill(body=body, headers={
            "Content-Type": mime + "; charset=utf-8", "Content-Security-Policy": CSP,
            "Cache-Control": "no-store",
        })

    async def reject_socket(socket):
        violations.append(socket.url)
        await socket.close()

    await context.route("**/*", fulfill)
    await context.route_web_socket("**/*", reject_socket)
    page = await context.new_page()
    page.on("pageerror", lambda error: violations.append(str(error)))
    await page.goto(ORIGIN + "/")
    title, view, *statuses = labels
    panels = page.get_by_role("region", name=title, exact=True)
    await expect(panels).to_have_count(6)
    await expect(panels.first.get_by_text(view, exact=True)).to_be_visible()
    await expect(panels.first.get_by_role("status")).to_be_empty()
    for index, status in enumerate(statuses, 1):
        await expect(panels.nth(index).get_by_role("status")).to_have_text(status)
    await expect(page.locator("button, input, textarea")).to_have_count(0)
    assert await page.evaluate("""() => innerWidth === 320 &&
      document.documentElement.scrollWidth <= innerWidth &&
      [...document.querySelectorAll(".guest-surface-grade")].every(panel =>
        panel.scrollWidth <= panel.clientWidth && getComputedStyle(panel).getPropertyValue(
          "--klic-component-block-color-text").trim() !== "") &&
      localStorage.length === 0 && sessionStorage.length === 0 && document.cookie === ""
    """)
    assert not remaining and not violations, (remaining.keys(), violations)


async def run():
    with TemporaryDirectory(prefix="rete-guest-grade-") as directory:
        environment = {"HOME": directory, "TMPDIR": directory, "PATH": os.environ.get("PATH", os.defpath)}
        assets = await bundle(directory, environment)
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(
                channel="chrome", headless=True, env=environment, timeout=5_000,
                args=["--disable-background-networking", "--disable-component-update", "--disable-sync",
                      "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND"],
            )
            try:
                for locale, labels in COPY.items():
                    context = await browser.new_context(
                        locale=locale, offline=True, service_workers="block", reduced_motion="reduce",
                        viewport={"width": 320, "height": 800},
                    )
                    context.set_default_timeout(5_000)
                    try:
                        await asyncio.wait_for(exercise(context, assets, labels), 30)
                    finally:
                        await context.close()
            finally:
                await browser.close()


if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: offline Korean and English web guest grade at 320px")
