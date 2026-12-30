"""Check live privacy recovery notices in isolated Chrome without a network server."""

import asyncio
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

from check_layout_review import CLIENT, TIMEOUT_MS, VITE_SERVER

BUNDLE = (
    VITE_SERVER.split("const server = createServer", 1)[0]
    .replace('import { createServer } from "node:http";', "")
    .replace("tests/browser/layout-review.js", "tests/browser/virtual-recovery.js")
    .replace("    resolveId(id) {", """    resolveId(id) {
      if (id === "./audio-worklet?worker&url") return "\\0fixture-worklet";
      if (id === "./riv-module.ts") return "\\0fixture-riv";""")
    .replace("    load(id) {", """    load(id) {
      if (id === "\\0fixture-worklet") return 'export default "data:,"';
      if (id === "\\0fixture-riv") return 'export const rivBackend = Promise.resolve(null);';""")
    + "console.log(JSON.stringify(Object.fromEntries(files)));"
)
ORIGIN = "http://virtual-recovery.invalid"
PENDING = "local display recovery still pending"
LOST = "virtual display lost during privacy mode"
DRIVER = "virtual display driver unavailable during privacy mode"
COPY = {
    "en": (
        "Virtual display", "Apply layout", "Remove all and use auto",
        "The reported display layout changed", "Local display recovery is still pending.",
        "The virtual display was lost during privacy mode.", "The virtual display driver is unavailable.",
    ),
    "ko": (
        "가상 디스플레이", "배치 적용", "모두 제거하고 자동 설정 사용",
        "보고된 화면 배치가 변경", "로컬 디스플레이 복구가 아직 완료되지 않았습니다.",
        "프라이버시 모드 중 가상 디스플레이 연결이 끊어졌습니다.",
        "가상 디스플레이 드라이버를 사용할 수 없어 가상 화면을 제공할 수 없습니다.",
    ),
}
CSP = (
    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
    "img-src data:; font-src data:; form-action 'none'"
)


async def exercise(context, files, lang, width):
    failures = []
    paths = {"/": "text/html", "/fixture.js": "text/javascript", "/fixture.css": "text/css"}
    assets = {ORIGIN + path: (files[path], kind) for path, kind in paths.items()}

    async def restrict(route):
        asset = assets.get(route.request.url)
        if route.request.method == "GET" and asset:
            body, kind = asset
            await route.fulfill(body=body, headers={
                "Content-Type": kind + "; charset=utf-8",
                "Content-Security-Policy": CSP,
                "Cache-Control": "no-store",
            })
        else:
            failures.append(f"Unexpected request: {route.request.url}")
            await route.abort()

    async def reject_socket(socket):
        failures.append(f"Unexpected WebSocket: {socket.url}")
        await socket.close()

    await context.route("**/*", restrict)
    await context.route_web_socket("**/*", reject_socket)
    context.set_default_timeout(TIMEOUT_MS)
    page = await context.new_page()
    page.on("pageerror", lambda error: failures.append(str(error)))
    await page.add_init_script("""
        window.policyViolations = [];
        addEventListener("securitypolicyviolation", event =>
            window.policyViolations.push(event.violatedDirective));
    """)
    await page.goto(ORIGIN + "/")
    await page.evaluate("lang => window.recoveryFixture.setup(lang)", lang)

    title, apply_name, clear_name, conflict_copy, pending_copy, lost_copy, driver_copy = COPY[lang]
    panel = page.get_by_role("form", name=title, exact=True)
    notice = panel.get_by_test_id("virtual-restore-reason")
    conflict = panel.get_by_test_id("virtual-layout-conflict")
    apply = panel.locator('button[type="submit"]')
    clear = panel.get_by_role("button", name=clear_name, exact=True)
    confirm = panel.get_by_test_id("virtual-layout-confirm")
    cancel = panel.get_by_test_id("virtual-layout-cancel")

    async def report(state, detail):
        await page.evaluate("event => window.recoveryFixture.report(event)", [state, detail])

    async def fits(*controls):
        assert await page.evaluate(
            "width => innerWidth === width && document.documentElement.scrollWidth <= width", width
        )
        for control in controls:
            bounds = await control.bounding_box()
            assert bounds and bounds["x"] >= 0 and bounds["x"] + bounds["width"] <= width, bounds

    async def unaffected():
        await expect(apply).to_have_accessible_name(apply_name)
        await expect(conflict).to_be_visible()
        await expect(conflict).to_contain_text(conflict_copy)
        for button in (apply, clear):
            await expect(button).to_be_visible()
            await expect(button).to_be_enabled()
        await fits(panel, conflict, apply, clear)
        effects = await page.evaluate("window.recoveryFixture.effects()")
        assert effects == {"commands": [], "saved": []}, effects

    async def shows(copy):
        await expect(notice).to_be_visible()
        await expect(notice).to_have_attribute("role", "status")
        await expect(notice).to_have_attribute("lang", lang)
        await expect(notice).to_have_text(copy)
        await fits(notice)
        await unaffected()

    await expect(notice).to_have_count(0)
    await unaffected()
    await report("failed", PENDING)
    await shows(pending_copy)
    for button in (apply, clear):
        await button.click()
        await expect(confirm).to_be_visible()
        await expect(cancel).to_be_visible()
        await fits(confirm, cancel)
        await cancel.click()
        await expect(confirm).to_have_count(0)
        await shows(pending_copy)

    await report("unavailable", DRIVER)
    await shows(driver_copy)
    await report("unavailable", LOST)
    await shows(lost_copy)
    for state, detail in (("failed", "input-protection-required"), ("off", None)):
        await report(state, detail)
        await expect(notice).to_have_count(0)
        await unaffected()
        await report("failed", PENDING)
        await shows(pending_copy)

    for detail, copy in ((PENDING, pending_copy), (LOST, lost_copy), (DRIVER, driver_copy)):
        await report("failed", detail)
        await shows(copy)
        await page.evaluate("window.recoveryFixture.replaceSession()")
        await expect(notice).to_have_count(0)
        await unaffected()
    assert await page.evaluate("window.policyViolations") == []
    assert not failures, failures


async def run():
    with TemporaryDirectory(prefix="rete-virtual-recovery-") as directory:
        environment = {name: directory for name in ("HOME", "USERPROFILE", "TMPDIR")}
        environment["PATH"] = os.environ.get("PATH", os.defpath)
        process = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", BUNDLE, str(Path(directory) / "vite"),
            cwd=CLIENT, env=environment, stdout=asyncio.subprocess.PIPE,
        )
        try:
            output, _ = await asyncio.wait_for(process.communicate(), timeout=30)
            assert process.returncode == 0, "Fixture bundling failed"
            files = json.loads(output)
        finally:
            if process.returncode is None:
                process.kill()
                await process.communicate()

        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(
                channel="chrome", headless=True, env=environment, timeout=TIMEOUT_MS,
                args=[
                    "--disable-background-networking", "--disable-component-update", "--disable-sync",
                    "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND",
                    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
                ],
            )
            try:
                for lang, locale in (("en", "en-US"), ("ko", "ko-KR")):
                    for width in (320, 1280):
                        context = await browser.new_context(
                            locale=locale, service_workers="block", reduced_motion="reduce",
                            viewport={"width": width, "height": 900},
                        )
                        try:
                            await asyncio.wait_for(exercise(context, files, lang, width), 30)
                        finally:
                            await context.close()
            finally:
                await browser.close()


if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: live virtual recovery in English and Korean at 320px and 1280px")
