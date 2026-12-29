"""Exercise PRD-573 in Chrome using only generated files and intercepted assets."""
import asyncio
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from playwright.async_api import async_playwright, expect
from check_transfer_queue import CLIENT, CSP, HTML, VITE, WAIT

ORIGIN = "http://transfer-folder.test"
COPY = {
    "en": ("Approve selected files", "Approve selected retries", "Cancel transfer", "Ready locally"),
    "ko": ("선택 파일 승인", "선택 파일 재시도 승인", "전송 취소", "로컬 준비 완료"),
}


async def exercise(context, bundle, lang, folder):
    errors = []
    url = f"{ORIGIN}/?lang={lang}"

    async def serve(route):
        request = route.request
        if request.method == "GET" and request.url == url:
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
    page.on("console", lambda message: errors.append("console error or source content")
            if message.type == "error" or "sample-private-body" in message.text else None)
    await page.add_init_script("""
        window.violations = [];
        addEventListener("securitypolicyviolation", event => violations.push(event.violatedDirective));
    """)
    await page.goto(url)
    start, retry, cancel, done = COPY[lang]
    panel = page.get_by_test_id("transfer-folder-picker")
    await expect(page.get_by_test_id("transfer-queue")).to_be_visible()
    await expect(panel).to_have_count(0)
    await page.evaluate("transferFolderFixture.render(true)")
    pick_folder = panel.get_by_test_id("pick-folder")
    pick_files = panel.get_by_test_id("pick-files")
    status = panel.get_by_test_id("folder-status")
    approve = panel.get_by_role("button", name=start, exact=True)
    await expect(panel).to_have_attribute("lang", lang)

    async def cycle(field, value):
        await page.evaluate("args => transferFolderFixture.cycleContext(...args)", [field, value])
    async def change(**patch):
        await page.evaluate("patch => transferFolderFixture.change(patch)", patch)
    async def reads():
        return await page.evaluate("transferFolderFixture.reads()")
    async def choose(button, payload, stale=None):
        async with page.expect_file_chooser() as pending:
            await button.click()
        chooser = await pending.value
        if stale:
            await cycle(*stale)
        await chooser.set_files(payload)
        if stale:
            await expect(status).to_have_attribute("data-reason", "contextChanged")
            await expect(approve).to_have_count(0)
            assert await reads() == []

    def row(index):
        return panel.get_by_test_id(f"transfer-row-{index}")
    def checkbox(index):
        return row(index).get_by_role("checkbox")

    await change(negotiated={"independent": False, "clipboard": True})
    await expect(pick_folder).to_be_disabled()
    await expect(status).to_have_attribute("data-reason", "unsupported")
    legacy = page.get_by_test_id("transfer-queue").first
    await legacy.get_by_role("checkbox").check()
    await expect(legacy.get_by_role("button", name=start, exact=True)).to_be_enabled()
    await change(filePolicy="downloadOnly", negotiated={"independent": True, "clipboard": False})
    await expect(status).to_have_attribute("data-reason", "policy")
    await expect(pick_files).to_be_disabled()
    await expect(legacy.get_by_role("button", name=start, exact=True)).to_be_disabled()
    await change(filePolicy="allow")
    await choose(pick_folder, str(folder), ("sessionEpoch", "fixture-replacement"))
    await choose(pick_folder, str(folder))
    count = "Files" if lang == "en" else "파일 수"
    await expect(panel.get_by_test_id("folder-total")).to_have_text(f"{count} 2 · 20 B")
    await expect(panel.get_by_text("sample-root / nested / " + "sample-long-" * 10 + ".txt")).to_be_visible()
    assert await reads() == []
    assert await panel.evaluate("""panel => {
      const width = document.documentElement.clientWidth;
      return width === 320 && document.documentElement.scrollWidth === width
        && [panel, ...panel.querySelectorAll("li, button")].every(el => {
          const box = el.getBoundingClientRect();
          return box.left >= 0 && box.right <= width;
        });
    }""")
    for field, value in (("sessionEpoch", "fixture-replacement"), ("route", "direct"),
                         ("direction", "download"), ("platform", "desktop")):
        await choose(pick_folder, str(folder))
        await checkbox(0).check()
        await expect(approve).to_be_enabled()
        await cycle(field, value)
        await expect(status).to_have_attribute("data-reason", "contextChanged")
        for item in (checkbox(0), checkbox(1)):
            await expect(item).to_be_disabled()
            await expect(item).not_to_be_checked()
        await expect(approve).to_be_disabled()
        assert await reads() == []
    payload = [
        {"name": "sample-a.txt", "mimeType": "text/plain", "buffer": b"sample-private-body"},
        {"name": "sample-b.txt", "mimeType": "text/plain", "buffer": b"x"},
    ]
    await panel.get_by_test_id("clear-selection").click()
    await choose(pick_files, payload, ("route", "direct"))
    await choose(pick_files, payload)
    await expect(panel.get_by_test_id("files-input")).to_have_value("")
    await checkbox(0).check()
    await approve.evaluate("button => button.click()")
    assert await reads() == []
    await page.evaluate("transferFolderFixture.fault('revoke')")
    await approve.click()
    await expect(row(0)).to_have_attribute("data-state", "failed")
    await expect(row(1)).to_have_attribute("data-state", "ready")
    await expect(row(0).get_by_role("progressbar")).to_have_attribute("value", "0")
    await expect(status).to_have_attribute("data-reason", "policy")
    assert await reads() == [19]
    await change(filePolicy="allow")
    await checkbox(0).check()
    retry_button = panel.get_by_role("button", name=retry, exact=True)
    await page.evaluate("transferFolderFixture.fault('fail')")
    await retry_button.click()
    await expect(retry_button).to_be_disabled()
    await expect(row(0)).to_have_attribute("data-state", "failed")
    await checkbox(0).check()
    await retry_button.click()
    await expect(row(0).get_by_text(done, exact=True)).to_be_visible()
    assert await reads() == [19, 19, 19]
    await checkbox(1).check()
    await page.evaluate("transferFolderFixture.fault('stall')")
    await approve.click()
    await expect(row(1)).to_have_attribute("data-state", "receiving")
    await panel.get_by_role("button", name=cancel, exact=True).click()
    await expect(row(1)).to_have_attribute("data-state", "cancelled")
    await expect(row(1).get_by_role("progressbar")).to_have_attribute("value", "0")
    assert await reads() == [19, 19, 19, 1]
    assert await page.evaluate("transferFolderFixture.legacyCalls()") == 0
    assert "sample-private-body" not in await page.locator("body").inner_text()
    assert not await page.evaluate("violations")
    assert not errors, errors


async def run():
    with TemporaryDirectory(prefix="rete-transfer-folder-") as directory:
        folder = Path(directory) / "sample-root"
        nested = folder / "nested"
        nested.mkdir(parents=True)
        (folder / "a.txt").write_bytes(b"x")
        (nested / ("sample-long-" * 10 + ".txt")).write_bytes(b"sample-private-body")
        env = {"PATH": os.environ.get("PATH", os.defpath), "HOME": directory, "TMPDIR": directory}
        proc = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", VITE.replace("transfer-queue.js", "transfer-folder.js"),
            directory, env=env, cwd=CLIENT, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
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
                for lang in COPY:
                    context = await browser.new_context(
                        viewport={"width": 320, "height": 800}, locale=lang, service_workers="block",
                        accept_downloads=False)
                    try:
                        await asyncio.wait_for(exercise(context, bundle, lang, folder), 45)
                    finally:
                        await context.close()
            finally:
                await browser.close()


if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: PRD-573 browser folder selection EN/KO at 320px")
