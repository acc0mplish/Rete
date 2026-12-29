"""Exercise synthetic room presence in an offline Chrome context at 320px."""
import asyncio
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

CLIENT = Path(__file__).resolve().parents[2]
ORIGIN = "https://rete-presence-fixture.invalid"
CSP = "default-src 'none'; script-src 'self'; style-src 'self'; base-uri 'none'; form-action 'none'"
PAGE = """<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Room presence fixture</title>
<link rel="stylesheet" href="/fixture.css">
<div id="root" class="rete-ms"></div><script type="module" src="/fixture.js"></script>"""
BUNDLE = """
import { build } from "vite";
const result = await build({
  configFile: false, envFile: false, publicDir: false, cacheDir: process.argv[1],
  logLevel: "error", css: { postcss: { plugins: [] } }, oxc: { jsx: { runtime: "automatic" } },
  build: { write: false, modulePreload: false, cssCodeSplit: false, assetsInlineLimit: 0,
    rolldownOptions: { input: "tests/browser/room-presence.js",
      output: { codeSplitting: false, entryFileNames: "fixture.js", assetFileNames: "fixture[extname]" } },
  },
});
process.stdout.write(JSON.stringify(Object.fromEntries(result.output.map(item => [
  "/" + item.fileName, String(item.type === "chunk" ? item.code : item.source),
]))));
"""
COPY = {
    "en-US": dict(populate="Show synthetic data", zoom="Zoom and resize", replace="Replace viewer",
                  revoke="Revoke viewing", leave="Leave room", deny="Deny room access",
                  host="View as host", rejected="Stale or forged membership rejected",
                  region="Room presence", screen="Synthetic room screen", viewer="Viewer",
                  erase="Erase annotation", denied="Room access denied", empty="No participants"),
    "ko-KR": dict(populate="합성 데이터 표시", zoom="확대 및 크기 변경", replace="시청자 교체",
                  revoke="시청 권한 회수", leave="방 나가기", deny="방 접근 차단",
                  host="방장으로 보기", rejected="오래되거나 위조된 등록 거부",
                  region="방 참여 현황", screen="합성 화면", viewer="시청자",
                  erase="주석 지우기", denied="방 접근이 거부됨", empty="참여자 없음"),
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
        raise RuntimeError("Could not bundle the presence fixture")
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
    await page.add_init_script("""
      window.roomPolicyViolations = [];
      addEventListener("securitypolicyviolation", event => roomPolicyViolations.push(event.violatedDirective));
    """)
    await page.goto(ORIGIN + "/")

    def button(label):
        return page.get_by_role("button", name=labels[label], exact=True)

    region = page.get_by_role("region", name=labels["region"], exact=True)
    screen = region.get_by_role("img", name=labels["screen"], exact=True)

    def erase(number):
        return region.get_by_role("button", name=f'{labels["erase"]} {number}', exact=True)

    await expect(region.get_by_text(f'{labels["viewer"]} 1', exact=True)).to_be_visible()
    await expect(region.get_by_text(f'{labels["viewer"]} 2', exact=True)).to_be_visible()
    await button("populate").click()
    await expect(screen.locator("circle")).to_have_count(2)
    await expect(screen.locator("line")).to_have_count(2)
    await expect(screen.locator("circle.viewer-1")).to_have_attribute("cy", "50")
    await expect(erase(1)).to_be_visible()
    await expect(erase(2)).to_have_count(0)
    await erase(1).click()
    await expect(screen.locator("line.viewer-1")).to_have_count(0)
    await button("host").click()
    await erase(2).click()
    await expect(screen.locator("line")).to_have_count(0)
    await button("replace").click()
    await expect(page.get_by_text(labels["rejected"], exact=True)).to_be_visible()
    await expect(screen.locator("circle")).to_have_count(2)
    await expect(screen.locator("line.viewer-1")).to_have_count(1)
    await button("zoom").click()
    await expect(screen).to_have_attribute("viewBox", "0 0 160 80")
    await expect(screen.locator("circle.viewer-1")).to_have_attribute("cy", "40")
    await expect(screen.locator("line.viewer-1")).to_have_attribute("y2", "80")

    assert await region.evaluate("""element => innerWidth === 320 &&
      document.documentElement.scrollWidth <= innerWidth &&
      element.scrollWidth <= element.clientWidth &&
      !!getComputedStyle(element).getPropertyValue("--klic-component-block-color-text").trim()
    """), "Presence fixture overflows or lacks KLIC tokens at 320px"
    await button("revoke").click()
    await expect(region.get_by_role("status")).to_have_text(labels["denied"])
    await expect(screen).to_have_count(0)
    await expect(region.locator("li, button")).to_have_count(0)
    await button("host").click()
    await expect(screen.locator("circle.viewer-2")).to_have_count(1)
    await expect(screen.locator(".viewer-1")).to_have_count(0)
    await expect(region.get_by_text(f'{labels["viewer"]} 1', exact=True)).to_have_count(0)
    await button("leave").click()
    await expect(screen.locator("circle, line")).to_have_count(0)
    await expect(region.get_by_text(labels["empty"], exact=True)).to_be_visible()
    await button("deny").click()
    await expect(region.get_by_role("status")).to_have_text(labels["denied"])
    await expect(screen).to_have_count(0)
    assert await page.evaluate("roomPolicyViolations") == []
    assert not remaining and not violations, (remaining.keys(), violations)


async def run():
    with TemporaryDirectory(prefix="rete-room-presence-") as directory:
        environment = {"HOME": directory, "TMPDIR": directory, "PATH": os.environ.get("PATH", os.defpath)}
        assets = await bundle(directory, environment)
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
    print("PASS: isolated Korean and English room presence at 320px in Chrome")
