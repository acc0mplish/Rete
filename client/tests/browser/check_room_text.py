"""Exercise synthetic multi-tab room text in isolated 320px Chrome."""
import asyncio
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

CLIENT = Path(__file__).resolve().parents[2]
ORIGIN = "https://rete-room-text-fixture.invalid"
CSP = "default-src 'none'; script-src 'self'; style-src 'self'; base-uri 'none'; form-action 'none'"
PAGE = """<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/fixture.css">
<div id="root" class="rete-ms"></div><script type="module" src="/fixture.js"></script>"""
BUNDLE = """
import { build } from "vite";
const result = await build({
  configFile: false, envFile: false, publicDir: false, cacheDir: process.argv[1],
  logLevel: "error", define: { "import.meta.env.VITE_RETE_ROOM_TEXT": '"1"' },
  css: { postcss: { plugins: [] } }, oxc: { jsx: { runtime: "automatic" } },
  build: { write: false, modulePreload: false, cssCodeSplit: false,
    rolldownOptions: { input: "tests/browser/room-text.js",
      output: { codeSplitting: false, entryFileNames: "fixture.js", assetFileNames: "fixture[extname]" } },
  },
});
process.stdout.write(JSON.stringify(Object.fromEntries(result.output.map(item => [
  "/" + item.fileName, String(item.type === "chunk" ? item.code : item.source),
]))));
"""
COPY = {
    "en-US": dict(title="Room conversation", unavailable="Room conversation unavailable",
                  memo="Shared memo", chat_input="Chat message", memo_input="Memo text",
                  send="Send message", save="Save memo", first="Viewer 1, registration 1"),
    "ko-KR": dict(title="방 대화", unavailable="방 대화를 사용할 수 없음",
                  memo="공유 메모", chat_input="채팅 내용", memo_input="메모 내용",
                  send="메시지 보내기", save="메모 저장", first="시청자 1, 등록 세대 1"),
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
        raise RuntimeError("Could not bundle the room text fixture")
    files = json.loads(output)
    assert set(files) == {"/fixture.css", "/fixture.js"}
    return {
        ORIGIN + "/": ("text/html", PAGE),
        ORIGIN + "/fixture.css": ("text/css", files["/fixture.css"]),
        ORIGIN + "/fixture.js": ("text/javascript", files["/fixture.js"]),
    }

async def exercise(context, assets, labels):
    violations = []
    async def fulfill(route):
        asset = assets.get(route.request.url) if route.request.method == "GET" else None
        if asset is None:
            violations.append("request")
            await route.abort()
            return
        mime, body = asset
        await route.fulfill(body=body, headers={
            "Content-Type": mime + "; charset=utf-8", "Content-Security-Policy": CSP,
            "Cache-Control": "no-store",
        })
    async def reject_socket(socket):
        violations.append("socket")
        await socket.close()

    await context.route("**/*", fulfill)
    await context.route_web_socket("**/*", reject_socket)
    context.on("page", lambda page: page.on("pageerror", lambda error: violations.append(str(error))))
    await context.add_init_script("""
      window.policyViolations = [];
      addEventListener("securitypolicyviolation", event => policyViolations.push(event.violatedDirective));
    """)
    host = await context.new_page()
    await host.goto(ORIGIN + "/")
    await host.wait_for_function("!!window.roomText")
    async def invite(viewer):
        async with host.expect_popup() as popup:
            await host.evaluate("viewer => roomText.invite(viewer)", viewer)
        page = await popup.value
        await expect(page.get_by_role("region", name=labels["title"], exact=True)).to_be_visible()
        return page
    async def submit(page, name, action, value):
        await page.get_by_role("textbox", name=labels[name], exact=True).fill(value)
        await page.get_by_role("button", name=labels[action], exact=True).click()
    async def cleared(page):
        await expect(page.get_by_role("status")).to_have_text(labels["unavailable"])
        await expect(page.locator("form, textarea, [role=log], [role=region]")).to_have_count(0)

    first, second, third = [await invite(viewer) for viewer in (1, 2, 3)]
    message = "<b>synthetic</b>" + "sample" * 60
    await first.evaluate("roomText.send({type:'write',kind:'chat',text:'forged',viewer:3,sequence:99})")
    await submit(first, "chat_input", "send", message)
    await expect(second.get_by_role("log").locator("p")).to_have_text(message)
    await expect(first.get_by_role("textbox", name=labels["chat_input"])).to_have_value("")
    await submit(second, "memo_input", "save", "synthetic memo")
    await expect(third.get_by_role("region", name=labels["memo"]).locator("p")).to_have_text("synthetic memo")
    await submit(third, "chat_input", "send", "third synthetic message")
    for page in (first, second, third):
        log = page.get_by_role("log")
        await expect(log.locator("p")).to_have_text([message, "third synthetic message"])
        await expect(log.locator("b")).to_have_count(0)
        await expect(log.get_by_text(labels["first"], exact=True)).to_be_visible()
        await expect(page.get_by_role("region", name=labels["memo"]).locator("p")).to_have_text("synthetic memo")
        assert await page.evaluate("roomText.fits()")

    await first.get_by_role("textbox", name=labels["memo_input"]).fill("old draft")
    replacement = await invite(1)
    await cleared(first)
    await expect(replacement.get_by_role("textbox", name=labels["memo_input"])).to_have_value("")
    await second.get_by_role("textbox", name=labels["chat_input"]).fill("old owner")
    assert await second.evaluate("roomText.revokeAndSubmit(2)") == "old owner"
    await cleared(second)
    for stale in (first, second):
        await stale.evaluate("roomText.send({type:'write',kind:'memo',text:'late'})")
    await submit(replacement, "memo_input", "save", "replacement synthetic memo")
    await expect(third.get_by_role("region", name=labels["memo"]).locator("p")).to_have_text("replacement synthetic memo")
    audit = await host.evaluate("roomText.audit()")
    assert [(row["sequence"], row["viewer"], row["generation"]) for row in audit] == [
        (1, 1, 1), (2, 2, 2), (3, 3, 3), (4, 1, 4),
    ]

    for cancel in (True, False):
        assert await host.evaluate("cancel => roomText.checkLateInvitation(cancel)", cancel)
    await host.evaluate("roomText.close()")
    for page in (replacement, third):
        await cleared(page)
    await third.evaluate("roomText.send({type:'write',kind:'chat',text:'after close'})")
    assert await host.evaluate("roomText.audit().length") == 4
    assert await host.evaluate("roomText.retained()") is None
    for page in (first, second, third, replacement):
        assert await page.evaluate("policyViolations") == []
        await page.close()
    await host.evaluate("roomText.start(true)")
    retained = await invite(1)
    await expect(retained.locator("[role=log] p, [role=region] p")).to_have_count(0)
    await retained.get_by_role("textbox", name=labels["chat_input"]).fill("approved synthetic chat")
    await retained.evaluate("roomText.submitTwiceAndEdit()")
    await expect(retained.get_by_role("log").locator("p")).to_have_text(["approved synthetic chat", "next message"])
    await submit(retained, "memo_input", "save", "approved synthetic memo")
    await expect(retained.get_by_role("region", name=labels["memo"]).locator("p")).to_have_text("approved synthetic memo")
    await expect(retained.get_by_role("textbox", name=labels["memo_input"])).to_have_value("")
    await expect(retained.get_by_role("textbox", name=labels["chat_input"])).to_have_value("newer draft")
    await host.evaluate("roomText.close()")
    await cleared(retained)
    archive = await host.evaluate("roomText.retained()")
    assert [item["text"] for item in archive["value"]["chat"]] == ["approved synthetic chat", "next message"]
    assert archive["value"]["memo"]["text"] == "approved synthetic memo"
    assert archive["expiresAt"] == 25
    await host.evaluate("roomText.advance(25)")
    assert await host.evaluate("roomText.retained()") is None
    await host.evaluate("roomText.start(true)")
    denied = await invite(1)
    await submit(denied, "memo_input", "save", "discard on denial")
    await expect(denied.get_by_role("region", name=labels["memo"]).locator("p")).to_have_text("discard on denial")
    await host.evaluate("roomText.deny('organizationAllows')")
    await cleared(denied)
    assert await host.evaluate("roomText.retained()") is None
    assert not violations, violations

async def run():
    with TemporaryDirectory(prefix="rete-room-text-") as directory:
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
                        await asyncio.wait_for(exercise(context, assets, labels), 45)
                    finally:
                        await context.close()
            finally:
                await browser.close()

if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: offline Korean and English multi-tab room text at 320px in Chrome")
