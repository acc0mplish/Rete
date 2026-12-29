"""Check single-window selection, stop reasons, audit summary, and 320px KO/EN layouts offline."""
import asyncio, json, os
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import urlparse
from playwright.async_api import async_playwright, expect
CLIENT = Path(__file__).resolve().parents[2]
TIMEOUT_MS = 5_000
ORIGIN = "https://window-share.invalid"
CSP = ("default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
       "img-src data:; font-src data:; connect-src 'self'; form-action 'none'")
FIT = """() => innerWidth === 320 &&
  document.documentElement.scrollWidth <= innerWidth &&
  document.getElementById("root").scrollWidth <= document.getElementById("root").clientWidth"""
SAFE = """() => window.fetchCalls === 0 && window.screenReads === 0 &&
  window.fullscreenRequests === 0 && document.fullscreenElement === null"""
INIT = """window.policyViolations = []; window.screenReads = 0; window.fetchCalls = 0; window.fullscreenRequests = 0;
const realFetch = window.fetch.bind(window);
window.fetch = (...args) => { window.fetchCalls++; return realFetch(...args); };
const media = navigator.mediaDevices; const read = media?.getDisplayMedia?.bind(media);
if (media) media.getDisplayMedia = (...args) => { window.screenReads++; return read ? read(...args) : Promise.reject(new Error("synthetic")); };
const request = Element.prototype.requestFullscreen;
if (request) Element.prototype.requestFullscreen = function (...args) { window.fullscreenRequests++; return request.apply(this, args); };
addEventListener("securitypolicyviolation", (event) => window.policyViolations.push(event.violatedDirective));"""
VITE_BUNDLE = r"""
import { build } from "vite";
const result = await build({
  configFile: false, envFile: false, publicDir: false, cacheDir: process.argv[1], logLevel: "error",
  css: { postcss: { plugins: [] } }, oxc: { jsx: { runtime: "automatic" } },
  build: { write: false, modulePreload: false, cssCodeSplit: false, assetsInlineLimit: () => true,
    rolldownOptions: { input: "tests/browser/window-share.js", output: { codeSplitting: false,
      entryFileNames: "fixture.js", assetFileNames: "fixture[extname]" } } },
});
const files = new Map(result.output.map((item) => ["/" + item.fileName, item.type === "chunk" ? item.code : item.source]));
if (files.size !== 2 || !files.get("/fixture.js") || !files.get("/fixture.css")) throw new Error("Unexpected window share fixture bundle");
files.set("/", '<!doctype html><html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
  '<link rel="icon" href="data:,"><link rel="stylesheet" href="/fixture.css">' +
  '<div id="root" class="rete-ms" style="overflow: auto"></div><script type="module" src="/fixture.js"></script>');
const types = { "/": "text/html", "/fixture.js": "text/javascript", "/fixture.css": "text/css" };
process.stdout.write(JSON.stringify(Object.fromEntries([...files].map(([path, body]) =>
  [path, {"body": String(body), "content_type": types[path]}]))));
"""
MESSAGES = {
    "en-US": {
        "start": "Start sharing", "sharing": "Sharing the selected window in window view.",
        "queue": "Queued input: {0}; queued frames: {1}.", "discard": "Discarded input: {0}; discarded frames: {1}.",
        "audit": "Audit summary", "full": "Full screen was not enabled automatically",
        "unsupported": "not supported on this operating system",
        "reasons": {"replaced": "window changed or was replaced", "locked": "window locked",
                    "closed": "shared window closed", "revoked": "permission was revoked"},
        "audit_reasons": {"replaced": "Window replaced", "locked": "Window locked",
                          "closed": "Window closed", "revoked": "Permission revoked"},
    },
    "ko-KR": {
        "start": "공유 시작", "sharing": "선택한 창을 창 보기로 공유하는 중입니다.",
        "queue": "대기 입력 {0}개, 대기 프레임 {1}개.", "discard": "폐기한 입력: {0}개, 폐기한 프레임: {1}개.",
        "audit": "감사 요약", "full": "전체 화면으로 자동 전환하지 않습니다",
        "unsupported": "지원하지 않습니다",
        "reasons": {"replaced": "창이 바뀌거나 교체되어", "locked": "창이 잠겨",
                    "closed": "공유하던 창이 닫혀", "revoked": "화면 기록 권한이 철회되어"},
        "audit_reasons": {"replaced": "창 교체", "locked": "창 잠금",
                          "closed": "창 닫힘", "revoked": "권한 철회"},
    },
}
async def exercise(context, assets, locale, messages, failures):
    headers = {"Content-Security-Policy": CSP, "Cache-Control": "no-store"}
    async def restrict(route):
        request = route.request
        path = urlparse(request.url).path
        if request.method == "GET" and request.url.startswith(ORIGIN) and path in assets:
            asset = assets[path]
            await route.fulfill(status=200, body=asset["body"], headers={
                **headers, "Content-Type": asset["content_type"] + "; charset=utf-8"})
        else:
            failures.append("Unexpected HTTP request: " + request.url)
            await route.abort()
    async def reject_socket(socket):
        failures.append("Unexpected WebSocket")
        await socket.close()
    await context.route("**/*", restrict)
    await context.route_web_socket("**/*", reject_socket)
    context.set_default_timeout(TIMEOUT_MS)
    page = await context.new_page()
    page.on("pageerror", lambda error: failures.append(str(error)))
    await page.add_init_script(INIT)
    hangul = lambda text: any("\uac00" <= char <= "\ud7a3" for char in text)
    async def check_layout():
        assert await page.evaluate(FIT), f"{locale}: 320px overflow"
        assert await page.evaluate(SAFE), f"{locale}: unexpected screen access or fullscreen"
        assert await page.evaluate("window.policyViolations") == []
    reasons = {}
    async def stop_reason(button, key, inputs, frames):
        for testid, count in (("window-share-input", inputs), ("window-share-frame", frames)):
            for _ in range(count): await page.get_by_test_id(testid).click()
        await expect(page.get_by_test_id("window-share-queue")).to_have_text(
            messages["queue"].format(inputs, frames))
        await page.get_by_test_id(button).click()
        alert = page.get_by_test_id("window-share-reselect")
        await expect(alert).to_contain_text(messages["reasons"][key])
        reasons[key] = await alert.inner_text()
        assert hangul(reasons[key]) == (locale == "ko-KR"), reasons[key]
        audit = page.get_by_test_id("window-share-audit")
        await expect(audit).to_contain_text(messages["audit"])
        await expect(audit).to_contain_text(messages["audit_reasons"][key])
        await expect(page.get_by_test_id("window-share-discarded")).to_have_text(
            messages["discard"].format(inputs, frames))
        await expect(audit).to_contain_text(messages["full"])
        audit_text = await audit.inner_text()
        for secret in ("Quarterly plan", "com.example", "win-101", "win-202", "input-1", "frame-1"):
            assert secret not in audit_text, (locale, key, secret, audit_text)
        assert hangul(audit_text) == (locale == "ko-KR"), audit_text
        await expect(page.get_by_test_id("window-share-start")).to_be_disabled()
        await check_layout()
    await page.goto(ORIGIN + "/")
    review = page.get_by_test_id("window-share-review")
    await expect(review).to_be_visible()
    await expect(review.get_by_text("Quarterly plan", exact=True)).to_have_count(4)
    start = page.get_by_test_id("window-share-start")
    await expect(start).to_have_text(messages["start"])
    await expect(start).to_be_disabled()
    await check_layout()
    await page.get_by_test_id("window-share-option-0").check()
    await expect(start).to_be_enabled()
    await start.click()
    await expect(page.get_by_test_id("window-share-status")).to_have_text(messages["sharing"])
    await stop_reason("window-share-refresh", "replaced", 1, 2)
    assert await page.get_by_test_id("window-share-option-2").count() == 0
    await page.get_by_test_id("window-share-option-0").check()
    await expect(page.get_by_test_id("window-share-reselect")).to_have_count(0)
    await expect(start).to_be_enabled()
    await start.click()
    for button, key, inputs, frames in [
        ("window-share-lock", "locked", 0, 1),
        ("window-share-close", "closed", 2, 0),
        ("window-share-revoke", "revoked", 1, 1),
    ]:
        await stop_reason(button, key, inputs, frames)
        if key == "revoked":
            await expect(page.get_by_test_id("window-share-option-0")).to_be_disabled()
            await page.get_by_test_id("window-share-restore").click()
            await expect(start).to_be_disabled()
        await page.get_by_test_id("window-share-option-0").check()
        await expect(page.get_by_test_id("window-share-reselect")).to_have_count(0)
        await expect(start).to_be_enabled()
        await start.click()
    assert len(reasons) == 4 and len(set(reasons.values())) == 4

    await page.evaluate("window.checkRerenders()")
    await page.goto(ORIGIN + "/?platform=macos")
    unsupported = page.get_by_test_id("window-share-unsupported")
    await expect(unsupported).to_be_visible()
    await expect(unsupported).to_contain_text(messages["unsupported"])
    text = await unsupported.inner_text()
    assert hangul(text) == (locale == "ko-KR"), text
    for index in range(4):
        await expect(page.get_by_test_id(f"window-share-option-{index}")).to_be_disabled()
    for testid in ("window-share-start", "window-share-refresh"):
        await expect(page.get_by_test_id(testid)).to_be_disabled()
    await expect(page.get_by_test_id("window-share-start")).to_have_text(messages["start"])
    assert await page.get_by_test_id("window-share-reselect").count() == 0
    assert await page.get_by_test_id("window-share-audit").count() == 0
    await check_layout()
    await page.close()

