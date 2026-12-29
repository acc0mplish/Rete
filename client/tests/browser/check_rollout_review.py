"""Exercise the SQLite rollout projection in a local 320px Chrome fixture."""

import asyncio
import os
from contextlib import suppress
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

from check_trust_expiry import CLIENT, TIMEOUT_MS, VITE_SERVER

SERVER = VITE_SERVER.replace(
    'import { build } from "vite";',
    'import { build } from "vite";\n'
    'import { execFileSync } from "node:child_process";\n'
    'const sample = execFileSync(process.execPath, '
    '["../integration/management/tests/rollout-review-sample.mjs"], { encoding: "utf8" });',
).replace(
    "  oxc:", "  define: { __ROLLOUT_REVIEW_SAMPLE__: sample },\n  oxc:", 1
).replace(
    "trust-expiry.js", "rollout-review.js"
).replace(
    "Missing trust rollout fixture bundle", "Missing rollout review fixture bundle"
)


async def exercise(context, origin, locale):
    failures = []
    allowed = {origin + path for path in ("/", "/fixture.js", "/fixture.css")}

    async def restrict(route):
        if route.request.method == "GET" and route.request.url in allowed:
            await route.continue_()
        else:
            failures.append(f"Unexpected HTTP request: {route.request.url}")
            await route.abort()

    async def reject_socket(socket):
        failures.append("Unexpected WebSocket")
        await socket.close()

    await context.route("**/*", restrict)
    await context.route_web_socket("**/*", reject_socket)
    context.set_default_timeout(TIMEOUT_MS)
    page = await context.new_page()
    page.on("pageerror", lambda error: failures.append(str(error)))
    await page.goto(origin + "/")
    panel = page.get_by_test_id("rollout-review")
    confirm = panel.get_by_test_id("rollout-review-confirmation")
    rows = panel.get_by_test_id("rollout-review-target")

    def tr(ko, en):
        return ko if locale == "ko" else en

    title = tr("작업 결과 검토", "Rollout review")
    review = panel.get_by_role("button", name=tr("선택 대상 검토", "Review selected targets"))
    submit = panel.get_by_role("button", name=tr("재시도 기록", "Record retry"), exact=True)
    recorded = tr("재시도 기록 완료", "Retry recorded")

    await expect(panel.get_by_role("heading", name=title)).to_be_visible()
    await expect(panel).to_have_attribute("lang", locale)
    await expect(panel).to_contain_text(tr("최초 확정 대상 · 4", "Original targets · 4"))
    await expect(panel).to_contain_text(tr("근거 있는 결과 · 4", "Evaluated results · 4"))
    await expect(rows).to_have_count(4)
    await expect(rows.filter(has_text="pc-c")).to_contain_text(tr("미보고", "Unreported"))
    await expect(rows.filter(has_text="pc-d")).to_contain_text(tr("성공", "Succeeded"))
    await expect(panel.locator("code").first).to_have_text(await page.evaluate("rolloutReview.initial.snapshotHash"))
    await expect(panel.get_by_role("checkbox")).to_have_count(0)

    async def select():
        await panel.get_by_role("combobox", name=tr("실패 사유", "Failure reason")).select_option("attempt-expired")
        await expect(panel.get_by_role("checkbox")).to_have_count(2)
        await expect(review).to_be_disabled()
        await panel.get_by_role("checkbox", name="pc-b").focus()
        await page.keyboard.press("Space")
        await expect(panel.get_by_role("checkbox", name="pc-b")).to_be_checked()
        await review.focus()
        await page.keyboard.press("Enter")
        await expect(submit).to_be_focused()
        await expect(confirm).to_contain_text("pc-b")
        await expect(confirm).not_to_contain_text("pc-a")
        assert await panel.evaluate("""element => {
            const bounds = element.getBoundingClientRect();
            return innerWidth === 320 && bounds.left >= -1 && bounds.right <= 321 &&
                document.documentElement.scrollWidth <= 321 &&
                [element, ...element.querySelectorAll('fieldset, li')].every(
                    node => node.scrollWidth <= node.clientWidth + 1);
        }""")

    await select()
    assert await page.evaluate("rolloutReview.requests.length") == 0
    await page.keyboard.press("Enter")
    await expect(panel.get_by_role("status")).to_have_text(tr("재시도 기록 중", "Recording retry"))
    assert await page.evaluate("""() => {
        const { requests, initial, retryId } = rolloutReview;
        const { parentId, request, frozen } = requests[0];
        return requests.length === 1 && frozen && parentId === initial.operationId &&
            request.operationId === retryId && request.snapshotHash === initial.snapshotHash &&
            request.principalId === initial.principalId && request.scopeRevision === initial.scopeRevision &&
            request.reason === 'attempt-expired' && JSON.stringify(request.targets) ===
            JSON.stringify([{ id: 'pc-b', generation: 1, attempt: 1 }]);
    }""")
    await page.evaluate("rolloutReview.revoke()")
    await expect(panel).to_have_count(0)
    await page.wait_for_function("rolloutReview.aborted(0)")
    await page.evaluate("rolloutReview.restore()")
    await expect(panel.get_by_role("checkbox")).to_have_count(0)
    await page.evaluate("rolloutReview.finish(0)")
    await select()
    await expect(panel.get_by_text(recorded, exact=True)).to_have_count(0)

    await submit.click()
    await expect(panel.get_by_role("status")).to_have_text(tr("재시도 기록 중", "Recording retry"))
    await page.evaluate("rolloutReview.reject(1)")
    await expect(panel.get_by_role("alert")).to_contain_text(tr("다시 선택", "selecting again"))
    await page.evaluate("rolloutReview.refresh()")
    await expect(panel.get_by_role("heading", name=tr("재시도 이력", "Retry history"))).to_be_visible()
    await expect(panel.get_by_role("alert")).to_have_count(0)
    await expect(panel.get_by_text(await page.evaluate("rolloutReview.retryId"), exact=True)).to_be_visible()
    assert await page.evaluate("rolloutReview.requests.length") == 2
    assert not failures, failures


async def run():
    with TemporaryDirectory(prefix="rete-rollout-review-browser-") as directory:
        environment = {name: directory for name in ("HOME", "USERPROFILE", "TMPDIR")}
        environment["PATH"] = os.environ.get("PATH", os.defpath)
        process = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", SERVER, directory,
            cwd=CLIENT, env=environment, stdout=asyncio.subprocess.PIPE,
        )
        try:
            port = int(await asyncio.wait_for(process.stdout.readline(), timeout=30))
            async with async_playwright() as playwright:
                browser = await playwright.chromium.launch(
                    channel="chrome", headless=True, env=environment, timeout=TIMEOUT_MS,
                    args=["--disable-background-networking", "--disable-component-update",
                          "--disable-sync", "--no-proxy-server",
                          "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
                          "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
                )
                try:
                    for locale, language in (("ko", "ko-KR"), ("en", "en-US")):
                        context = await browser.new_context(
                            locale=language, service_workers="block", reduced_motion="reduce",
                            viewport={"width": 320, "height": 800},
                        )
                        try:
                            await asyncio.wait_for(exercise(context, f"http://127.0.0.1:{port}", locale), 45)
                        finally:
                            await context.close()
                finally:
                    await browser.close()
        finally:
            if process.returncode is None:
                with suppress(ProcessLookupError):
                    process.kill()
            await process.wait()


if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: SQLite rollout projection and scoped confirmation at 320px in KO/EN")
