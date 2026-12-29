"""Exercise the isolated web guest room in 320px Chrome."""
import asyncio
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

CLIENT = Path(__file__).resolve().parents[2]
ORIGIN = "https://rete-room-guest-fixture.invalid"
CSP = "default-src 'none'; script-src 'self'; style-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"
PAGE = """<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/fixture.css">
<div id="root" class="rete-ms"></div><script type="module" src="/fixture.js"></script>"""
BUNDLE = """
import { build } from "vite";
const result = await build({
  configFile: false, envFile: false, publicDir: false, cacheDir: process.argv[1],
  logLevel: "error", css: { postcss: { plugins: [] } }, oxc: { jsx: { runtime: "automatic" } },
  build: { write: false, modulePreload: false, cssCodeSplit: false,
    rolldownOptions: { input: "tests/browser/room-guest.js",
      output: { codeSplitting: false, entryFileNames: "fixture.js", assetFileNames: "fixture[extname]" } },
  },
});
process.stdout.write(JSON.stringify(Object.fromEntries(result.output.map(item => [
  "/" + item.fileName, String(item.type === "chunk" ? item.code : item.source),
]))));
"""
COPY = {
    "en-US": dict(
        title="Web guest", open="Opt in to the fixture room", issue="Issue one-time invitation",
        join="Join as web guest", publish="Generate frame", frame="Generated frame",
        leave="Leave room", revoke="Revoke invitation or access", close="Close room",
        joined="Viewing only", left="Guest left", revoked="Access revoked", closed="Room closed",
        limits="Web viewing only. Input, terminal participation and device access unavailable.",
    ),
    "ko-KR": dict(
        title="웹 게스트", open="합성 룸 열기에 동의", issue="일회용 초대 발급",
        join="웹 게스트로 참여", publish="프레임 생성", frame="합성 프레임",
        leave="룸 나가기", revoke="초대 또는 접근 회수", close="룸 닫기",
        joined="보기 전용", left="게스트 나감", revoked="접근 회수됨", closed="룸 닫힘",
        limits="웹에서 보기만 가능. 입력, 터미널 참여, 장치 접근 불가.",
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
        raise RuntimeError("Could not bundle the room fixture")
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
    await page.add_init_script("""
      window.roomPolicyViolations = [];
      addEventListener("securitypolicyviolation", event => roomPolicyViolations.push(event.violatedDirective));
    """)
    await page.goto(ORIGIN + "/")
    region = page.get_by_role("region", name=labels["title"], exact=True)
    status = region.get_by_role("status")



    def button(label):
        return region.get_by_role("button", name=labels[label], exact=True)

    await expect(region.get_by_text(labels["limits"], exact=True)).to_be_visible()
    await expect(button("join")).to_have_count(0)
    await button("open").click()
    await button("issue").click()
    await button("revoke").click()
    await expect(status).to_have_text(labels["revoked"])
    await expect(button("join")).to_have_count(0)
    await button("issue").click()
    await button("join").click()
    await expect(status).to_have_text(labels["joined"])
    await expect(button("join")).to_have_count(0)
    await expect(region.get_by_role("textbox")).to_have_count(0)
    await button("publish").click()
    frame = region.get_by_role("img", name=labels["frame"] + " 1", exact=True)
    await expect(frame.locator("rect")).to_have_attribute("x", "0")
    await button("leave").click()
    await expect(status).to_have_text(labels["left"])
    await expect(region.get_by_role("img")).to_have_count(0)
    await expect(button("join")).to_have_count(0)
    await button("issue").click()
    await button("join").click()
    await button("publish").click()
    await expect(region.get_by_role("img", name=labels["frame"] + " 2", exact=True)).to_be_visible()
    await button("close").click()
    await expect(status).to_have_text(labels["closed"])
    await expect(region.get_by_role("img")).to_have_count(0)
    await expect(region.get_by_role("button")).to_have_count(0)
    assert page.url == ORIGIN + "/"
    assert await page.evaluate("""() => innerWidth === 320 &&
      document.documentElement.scrollWidth <= innerWidth &&
      document.querySelector(".room-guest").scrollWidth <= document.querySelector(".room-guest").clientWidth &&
      getComputedStyle(document.querySelector(".room-guest")).getPropertyValue(
        "--klic-component-block-color-text").trim() !== "" &&
      localStorage.length === 0 && sessionStorage.length === 0 && document.cookie === ""
    """)
    assert await page.evaluate("roomPolicyViolations") == []
    assert not remaining and not violations, (remaining.keys(), len(violations))


async def run():
    with TemporaryDirectory(prefix="rete-room-guest-") as directory:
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
    print("PASS: isolated Korean and English web guest fixture at 320px in Chrome")
