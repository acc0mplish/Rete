"""Strict offline Vite fixture for synthetic room consent in 320px Chrome."""
import asyncio
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

CLIENT = Path(__file__).resolve().parents[2]
ORIGIN = "https://rete-room-consent.invalid"
CSP = (
    "default-src 'none'; script-src 'self'; style-src 'self'; "
    "base-uri 'none'; frame-ancestors 'none'; form-action 'none'"
)
PAGE = """<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/fixture.css">
<div id="root" class="rete-ms"></div><script type="module" src="/fixture.js"></script>"""
BUNDLE = """
import { build } from "vite";
const result = await build({
  configFile: false, envFile: false, publicDir: false, cacheDir: process.argv[1],
  logLevel: "error", css: { postcss: { plugins: [] } }, oxc: { jsx: { runtime: "automatic" } },
  build: { write: false, assetsInlineLimit: 0, modulePreload: false, cssCodeSplit: false,
    rolldownOptions: { input: "tests/browser/room-consent.js",
      output: { codeSplitting: false, entryFileNames: "fixture.js", assetFileNames: "fixture[extname]" } },
  },
});
process.stdout.write(JSON.stringify(Object.fromEntries(result.output.map(item => [
  "/" + item.fileName, String(item.type === "chunk" ? item.code : item.source),
]))));
"""
COPY = {
    "en-US": dict(room="Room recording consent", history="Simulated control history",
                  ready="Recording eligible", waiting="Recording ineligible", closed="Room closed",
                  denied="Room gate denied", host="Host", viewer="Viewer 1", grant="Give consent",
                  revoke="Withdraw consent", join="Register viewer", leave="Remove viewer",
                  replace="Register viewer again", suspend="Suspend viewer eligibility",
                  restore="Restore viewer eligibility", control_host="Simulate host control",
                  control_viewer="Simulate viewer control", deny="Deny room gate", close="Close room",
                  transition="Host → Viewer 1 (Registration 1)"),
    "ko-KR": dict(room="방 녹화 동의", history="모의 제어 이력", ready="녹화 가능 조건 충족",
                  waiting="녹화 가능 조건 미충족", closed="방이 닫힘", denied="방 허용 조건 미충족",
                  host="호스트", viewer="시청자 1", grant="동의하기", revoke="동의 철회",
                  join="시청자 등록", leave="시청자 퇴장", replace="시청자 다시 등록",
                  suspend="시청 자격 중지", restore="시청 자격 복원", control_host="호스트 모의 제어",
                  control_viewer="시청자 모의 제어", deny="방 허용 차단", close="방 닫기",
                  transition="호스트 → 시청자 1 (등록 1)"),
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
        raise RuntimeError("Could not bundle the consent fixture")
    files = json.loads(output)
    assert set(files) == {"/fixture.css", "/fixture.js"}
    return {
        ORIGIN + "/": ("text/html", PAGE),
        ORIGIN + "/fixture.css": ("text/css", files["/fixture.css"]),
        ORIGIN + "/fixture.js": ("text/javascript", files["/fixture.js"]),
    }


async def exercise(context, assets, labels, terminal):
    remaining = dict(assets)
    violations = []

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
      window.roomPolicyViolations = [];
      addEventListener("securitypolicyviolation", event => roomPolicyViolations.push(event.violatedDirective));
    """)
    await page.goto(ORIGIN + "/")
    room = page.get_by_role("region", name=labels["room"], exact=True)
    status = room.get_by_role("status")
    history = room.get_by_role("region", name=labels["history"], exact=True)

    def button(label):
        return page.get_by_role("button", name=labels[label], exact=True)

    def consent(actor, action="grant"):
        return room.get_by_role("button", name=f'{labels[actor]} · {labels[action]}', exact=True)

    await expect(status).to_have_text(labels["waiting"])
    await consent("host").click()
    await expect(status).to_have_text(labels["ready"])
    await button("join").click()
    await expect(status).to_have_text(labels["waiting"])
    await consent("viewer").click()
    await expect(status).to_have_text(labels["ready"])
    await button("control_host").click()
    await button("control_viewer").click()
    await expect(history.get_by_text(labels["transition"], exact=True)).to_be_visible()
    await expect(history.locator("time[datetime]")).to_have_count(2)
    await consent("viewer", "revoke").click()
    await expect(status).to_have_text(labels["waiting"])
    await consent("viewer").click()
    await button("replace").click()
    await expect(history.locator("time[datetime]")).to_have_count(3)
    await expect(status).to_have_text(labels["waiting"])
    await consent("viewer").click()
    await button("suspend").click()
    await expect(consent("viewer")).to_be_disabled()
    await expect(status).to_have_text(labels["waiting"])
    await button("restore").click()
    await expect(status).to_have_text(labels["waiting"])
    await consent("viewer").click()
    await expect(status).to_have_text(labels["ready"])
    await consent("viewer", "revoke").click()
    await expect(status).to_have_text(labels["waiting"])
    await button("leave").click()
    await expect(status).to_have_text(labels["ready"])
    await button("control_host").click()
    assert await page.evaluate("""() => innerWidth === 320 &&
      document.documentElement.scrollWidth <= innerWidth &&
      [...document.querySelectorAll(".room-consent, .room-consent li")].every(
        element => element.scrollWidth <= element.clientWidth) &&
      getComputedStyle(document.querySelector(".room-consent")).getPropertyValue(
        "--klic-component-block-color-text").trim() !== ""
    """), "Consent fixture overflows or lacks KLIC tokens at 320px"
    await button(terminal).click()
    await expect(status).to_have_text(labels["denied" if terminal == "deny" else "closed"])
    await expect(room.get_by_role("button")).to_have_count(0)
    await expect(history.locator("time[datetime]")).to_have_count(5)
    assert await page.evaluate("roomPolicyViolations") == []
    assert not remaining and not violations, (remaining.keys(), violations)


async def run():
    with TemporaryDirectory(prefix="rete-room-consent-") as directory:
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
                    for terminal in ("deny", "close"):
                        context = await browser.new_context(
                            locale=locale, offline=True, service_workers="block",
                            reduced_motion="reduce", viewport={"width": 320, "height": 800},
                        )
                        context.set_default_timeout(5_000)
                        try:
                            await asyncio.wait_for(exercise(context, assets, labels, terminal), 30)
                        finally:
                            await context.close()
            finally:
                await browser.close()


if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: isolated Korean and English room consent at 320px in Chrome")
