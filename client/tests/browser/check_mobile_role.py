"""Strict offline Vite fixture for the read-only mobile role panel in 320px Chrome."""
import asyncio
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

CLIENT = Path(__file__).resolve().parents[2]
ORIGIN = "https://rete-mobile-role.invalid"
CSP = (
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src data:; "
    "connect-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"
)
PAGE = """<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="icon" href="data:,"><link rel="stylesheet" href="/fixture.css">
<div id="root" class="rete-ms"></div><script type="module" src="/fixture.js"></script>"""
BUNDLE = """
import { build } from "vite";
const result = await build({
  configFile: false, envFile: false, publicDir: false, cacheDir: process.argv[1],
  logLevel: "error", css: { postcss: { plugins: [] } }, oxc: { jsx: { runtime: "automatic" } },
  build: { write: false, assetsInlineLimit: 0, modulePreload: false, cssCodeSplit: false,
    rolldownOptions: { input: "tests/browser/mobile-role.js",
      output: { codeSplitting: false, entryFileNames: "fixture.js", assetFileNames: "fixture[extname]" } },
  },
});
process.stdout.write(JSON.stringify(Object.fromEntries(result.output.map(item => [
  "/" + item.fileName, String(item.type === "chunk" ? item.code : item.source),
]))));
"""
COPY = {
    "ko-KR": dict(
        controller="제어기", share="화면 공유", enabled="입력 허용", unknown="입력 상태 알 수 없음",
        viewOnly="보기 전용", disabled="입력 사용 안 함", stale="오래된 신호", delayed="보고 지연",
        seen="마지막 확인", denied="현재 범위에서 볼 수 있는 모바일 역할이 없습니다.",
        unavailable="이 기기에 반환된 모바일 역할이 없습니다.",
        unmatched="현재 기기와 등록 세대에 맞는 모바일 역할이 없습니다.", outage=("장애", "오프라인")),
    "en-US": dict(
        controller="Controller", share="Screen share", enabled="Input enabled", unknown="Input unknown",
        viewOnly="View only", disabled="Input disabled", stale="Stale signal", delayed="Report delayed",
        seen="Last seen", denied="No mobile role is visible in the current scope.",
        unavailable="No mobile role was returned for this device.",
        unmatched="No mobile role matches this device and generation.", outage=("outage", "offline")),
}


async def bundle(directory, environment):
    process = await asyncio.create_subprocess_exec(
        "node", "--input-type=module", "--eval", BUNDLE, directory,
        cwd=CLIENT, env=environment, stdout=asyncio.subprocess.PIPE)
    try:
        output, _ = await asyncio.wait_for(process.communicate(), 30)
    finally:
        if process.returncode is None:
            process.kill()
            await process.wait()
    if process.returncode != 0 or not output:
        raise RuntimeError("Could not bundle the mobile role fixture")
    files = json.loads(output)
    assert set(files) == {"/fixture.css", "/fixture.js"}, files.keys()
    return files


