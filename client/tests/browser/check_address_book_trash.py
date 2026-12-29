"""Exercise the standalone synthetic address-book recovery panel in 320px Chrome."""

import asyncio
import os
from contextlib import suppress
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

from check_trust_expiry import CLIENT, TIMEOUT_MS, VITE_SERVER

SERVER = VITE_SERVER.replace("trust-expiry.js", "address-book-trash.js").replace(
    "Missing trust rollout fixture bundle", "Missing address-book trash fixture bundle"
)


async def exercise(context, origin):
    allowed = {origin + path for path in ("/", "/fixture.js", "/fixture.css")}
    failures = []

    async def restrict(route):
        if route.request.method == "GET" and route.request.url in allowed:
            await route.continue_()
        else:
            failures.append("Unexpected HTTP request")
            await route.abort()

    async def reject_socket(socket):
        failures.append("Unexpected WebSocket")
        await socket.close()

    await context.route("**/*", restrict)
    await context.route_web_socket("**/*", reject_socket)
    context.set_default_timeout(TIMEOUT_MS)
    page = await context.new_page()
    page.on("pageerror", lambda _: failures.append("Page error"))
    await page.add_init_script("""addEventListener("securitypolicyviolation", event => {
        (window.policyViolations ??= []).push(event.violatedDirective);
    });""")
    await page.goto(origin)

    panel = page.get_by_role("region", name="주소록 휴지통")
    items = panel.get_by_role("listitem")
    main, neighbor, expired = (items.filter(has=page.get_by_text(f"복구 항목 #{i}", exact=True)) for i in (1, 2, 3))
    outcome = panel.get_by_role("status")
    review = main.get_by_role("button", name="복구 검토")
    confirm = main.get_by_role("button", name="복구 확인")

    await expect(items).to_have_count(3)
    await expect(expired).to_contain_text("복구 기한이 지났습니다.")
    await expect(expired.get_by_role("button")).to_have_count(0)
    await expect(main.locator("time")).to_have_attribute("datetime", "2026-12-30T00:01:00.000Z")
    await expect(panel).to_contain_text("새 위임이 필요합니다")

    async def check_dom():
        assert await page.evaluate(r"""() => {
            const html = document.documentElement.outerHTML;
            return !["1234", "5678", "9876", "Desk", "5\u200b6-78", "fixture-session-secret",
                "fixture-control-secret", "synthetic-relay", "Out of scope item", "Private Name",
                "Remote Access", "Remote Key", "RemoteKey", "Unknown Name", "Synthetic recovery item",
                "Other relay", "Expired item", "login-one", "login-two", "synthetic-admin", "a".repeat(64), "10000000-0000-4000"]
                .some(value => html.includes(value));
        }"""), "Unexpected private data in DOM"

    await check_dom()
    assert await panel.evaluate("""element => {
        const bounds = element.getBoundingClientRect();
        return innerWidth === 320 && bounds.left >= 0 && bounds.right <= 320 &&
          element.scrollWidth <= element.clientWidth + 1 &&
          document.documentElement.scrollWidth <= innerWidth;
    }"""), "Trash panel overflows at 320px"

    await page.keyboard.press("Tab")
    await expect(review).to_be_focused()
    await page.keyboard.press("Enter")
    await expect(confirm).to_be_visible()
    await main.get_by_role("button", name="취소").click()
    assert await page.evaluate("addressBookFixture.calls()") == []

    for fixture in ("collideAliases", "crossFields"):
        await page.evaluate("name => addressBookFixture[name]()", fixture)
        await expect(items).to_have_count(3)
        labels = await items.locator("strong").all_text_contents()
        assert len(set(labels)) == 3
        await check_dom()
        await items.first.get_by_role("button").click()
        await page.evaluate("addressBookFixture.removeExpired()")
        await expect(items.locator("strong")).to_have_text([labels[1], labels[0]])
        await expect(items.last.get_by_role("button", name="복구 확인")).to_be_visible()
        await check_dom()
        await items.last.get_by_role("button", name="취소").click()
    await page.evaluate("addressBookFixture.revoke()")
    await expect(panel).to_have_count(0)
    await check_dom()
    await page.evaluate("addressBookFixture.reloadInitial()")
    await check_dom()
    await expect(main).to_be_visible()
    await expect(neighbor).to_be_visible()

    await review.click()
    await page.evaluate("addressBookFixture.moveBeforeConfirm()")
    await confirm.click()
    await expect(outcome).to_contain_text("변경되었습니다")
    assert await page.evaluate("addressBookFixture.calls()") == []
    await page.evaluate("addressBookFixture.reload()")

    await review.click()
    await confirm.click()
    await expect(neighbor.get_by_role("button", name="복구 검토")).to_be_disabled()
    await page.evaluate("addressBookFixture.finish(0, 503)")
    await expect(outcome).to_contain_text("다시 검토")
    await expect(confirm).to_have_count(0)

    await review.click()
    await confirm.click()
    await page.evaluate("addressBookFixture.replaceAccount()")
    await expect(review).to_be_enabled()
    await expect(outcome).to_be_empty()
    calls = await page.evaluate("addressBookFixture.calls()")
    assert len(calls) == 2 and calls[1]["aborted"]
    await check_dom()
    await page.evaluate("addressBookFixture.finish(1)")
    await review.click()
    await confirm.click()
    await page.evaluate("addressBookFixture.finish(2)")
    await expect(outcome).to_contain_text("항목을 복구했습니다. 접속하려면 새 위임이 필요합니다.")
    await expect(main).to_have_count(0)
    await expect(neighbor).to_be_visible()
    calls = await page.evaluate("addressBookFixture.calls()")
    assert [entry["account"] for entry in calls] == ["login-one", "login-one", "login-two"]
    assert {entry["relay"] for entry in calls} == {"synthetic-relay-a"}
    assert {entry["version"] for entry in calls} == {"a" * 64}

    await page.evaluate("addressBookFixture.project('verified-0')")
    for index, status in enumerate((401, 403)):
        await review.click()
        await confirm.click()
        await page.evaluate("([i, status]) => addressBookFixture.finish(i, status)", [3 + index * 2, status])
        await expect(panel).to_have_count(0)
        assert await page.evaluate("addressBookFixture.cleared()")
        await page.evaluate("i => addressBookFixture.project('verified-' + i)", index)
        await expect(page.locator("#root button, #root time")).to_have_count(0)
        await expect(page.locator("#root strong")).to_have_count(0)

        await page.evaluate("i => addressBookFixture.project('pending-' + i)", index)
        await review.click()
        await confirm.click()
        await page.evaluate("i => addressBookFixture.project('verified-' + i)", index + 1)
        await expect(review).to_be_enabled()
        await page.evaluate("([i, status]) => addressBookFixture.finish(i, status)", [4 + index * 2, status])
        await page.evaluate("() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))")
        await expect(review).to_be_enabled()
        await expect(neighbor).to_be_visible()
        await expect(outcome).to_be_empty()

    await page.evaluate("addressBookFixture.revoke()")
    await expect(panel).to_have_count(0)
    assert await page.evaluate("window.policyViolations ?? []") == []
    assert not failures, failures


async def run():
    with TemporaryDirectory(prefix="rete-address-book-trash-") as directory:
        environment = {name: directory for name in ("HOME", "USERPROFILE", "TMPDIR")}
        environment["PATH"] = os.environ.get("PATH", os.defpath)
        process = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", SERVER, directory,
            cwd=CLIENT, env=environment, stdout=asyncio.subprocess.PIPE,
        )
        try:
            port = int(await asyncio.wait_for(process.stdout.readline(), 30))
            async with async_playwright() as playwright:
                browser = await playwright.chromium.launch(
                    channel="chrome", headless=True, env=environment, timeout=TIMEOUT_MS,
                    args=["--disable-background-networking", "--disable-component-update",
                          "--disable-sync", "--no-proxy-server",
                          "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
                          "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
                )
                try:
                    context = await browser.new_context(
                        locale="ko-KR", service_workers="block", reduced_motion="reduce",
                        viewport={"width": 320, "height": 800},
                    )
                    try:
                        await asyncio.wait_for(exercise(context, f"http://127.0.0.1:{port}"), 45)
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
    print("PASS: isolated 320px address-book trash review, retry and account replacement")
