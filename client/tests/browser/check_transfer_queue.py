"""Exercise the synthetic queue in Chrome with intercepted fixture assets."""
import asyncio
import os
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

CLIENT = Path(__file__).resolve().parents[2]
ORIGIN = "http://transfer-queue.test"
WAIT = 5_000
HTML = """<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<div id="root"></div>
<script type="module" src="/fixture.js"></script>"""
CSP = "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'none'; form-action 'none'"
VITE = """
import { build } from "vite";
const result = await build({
  configFile: false, envFile: false, publicDir: false, logLevel: "silent",
  cacheDir: process.argv[1], oxc: { jsx: { runtime: "automatic" } },
  build: { write: false, modulePreload: false,
    rolldownOptions: { input: "tests/browser/transfer-queue.js",
      output: { codeSplitting: false } } },
});
const [entry] = result.output;
if (result.output.length !== 1 || entry.type !== "chunk" || !entry.isEntry) {
  throw new Error("Expected a single transfer fixture entry");
}
process.stdout.write(entry.code);
"""
COPY = {
    "en": ("File transfer queue", "Approve selected files", "Approve selected retries", "Cancel transfer",
           "Move down", "Select folder", "Selected files exceed the 50 MiB relay limit",
           "Some files could not be transferred", "File transfer is unavailable on this connection"),
    "ko": ("파일 전송 대기열", "선택 파일 승인", "선택 파일 재시도 승인", "전송 취소",
           "아래로 이동", "폴더 선택", "선택 파일이 중계 한도 50 MiB를 초과합니다",
           "일부 파일을 전송하지 못했습니다", "이 연결은 파일 전송을 지원하지 않습니다"),
}