async def run():
    with TemporaryDirectory(prefix="rete-window-share-") as directory:
        environment = {name: directory for name in ("HOME", "USERPROFILE", "TMPDIR")}
        environment["PATH"] = os.environ.get("PATH", os.defpath)
        process = await asyncio.create_subprocess_exec("node", "--input-type=module", "--eval",
            VITE_BUNDLE, directory, cwd=CLIENT, env=environment, stdout=asyncio.subprocess.PIPE)
        try:
            output, _ = await asyncio.wait_for(process.communicate(), 30)
        finally:
            if process.returncode is None:
                process.kill(); await process.wait()
        if process.returncode != 0 or not output:
            raise RuntimeError("Could not bundle window share fixture")
        assets = json.loads(output)
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(
                channel="chrome", headless=True, env=environment, timeout=TIMEOUT_MS,
                args=["--disable-background-networking", "--disable-component-update", "--disable-sync",
                      "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
                      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"])
            try:
                for locale, messages in MESSAGES.items():
                    failures = []
                    context = await browser.new_context(locale=locale, service_workers="block",
                        reduced_motion="reduce", viewport={"width": 320, "height": 800})
                    try:
                        await asyncio.wait_for(exercise(context, assets, locale, messages, failures), 30)
                        assert not failures, failures
                    finally:
                        await context.close()
            finally:
                await browser.close()

if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: 320px Korean and English single-window selection, stop reasons, and audit")
