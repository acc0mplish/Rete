"""Check saved-device actions in isolated Chrome with a spy transport."""

import asyncio
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

CLIENT = Path(__file__).resolve().parents[2]
ORIGIN = "https://saved-device-actions.invalid"
BUNDLE = """
import { build } from "vite";
import react from "@vitejs/plugin-react";
const result = await build({
  configFile: false, envFile: false, publicDir: false, logLevel: "silent",
  plugins: [react(), {
    name: "saved-device-fixture-store",
    enforce: "pre",
    resolveId(id) {
      if (id === "../lib/store") return "virtual:saved-device-store";
    },
    load(id) {
      if (id === "virtual:saved-device-store")
        return "export const useStore = select => select(window.savedDeviceFixture.state)";
    },
  }], cacheDir: process.argv[1],
  build: { write: false, modulePreload: false, cssCodeSplit: false, rolldownOptions: {
    input: "tests/browser/saved-device-actions.js",
    output: { entryFileNames: "fixture.js", assetFileNames: "fixture[extname]" }
  } }
});
process.stdout.write(JSON.stringify(Object.fromEntries(result.output.map((item) =>
  ["/" + item.fileName, item.type === "chunk" ? item.code : String(item.source)]
))));
"""
PAGE = """<!doctype html>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" href="data:,"><link rel="stylesheet" href="/fixture.css">
<div id="root"></div><script type="module" src="/fixture.js"></script>
"""
CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src data:; connect-src 'none'"
MODES = ("desktop", "viewOnly", "extension", "application", "terminal")
EN = ("Remote desktop", "View only", "Extend display", "Remote app", "Open terminal")
KO = ("원격 데스크톱", "보기 전용", "디스플레이 확장", "원격 앱", "터미널 열기")


async def bundle(directory, environment):
    process = await asyncio.create_subprocess_exec(
        "node", "--input-type=module", "--eval", BUNDLE, directory,
        cwd=CLIENT, env=environment, stdout=asyncio.subprocess.PIPE,
    )
    try:
        output, _ = await asyncio.wait_for(process.communicate(), 30)
        assert process.returncode == 0 and output, "Fixture bundle failed"
    finally:
        if process.returncode is None:
            process.kill()
            await process.wait()
    files = json.loads(output)
    assert set(files) == {"/fixture.js", "/fixture.css"}
    return files


async def exercise(context, files):
    failures = []
    assets = {
        ORIGIN + "/": ("text/html", PAGE),
        ORIGIN + "/fixture.js": ("text/javascript", files["/fixture.js"]),
        ORIGIN + "/fixture.css": ("text/css", files["/fixture.css"]),
    }

    async def route_asset(route):
        entry = assets.get(route.request.url) if route.request.method == "GET" else None
        if entry is None:
            failures.append(route.request.url)
            await route.abort()
            return
        content_type, body = entry
        await route.fulfill(content_type=content_type, body=body, headers={"Content-Security-Policy": CSP})

    async def reject_socket(socket):
        failures.append(socket.url)
        await socket.close()

    await context.route("**/*", route_asset)
    await context.route_web_socket("**/*", reject_socket)
    page = await context.new_page()
    page.set_default_timeout(5_000)
    page.on("pageerror", lambda error: failures.append(str(error)))
    await page.add_init_script("""
      window.policyViolations = [];
      addEventListener("securitypolicyviolation", event => policyViolations.push(event.violatedDirective));
    """)
    await page.goto(ORIGIN)
    await page.wait_for_function("window.savedDeviceFixture !== undefined")
    for name in EN:
        await page.get_by_role("button", name=name, exact=True).click()
    calls = await page.evaluate("savedDeviceFixture.calls")
    assert tuple(call["mode"] for call in calls) == MODES
    common = {"server": "relay.test", "code": "123456", "pairing": None}
    quality = {"fps": 30, "bitrateKbps": 2000, "maxShort": 1080, "adaptive": True, "codec": "h264"}
    expected = [{**common, "mode": mode, "settings": quality} for mode in MODES[:-1]]
    expected[2]["extension"] = {"width": 1600, "height": 900, "position": "below", "follow": True}
    assert calls == [*expected, {**common, "mode": "terminal"}]

    await page.evaluate("savedDeviceFixture.render('ko', true)")
    for name in KO:
        button = page.get_by_role("button", name=name, exact=True)
        await expect(button).to_be_disabled()
        await expect(button).to_have_accessible_description("이미 연결 중입니다.")
    await page.evaluate("savedDeviceFixture.render('ko', false, false)")
    app = page.get_by_role("button", name=KO[3], exact=True)
    await expect(app).to_be_disabled()
    await expect(app).to_have_accessible_description("이 기기 또는 클라이언트에서 사용할 수 없는 작업입니다.")
    desktop = page.get_by_role("button", name=KO[0], exact=True)
    await desktop.click()
    calls = [*calls, expected[0]]
    assert await page.evaluate("savedDeviceFixture.calls") == calls
    for scenario in ("relay", "device"):
        await page.evaluate("savedDeviceFixture.render('ko', false, false)")
        await expect(page.get_by_role("status")).to_have_count(0)
        await expect(desktop).to_be_enabled()
        await page.evaluate("(scenario) => savedDeviceFixture.invalidate(scenario)", scenario)
        await desktop.click()
        await expect(page.get_by_role("status")).to_have_text("저장 기기 또는 중계가 변경되었습니다. 기기를 다시 선택하세요.")
        await expect(desktop).to_be_disabled()
    assert await page.evaluate("savedDeviceFixture.calls") == calls
    await page.evaluate("savedDeviceFixture.render('ko', false, true, true)")
    watch = page.get_by_role("button", name=KO[1], exact=True)
    await expect(watch).to_be_enabled()
    await page.evaluate("savedDeviceFixture.transition('viewOnly', true)")
    await expect(watch).to_be_disabled()
    await expect(watch).to_have_accessible_description("현재 탭의 제어 모드 전환이 끝날 때까지 기다리세요.")
    await page.evaluate("savedDeviceFixture.transition('viewOnly', false, true)")
    await expect(watch).to_be_enabled()
    await watch.click()
    await page.evaluate("savedDeviceFixture.transition('viewOnly', false)")
    await page.evaluate("savedDeviceFixture.transition('viewOnly', true)")
    await expect(watch).to_be_disabled()
    await page.evaluate("savedDeviceFixture.transition('desktop', false)")
    await expect(watch).to_be_enabled()
    await desktop.click()
    assert await page.evaluate("savedDeviceFixture.calls") == [*calls, {"id": "watch"}, {"id": "watch"}]
    assert await page.evaluate("policyViolations") == []
    assert not failures, failures


async def run():
    with TemporaryDirectory(prefix="rete-saved-device-actions-") as directory:
        environment = {name: directory for name in ("HOME", "USERPROFILE", "TMPDIR")}
        environment["PATH"] = os.environ.get("PATH", os.defpath)
        files = await bundle(directory, environment)
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(
                channel="chrome", headless=True, env=environment,
                args=["--disable-background-networking", "--disable-component-update",
                      "--disable-sync", "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND"],
            )
            try:
                context = await browser.new_context(
                    locale="en-US", service_workers="block", viewport={"width": 320, "height": 800},
                )
                await asyncio.wait_for(exercise(context, files), 30)
            finally:
                await browser.close()


if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: saved-device modes, stale targets, and English/Korean availability")