async def exercise(context, bundle, lang):
    errors = []
    page_url = f"{ORIGIN}/?lang={lang}"

    async def serve(route):
        request = route.request
        if request.method == "GET" and request.url == page_url:
            await route.fulfill(body=HTML, content_type="text/html",
                                headers={"Content-Security-Policy": CSP})
        elif request.method == "GET" and request.url == ORIGIN + "/fixture.js":
            await route.fulfill(body=bundle, content_type="text/javascript")
        else:
            errors.append("unexpected request")
            await route.abort()

    async def reject_socket(socket):
        errors.append("unexpected socket")
        await socket.close()

    await context.route("**/*", serve)
    await context.route_web_socket("**/*", reject_socket)
    page = await context.new_page()
    page.set_default_timeout(WAIT)
    page.on("pageerror", lambda _: errors.append("page error"))
    page.on("download", lambda _: errors.append("unexpected download"))
    page.on("console", lambda message: errors.append("console error or private content")
            if message.type == "error" or "synthetic-private-body" in message.text else None)
    await page.add_init_script("""
      window.fixtureViolations = [];
      addEventListener("securitypolicyviolation", e => fixtureViolations.push(e.violatedDirective));
    """)
    await page.goto(page_url)
    title, start, retry, cancel, down, folder, cap, partial, unsupported = COPY[lang]
    panel = page.get_by_role("region", name=title)
    await expect(panel).to_have_attribute("lang", lang)
    start_button = panel.get_by_role("button", name=start, exact=True)

    def row(index):
        return panel.get_by_test_id(f"transfer-row-{index}")

    def checkbox(index):
        return row(index).get_by_role("checkbox")

    async def check_width():
        assert await panel.evaluate("""panel => {
          const width = document.documentElement.clientWidth;
          return width === 320 && document.documentElement.scrollWidth === width
            && [panel, ...panel.querySelectorAll("li, button, progress")].every(el => {
              const box = el.getBoundingClientRect();
              return box.left >= 0 && box.right <= width;
            });
        }""")

    await check_width()
    await expect(start_button).to_be_disabled()
    await checkbox(4).check()
    await expect(panel.get_by_text(cap, exact=True)).to_be_visible()
    await expect(start_button).to_be_disabled()
    assert await page.evaluate("transferFixture.calls()") == []
    await checkbox(4).uncheck()
    await row(0).get_by_role("button", name=down, exact=True).click()
    await panel.get_by_role("checkbox", name=folder, exact=False).check()
    await checkbox(0).check()
    await start_button.click()
    await expect(row(0)).to_have_attribute("data-state", "complete")
    await expect(row(1)).to_have_attribute("data-state", "failed")
    await expect(row(2)).to_have_attribute("data-state", "failed")
    await expect(panel.get_by_text(partial, exact=True)).to_be_visible()
    retry_button = panel.get_by_role("button", name=retry, exact=True)
    await expect(retry_button).to_be_disabled()
    await page.evaluate("transferFixture.retry()")
    await panel.get_by_role("checkbox", name=folder, exact=False).check()
    await retry_button.click()
    await expect(row(2)).to_have_attribute("data-state", "complete")
    assert await page.evaluate("transferFixture.calls()") == [[i, "relay"] for i in (1, 0, 2, 1, 2)]

    await checkbox(3).check()
    await start_button.click()
    await page.wait_for_function("transferFixture.stalled()")
    await expect(row(3)).to_have_attribute("data-state", "receiving")
    await expect(row(3).get_by_role("progressbar")).to_have_attribute("value", "262144")
    assert not await page.evaluate("transferFixture.complete(3)")
    await panel.get_by_role("button", name=cancel, exact=True).click()
    await expect(row(3)).to_have_attribute("data-state", "cancelled")
    await expect(row(3).get_by_role("progressbar")).to_have_attribute("value", "0")
    await page.evaluate("transferFixture.release()")
    assert await page.evaluate("transferFixture.cancelled()")
    audit = await page.evaluate("transferFixture.audit()")
    assert all(set(entry) == {"event", "count"} for entry in audit)
    assert {"event": "retryApproved", "count": 2} in audit
    assert {"event": "cancelled", "count": 1} in audit

    for origin, allowed, blocked in (("independent", 0, 1), ("clipboard", 1, 0)):
        await page.evaluate("origin => transferFixture.reset(origin)", origin)
        await expect(checkbox(blocked)).to_be_disabled()
        await expect(checkbox(blocked)).not_to_be_checked()
        await expect(row(blocked).get_by_text(unsupported, exact=True)).to_be_visible()
        await expect(start_button).to_be_disabled()
        assert not await page.evaluate("id => transferFixture.approveUnsupported(id)", blocked)
        assert await page.evaluate("transferFixture.calls()") == []
        await checkbox(allowed).check()
        await start_button.click()
        await expect(row(allowed)).to_have_attribute("data-state", "complete")
        await expect(row(allowed).get_by_role("progressbar")).to_have_attribute("value", "1")
        assert await page.evaluate("transferFixture.calls()") == [[allowed, "relay"]]
        await check_width()

    await page.evaluate("transferFixture.negotiate(true)")
    await row(2).get_by_role("button", name=down, exact=True).click()
    await checkbox(2).check()
    await checkbox(3).check()
    await start_button.click()
    await page.wait_for_function("transferFixture.stalled()")
    await expect(row(3).get_by_role("progressbar")).to_have_attribute("value", "262144")
    await page.evaluate("transferFixture.negotiate(false)")
    await expect(row(3)).to_have_attribute("data-state", "failed")
    await expect(row(3).get_by_role("progressbar")).to_have_attribute("value", "0")
    await expect(checkbox(3)).to_be_disabled()
    await expect(row(3).get_by_text(unsupported, exact=True)).to_be_visible()
    await expect(row(2)).to_have_attribute("data-state", "complete")
    await expect(row(2).get_by_role("progressbar")).to_have_attribute("value", "1")
    await expect(row(1)).to_have_attribute("data-state", "complete")
    await page.evaluate("transferFixture.release()")
    assert await page.evaluate("transferFixture.cancelled()")
    assert await page.evaluate("transferFixture.calls()") == [[i, "relay"] for i in (1, 3, 3, 2)]
    await page.evaluate("transferFixture.negotiate(true)")
    await expect(checkbox(3)).to_be_enabled()
    await expect(retry_button).to_be_disabled()

    assert not await page.evaluate("fixtureViolations")
    assert not errors, errors
    await check_width()


async def run():
    with TemporaryDirectory(prefix="rete-transfer-queue-") as directory:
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
                channel="chrome", headless=True, env=env, timeout=WAIT,
                args=["--disable-background-networking", "--disable-component-update", "--disable-sync",
                      "--host-resolver-rules=MAP * ~NOTFOUND", "--no-proxy-server",
                      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"])
            try:
                for lang in ("en", "ko"):
                    context = await browser.new_context(
                        viewport={"width": 320, "height": 800}, locale=lang, service_workers="block",
                        accept_downloads=False)
                    try:
                        await asyncio.wait_for(exercise(context, bundle, lang), 45)
                    finally:
                        await context.close()
            finally:
                await browser.close()


if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: PRD-471 and PRD-604 transfer queue EN/KO at 320px")
