"""Exercise the isolated generated-frame room in 320px Chrome."""
import asyncio
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

CLIENT = Path(__file__).resolve().parents[2]
ORIGIN = "https://rete-room-fixture.invalid"
CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src data:"
PAGE = """<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="icon" href="data:,"><link rel="stylesheet" href="/fixture.css">
<div id="root" class="rete-ms"></div><script type="module" src="/fixture.js"></script>"""
BUNDLE = """
import { build } from "vite";
const result = await build({
  configFile: false, envFile: false, publicDir: false, cacheDir: process.argv[1],
  logLevel: "error", css: { postcss: { plugins: [] } }, oxc: { jsx: { runtime: "automatic" } },
  build: { write: false, modulePreload: false, cssCodeSplit: false,
    rolldownOptions: { input: "tests/browser/room-fanout.js",
      output: { codeSplitting: false, entryFileNames: "fixture.js", assetFileNames: "fixture[extname]" } },
  },
});
process.stdout.write(JSON.stringify(Object.fromEntries(result.output.map(item => [
  "/" + item.fileName, String(item.type === "chunk" ? item.code : item.source),
]))));
"""
COPY = {
    "en-US": dict(opt="Opt in and invite three viewers", viewer="Viewer", frame="Generated frame",
                  send="Generate frame", pause="Pause reading", queued="Queued 2 · Dropped 4",
                  cleared="Queued 0 · Dropped 4",
                  revoke="Revoke viewing", revoked="Viewing revoked", replace="Invite replacement",
                  replaced="Viewer replaced", stale="Stale frame ignored", empty="No frame",
                  disconnect="Disconnect", disconnected="Viewer disconnected",
                  close="Close room", closed="Host closed the room"),
    "ko-KR": dict(opt="동의하고 시청자 세 명 초대", viewer="시청자", frame="생성 프레임",
                  send="프레임 생성", pause="읽기 일시 정지", queued="대기 2 · 폐기 4",
                  cleared="대기 0 · 폐기 4",
                  revoke="시청 권한 회수", revoked="시청 권한이 회수됨", replace="교체 시청자 초대",
                  replaced="시청자가 교체됨", stale="오래된 프레임 무시", empty="프레임 없음",
                  disconnect="연결 해제", disconnected="시청자 연결이 해제됨",
                  close="방 닫기", closed="호스트가 방을 닫음"),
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

    def button(label, root=page):
        return root.get_by_role("button", name=labels[label], exact=True)

    def viewer(number):
        return page.get_by_role("region", name=f'{labels["viewer"]} {number}', exact=True)

    await expect(viewer(1)).to_have_count(0)
    await expect(button("send")).to_have_count(0)
    await button("opt").click()
    slow, fast, other = (viewer(number) for number in (1, 2, 3))
    for invited in (slow, fast, other):
        await expect(invited.get_by_text(labels["empty"], exact=True)).to_be_visible()
    await button("pause", slow).click()
    for sequence in range(1, 7):
        await button("send").click()
        for active in (fast, other):
            frame = active.get_by_role("img", name=f'{labels["frame"]} {sequence}', exact=True)
            await expect(frame).to_have_attribute("viewBox", "0 0 6 4")
            await expect(frame.locator("rect")).to_have_attribute("x", str(sequence - 1))
    await expect(slow.get_by_text(labels["queued"], exact=True)).to_be_visible()
    await expect(slow.get_by_role("img")).to_have_count(0)
    await button("revoke", slow).click()
    await expect(slow.get_by_role("status")).to_have_text(labels["revoked"])
    await expect(slow.get_by_text(labels["cleared"], exact=True)).to_be_visible()
    await button("replace", fast).click()
    await expect(fast.get_by_text(labels["replaced"], exact=True)).to_be_visible()
    await expect(fast.get_by_text(labels["stale"], exact=True)).to_be_visible()
    await expect(fast.get_by_role("img")).to_have_count(0)
    await expect(fast.get_by_text(labels["empty"], exact=True)).to_be_visible()
    await button("pause", other).click()
    await button("send").click()
    await expect(fast.get_by_role("img")).to_have_attribute("aria-label", labels["frame"] + " 7")
    await button("disconnect", other).click()
    await expect(other.get_by_role("status")).to_have_text(labels["disconnected"])
    await expect(other.get_by_role("img")).to_have_count(0)
    await button("pause", fast).click()
    await button("send").click()

    assert await page.evaluate("""() => innerWidth === 320 &&
      document.documentElement.scrollWidth <= innerWidth &&
      [...document.querySelectorAll(".room-view, .room-view__viewer")].every(
        element => element.scrollWidth <= element.clientWidth) &&
      getComputedStyle(document.querySelector(".room-view")).getPropertyValue(
        "--klic-component-block-color-text").trim() !== ""
    """), "Room fixture overflows or lacks KLIC tokens at 320px"
    await button("close").click()
    await expect(page.get_by_text(labels["closed"], exact=True)).to_be_visible()
    await expect(page.get_by_role("img")).to_have_count(0)
    await expect(page.get_by_role("button")).to_have_count(0)
    assert await page.evaluate("roomPolicyViolations") == []
    assert not remaining and not violations, (remaining.keys(), violations)


async def run():
    with TemporaryDirectory(prefix="rete-room-fanout-") as directory:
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
                        locale=locale, service_workers="block", reduced_motion="reduce",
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
    print("PASS: isolated Korean and English room fixture at 320px in Chrome")