async def exercise(context, assets, labels):
    remaining, violations = dict(assets), []
    async def fulfill(route):
        request = route.request
        asset = remaining.pop(request.url, None) if request.method == "GET" else None
        if asset is None:
            violations.append((request.method, request.url))
            await route.abort()
            return
        mime, body = asset
        await route.fulfill(body=body, headers={
            "Content-Type": mime + "; charset=utf-8", "Content-Security-Policy": CSP,
            "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
        })
    async def reject_socket(socket):
        violations.append(socket.url)
        await socket.close()
    await context.route("**/*", fulfill)
    await context.route_web_socket("**/*", reject_socket)
    page = await context.new_page()
    page.on("pageerror", lambda error: violations.append(str(error)))
    await page.add_init_script("""
      window.mobileRolePolicyViolations = [];
      addEventListener("securitypolicyviolation", event => mobileRolePolicyViolations.push(event.violatedDirective));
    """)
    await page.goto(ORIGIN + "/")
    panel = page.get_by_test_id("mobile-role")
    field = page.get_by_test_id("mobile-role-input")
    seen = page.get_by_test_id("mobile-role-last-seen")
    empty = page.get_by_test_id("mobile-role-empty")
    async def show(name):
        await page.evaluate("name => window.mobileRoleFixture.show(name)", name)
        await page.evaluate("() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))")
    async def narrow():
        assert await page.evaluate("""() => innerWidth === 320 &&
            document.documentElement.scrollWidth <= innerWidth &&
            [...document.querySelectorAll(".rete-mobile-role")].every(
              element => element.scrollWidth <= element.clientWidth) &&
            getComputedStyle(document.querySelector(".rete-mobile-role")).getPropertyValue(
              "--klic-component-card-background-default").trim() !== ""
        """), "Mobile role fixture overflows or lacks KLIC tokens at 320px"
    await expect(panel).to_have_attribute("data-state", "accepted")
    await expect(panel).to_have_attribute("data-device-id", "fixture-device")
    await expect(panel).to_have_attribute("data-generation", "2")
    await expect(panel).to_have_attribute("data-role", "controller")
    await expect(panel).to_have_attribute("data-input", "enabled")
    await expect(field).to_have_text(labels["enabled"])
    await expect(seen).to_have_count(0)
    await narrow()
    await show("stale")
    await expect(panel).to_have_attribute("data-role", "share")
    await expect(panel).to_have_attribute("data-display", "stale")
    await expect(panel).to_have_attribute("data-input", "unknown")
    await expect(panel).to_have_attribute("data-delayed", "true")
    await expect(field).to_have_text(labels["unknown"])
    await expect(panel).to_contain_text(labels["stale"])
    await expect(panel).to_contain_text(labels["delayed"])
    await expect(seen).to_contain_text(labels["seen"])
    await expect(panel).not_to_contain_text(labels["enabled"])
    await expect(seen.locator("time")).to_have_attribute("datetime", "2026-12-30T12:34:56.000Z")
    await expect(seen.locator("time")).to_have_text("2026-12-30 12:34:56 UTC")
    text = (await panel.inner_text()).lower()
    assert not any(word.lower() in text for word in labels["outage"]), text
    await narrow()
    await show("ios-share")
    await expect(panel).to_have_attribute("data-role", "share")
    await expect(panel).to_have_attribute("data-input", "view-only")
    await expect(field).to_have_text(labels["viewOnly"])
    await expect(panel).not_to_contain_text(labels["enabled"])
    await show("enabled")
    await expect(panel).to_have_attribute("data-input", "enabled")
    await show("stopped")
    await expect(panel).to_have_attribute("data-display", "stopped")
    await show("enabled")
    await expect(panel).to_have_attribute("data-display", "stopped")
    await expect(panel).to_have_attribute("data-input", "disabled")
    await show("alternate")
    await expect(panel).to_have_attribute("data-device-id", "fixture-other-device")
    await show("enabled")
    await expect(panel).to_have_attribute("data-state", "cleared")
    await show("restored")
    await expect(panel).to_have_attribute("data-input", "enabled")
    await show("denied")
    await expect(panel).to_have_attribute("data-state", "cleared")
    await expect(panel).to_have_attribute("data-reason", "denied")
    await expect(empty).to_have_text(labels["denied"])
    await expect(panel.locator("dl")).to_have_count(0)
    await expect(panel.get_by_text(labels["controller"], exact=True)).to_have_count(0)
    for replay in ("enabled", "restored", "late-epoch"):
        await show(replay)
        await expect(panel).to_have_attribute("data-state", "cleared")
        await expect(panel.locator("dl, time")).to_have_count(0)
    await show("access-failure")
    await expect(panel).to_have_attribute("data-reason", "unavailable")
    await expect(empty).to_have_text(labels["unavailable"])
    for sequence, scenario in enumerate(("replaced-old", "other-device", "other-org", "other-site"), 7):
        await show(f"fresh-{sequence}")
        await expect(panel).to_have_attribute("data-state", "accepted")
        await show(scenario)
        await expect(panel).to_have_attribute("data-state", "cleared")
        await expect(panel).to_have_attribute("data-reason", "unmatched")
        await expect(empty).to_have_text(labels["unmatched"])
        await expect(panel.locator("dl, time")).to_have_count(0)
    await show("replaced-new")
    await expect(panel).to_have_attribute("data-state", "accepted")
    await expect(panel).to_have_attribute("data-device-id", "fixture-device")
    await expect(panel).to_have_attribute("data-generation", "3")
    await expect(panel).to_have_attribute("data-role", "share")
    await expect(panel).to_have_attribute("data-input", "disabled")
    await expect(field).to_have_text(labels["disabled"])
    await expect(empty).to_have_count(0)
    await narrow()

    assert await page.evaluate("mobileRolePolicyViolations") == []
    assert not remaining and not violations, (remaining.keys(), violations)

async def run():
    if not __debug__:
        raise RuntimeError("The mobile role fixture requires Python assertions")
    with TemporaryDirectory(prefix="rete-mobile-role-") as directory:
        environment = {"HOME": directory, "TMPDIR": directory, "PATH": os.environ.get("PATH", os.defpath)}
        files = await bundle(directory, environment)
        assets = {
            ORIGIN + "/": ("text/html", PAGE),
            ORIGIN + "/fixture.css": ("text/css", files["/fixture.css"]),
            ORIGIN + "/fixture.js": ("text/javascript", files["/fixture.js"]),
        }
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(
                channel="chrome", headless=True, env=environment, timeout=5_000,
                args=["--disable-background-networking", "--disable-component-update", "--disable-sync",
                      "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND",
                      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
            )
            try:
                for locale, labels in COPY.items():
                    context = await browser.new_context(
                        locale=locale, offline=True, service_workers="block",
                        reduced_motion="reduce", viewport={"width": 320, "height": 800},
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
    print("PASS: isolated Korean and English mobile role fixture at 320px in Chrome")
