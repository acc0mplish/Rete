"""Exercise the synthetic room conversation in isolated 320px Chrome."""
import asyncio
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

CLIENT = Path(__file__).resolve().parents[2]
ORIGIN = "https://rete-conversation-fixture.invalid"
CSP = "default-src 'none'; script-src 'self'; style-src 'self'; base-uri 'none'; form-action 'none'"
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
    rolldownOptions: { input: "tests/browser/room-conversation.js",
      output: { codeSplitting: false, entryFileNames: "fixture.js", assetFileNames: "fixture[extname]" } },
  },
});
process.stdout.write(JSON.stringify(Object.fromEntries(result.output.map(item => [
  "/" + item.fileName, String(item.type === "chunk" ? item.code : item.source),
]))));
"""
COPY = {
    "en-US": dict(title="Room conversation", unavailable="Room conversation unavailable",
                  chat="Chat", memo="Shared memo", chat_input="Chat message", memo_input="Memo text",
                  send="Send message", save="Save memo", first="Viewer 1, registration 1",
                  remove="Remove peer", second="Viewer 1, registration 3", replace="Replace participant",
                  close="Close room", deny="Deny organization gate", start="Open new room"),
    "ko-KR": dict(title="방 대화", unavailable="방 대화를 사용할 수 없음",
                  chat="채팅", memo="공유 메모", chat_input="채팅 내용", memo_input="메모 내용",
                  send="메시지 보내기", save="메모 저장", first="시청자 1, 등록 세대 1",
                  remove="동료 내보내기", second="시청자 1, 등록 세대 3", replace="참여자 교체",
                  close="방 닫기", deny="조직 허용 취소", start="새 방 열기"),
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
        raise RuntimeError("Could not bundle the conversation fixture")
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
        request = route.request
        asset = remaining.pop(request.url, None) if request.method == "GET" else None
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
    page = await context.new_page()
    page.on("pageerror", lambda error: violations.append("pageerror"))
    await page.add_init_script("""
      window.policyViolations = [];
      addEventListener("securitypolicyviolation", event => policyViolations.push(event.violatedDirective));
    """)
    await page.goto(ORIGIN + "/")

    def button(label):
        scope = panel if label in ("send", "save") else page
        return scope.get_by_role("button", name=labels[label], exact=True)

    panels = page.get_by_role("region", name=labels["title"], exact=True)
    await expect(panels).to_have_count(2)
    panel, peer = panels.nth(0), panels.nth(1)

    async def cleared(view):
        await expect(view.get_by_role("status")).to_have_text(labels["unavailable"])
        await expect(view.locator("form, button, textarea, [role=log], [role=region]")).to_have_count(0)

    chat = panel.get_by_role("log", name=labels["chat"], exact=True)
    memo = panel.get_by_role("region", name=labels["memo"], exact=True)
    chat_input = panel.get_by_role("textbox", name=labels["chat_input"], exact=True)
    memo_input = panel.get_by_role("textbox", name=labels["memo_input"], exact=True)

    long_text = "<b>합성</b>" + ("sample" * 60)
    await chat_input.focus()
    await expect(chat_input).to_be_focused()
    await chat_input.fill(long_text)
    await button("send").click()
    for view in (panel, peer):
        assert await view.get_by_role("log").locator("p").evaluate("(p, value) => p.textContent === value", long_text)
    await expect(chat.locator("b")).to_have_count(0)
    await expect(chat.get_by_text(labels["first"], exact=True)).to_be_visible()
    await peer.get_by_role("textbox", name=labels["memo_input"], exact=True).fill("synthetic memo")
    await peer.get_by_role("button", name=labels["save"], exact=True).click()
    assert await memo.locator("p").evaluate("p => p.textContent === 'synthetic memo'")

    await memo_input.fill("old draft")
    await button("replace").click()
    await expect(memo_input).to_have_value("")
    await memo_input.fill("replacement memo")
    await button("save").click()
    await expect(memo.get_by_text(labels["second"], exact=True)).to_be_visible()
    for view in (panel, peer):
        assert await view.get_by_role("region", name=labels["memo"], exact=True).locator("p").evaluate("p => p.textContent === 'replacement memo'")
    assert await page.evaluate("""() => {
      const panel = document.querySelector(".room-conversation");
      return innerWidth === 320 && document.documentElement.scrollWidth <= innerWidth &&
        panel.scrollWidth <= panel.clientWidth &&
        getComputedStyle(panel).getPropertyValue("--klic-component-block-color-text").trim() !== "" &&
        !document.querySelector('link[rel~="icon"], [src^="data:"], [href^="data:"]');
    }"""), "Conversation overflows or violates fixture styling or asset rules"

    await button("remove").click()
    await cleared(peer)
    await expect(panel.get_by_role("button")).to_have_count(2)
    await expect(chat.get_by_role("listitem")).to_have_count(1)
    await button("close").click()
    await cleared(panel)
    await button("start").click()
    await expect(chat.get_by_role("listitem")).to_have_count(0)
    await expect(memo).to_be_empty()
    await chat_input.fill("gate denial sample")
    await button("send").click()
    await expect(peer.get_by_role("listitem")).to_have_count(1)
    await button("deny").click()
    await cleared(panel)
    await cleared(peer)
    await button("start").click()
    await memo_input.fill("close sample")
    await button("save").click()
    await expect(peer.get_by_role("region", name=labels["memo"], exact=True).locator("p")).to_have_count(1)
    await button("close").click()
    await cleared(panel)
    await cleared(peer)
    assert await page.evaluate("policyViolations") == []
    assert not remaining and not violations, (list(remaining), violations)


async def run():
    with TemporaryDirectory(prefix="rete-room-conversation-") as directory:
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
                    except Exception:
                        raise AssertionError(f"Conversation check failed for {locale}") from None
                    finally:
                        await context.close()
            finally:
                await browser.close()


if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: offline Korean and English room conversation at 320px in Chrome")
