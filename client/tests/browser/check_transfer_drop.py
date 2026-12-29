"""Exercise the PRD-498 synthetic drop through the #90 queue in offline Chrome."""
import asyncio
import os
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

CLIENT = Path(__file__).resolve().parents[2]
ORIGIN = "http://transfer-drop.test"
WAIT = 5_000
HTML = """<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<div id="root" class="rete-ms"></div><script type="module" src="/fixture.js"></script>"""
ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><path d="M0 0h1v1H0z"/></svg>'
CSP = "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src 'self'; connect-src 'none'; form-action 'none'"
VITE = """
import { build } from "vite";
const result = await build({
  configFile: false, envFile: false, publicDir: false, logLevel: "silent",
  cacheDir: process.argv[1], oxc: { jsx: { runtime: "automatic" } },
  build: { write: false, modulePreload: false,
    rolldownOptions: { input: "tests/browser/transfer-drop.js", output: { codeSplitting: false } } },
});
const [entry] = result.output;
if (result.output.length !== 1 || entry.type !== "chunk" || !entry.isEntry) {
  throw new Error("Expected one transfer drop entry");
}
process.stdout.write(entry.code);
"""
COPY = {
    "en": ("File drop", "File transfer queue", "Confirm this large transfer.", "Approve large transfer",
           "Cancel transfer", "Web", "Desktop"),
    "ko": ("파일 드롭", "파일 전송 대기열", "대용량 전송을 확인하세요.", "대용량 전송 승인",
           "전송 취소", "웹", "데스크톱"),
}


async def exercise(context, bundle, lang):
    errors = []
    url = f"{ORIGIN}/?lang={lang}"
    assets = {
        url: (HTML, "text/html"),
        f"{ORIGIN}/fixture.js": (bundle, "text/javascript"),
        f"{ORIGIN}/favicon.svg": (ICON, "image/svg+xml"),
    }

    async def serve(route):
        asset = assets.get(route.request.url)
        if route.request.method != "GET" or asset is None:
            errors.append("unexpected request")
            await route.abort()
            return
        await route.fulfill(body=asset[0], content_type=asset[1], headers={"Content-Security-Policy": CSP})

    async def reject_socket(socket):
        errors.append("unexpected socket")
        await socket.close()

    await context.route("**/*", serve)
    await context.route_web_socket("**/*", reject_socket)
    page = await context.new_page()
    page.set_default_timeout(WAIT)
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.on("download", lambda _: errors.append("unexpected download"))
    page.on("console", lambda message: errors.append("console error or private content")
            if message.type == "error" or "synthetic-private-" in message.text else None)
    await page.add_init_script("""
      window.fixtureViolations = [];
      addEventListener("securitypolicyviolation", event => fixtureViolations.push(event.violatedDirective));
    """)
    await page.goto(url)
    title, queue_name, warning, approve_name, cancel_name, web, desktop = COPY[lang]
    panel = page.get_by_role("region", name=title)
    queue = panel.get_by_role("region", name=queue_name)
    status = panel.get_by_test_id("drop-status")
    upload = panel.get_by_test_id("drop-upload")
    download = panel.get_by_test_id("drop-download")
    row = panel.get_by_test_id("drop-row-0")
    approve = panel.get_by_test_id("drop-approve")
    cancel = panel.get_by_role("button", name=cancel_name, exact=True)
    evaluate = page.evaluate

    async def check_width():
        assert await panel.evaluate("""panel => {
          const width = document.documentElement.clientWidth;
          return width === 320 && document.documentElement.scrollWidth === width
            && [panel, ...panel.querySelectorAll("li, button, progress")].every(el => {
              const box = el.getBoundingClientRect();
              return box.left >= 0 && box.right <= width;
            });
        }""")

    await expect(panel).to_have_attribute("lang", lang)
    assert await evaluate("navigator.onLine") is False
    await evaluate("dropFixture.drop([1])")
    await expect(status).to_have_attribute("data-reason", "disabled")
    await expect(queue).to_have_count(0)
    await evaluate("dropFixture.update({enabled: true})")
    await expect(upload).to_contain_text(web)
    await expect(upload).to_have_attribute("data-block", "direction")
    await expect(download).to_have_attribute("data-block", "")
    await evaluate("""dropFixture.update({platform: "desktop", direction: "download",
      directions: {upload: true, download: false}, filePolicy: "downloadOnly"})""")
    await expect(upload).to_contain_text(desktop)
    await expect(upload).to_have_attribute("data-block", "policy")
    await expect(download).to_have_attribute("data-block", "direction")
    await evaluate("""dropFixture.update({directions: {upload: true, download: true}, route: "relay"})""")
    await evaluate("dropFixture.foreign()")
    await expect(status).to_have_attribute("data-reason", "foreign")
    await evaluate("dropFixture.drop([dropFixture.large])")
    await expect(status).to_have_attribute("data-reason", "relayLimit")
    await evaluate('dropFixture.update({route: "direct"})')
    await evaluate("dropFixture.drop([dropFixture.large, 1])")
    await expect(queue.get_by_role("listitem")).to_have_count(2)
    await expect(panel.get_by_text(warning, exact=True)).to_be_visible()
    await expect(approve).to_have_accessible_name(approve_name)
    await check_width()
    await approve.evaluate("button => button.click()")
    assert await evaluate("dropFixture.reads()") == 0
    await cancel.click()
    await expect(row).to_have_attribute("data-state", "cancelled")

    await evaluate("dropFixture.drop([1])")
    await evaluate('dropFixture.update({filePolicy: "deny"}, false)')
    await approve.click()
    await expect(row).to_have_attribute("data-state", "cancelled")
    assert await evaluate("dropFixture.reads()") == 0
    await evaluate('dropFixture.update({filePolicy: "allow"})')
    await evaluate("dropFixture.update({enabled: false}, false); dropFixture.drop([2])")
    await expect(status).to_have_attribute("data-reason", "disabled")
    await expect(row.get_by_role("progressbar")).to_have_attribute("max", "1")
    await evaluate("dropFixture.update({enabled: true}); dropFixture.hold(); dropFixture.drop([dropFixture.stalledSize, 1])")
    await approve.click()
    progress = row.get_by_role("progressbar")
    await expect(progress).to_have_attribute("value", "262144")
    await expect(row).to_have_attribute("data-state", "receiving")
    await expect(queue.get_by_test_id("drop-row-1")).to_have_attribute("data-state", "pending")
    await check_width()
    await evaluate("""dropFixture.update({sessionEpoch: null});
      dropFixture.update({sessionEpoch: "synthetic-2"}); dropFixture.release()""")
    await expect(row).to_have_attribute("data-state", "cancelled")
    await expect(progress).to_have_attribute("value", "0")
    await expect(queue.get_by_test_id("drop-row-1")).to_have_attribute("data-state", "cancelled")
    await expect(approve).to_have_count(0)
    assert await evaluate("dropFixture.aborted() && dropFixture.reads() === 2")
    await evaluate("dropFixture.drop([2])")
    await approve.click()
    await expect(row).to_have_attribute("data-state", "complete")
    await expect(progress).to_have_attribute("value", "2")
    assert await evaluate("dropFixture.reads()") == 3
    assert not await evaluate("fixtureViolations")
    assert "synthetic-private-" not in await panel.inner_text()
    assert not errors, errors
    await check_width()


async def run():
    with TemporaryDirectory(prefix="rete-transfer-drop-") as directory:
        env = {"PATH": os.environ.get("PATH", os.defpath), "HOME": directory, "TMPDIR": directory}
        proc = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", VITE, directory,
            env=env, cwd=CLIENT, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
        try:
            bundle, stderr = await asyncio.wait_for(proc.communicate(), 30)
            if proc.returncode or not bundle:
                raise RuntimeError(stderr.decode(errors="replace") or "Fixture bundle missing")
        finally:
            if proc.returncode is None:
                proc.kill()
                await proc.wait()
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(
                channel="chrome", headless=True, timeout=WAIT, env=env,
                args=["--disable-background-networking", "--disable-component-update", "--disable-sync",
                      "--host-resolver-rules=MAP * ~NOTFOUND", "--no-proxy-server",
                      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"])
            try:
                for lang in ("en", "ko"):
                    context = await browser.new_context(
                        viewport={"width": 320, "height": 800}, locale=lang, offline=True,
                        service_workers="block", accept_downloads=False)
                    try:
                        await asyncio.wait_for(exercise(context, bundle, lang), 45)
                    finally:
                        await context.close()
            finally:
                await browser.close()


if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: PRD-498 transfer drop EN/KO at 320px")
