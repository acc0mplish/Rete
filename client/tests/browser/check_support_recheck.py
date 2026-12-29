"""Exercise the real support recheck with synthetic inventory in isolated Chrome."""

import asyncio
import os
from contextlib import suppress
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

from check_trust_expiry import CLIENT, TIMEOUT_MS, VITE_SERVER

SUPPORT_SERVER = VITE_SERVER.replace("trust-expiry.js", "support-recheck.js").replace(
    "Missing trust rollout fixture bundle", "Missing support recheck fixture bundle"
)
DEVICE, NEIGHBOR = "device-01", "device-010"


async def exercise(context, origin):
    failures = []
    allowed = {origin + path for path in ("/", "/fixture.js", "/fixture.css")}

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
    page.on("pageerror", lambda error: failures.append(str(error)))
    await page.add_init_script("""window.policyViolations = [];
        addEventListener("securitypolicyviolation", event => {
            window.policyViolations.push(event.violatedDirective);
        });""")
    await page.goto(origin + "/#/manage/clients")
    detail = page.get_by_test_id("detail")
    dialog = page.get_by_role("dialog")
    recheck = page.get_by_test_id("support-recheck")
    result = page.get_by_test_id("support-recheck-result")
    section = detail.locator(".mgmt-support-recheck")
    expected_reads = []

    async def read(device):
        expected_reads.append(device)
        await page.wait_for_function(
            "count => window.supportFixture.reads.length >= count", arg=len(expected_reads)
        )
        assert await page.evaluate("window.supportFixture.reads") == expected_reads
        return len(expected_reads) - 1

    async def finish(index, **response):
        await page.evaluate("response => window.supportFixture.finish(response)", {"index": index, **response})

    async def begin(device=DEVICE):
        await recheck.click()
        index = await read(device)
        await expect(recheck).to_be_disabled()
        await expect(result).to_contain_text("확인하는 중입니다")
        await expect(result).not_to_contain_text("현장 확인 필요")
        return index

    async def open_device(device):
        await page.get_by_role("button", name=f"{device} ({device}) 상세 열기", exact=True).click()
        await finish(await read(device))
        await expect(detail.get_by_role("heading", name=device, exact=True)).to_be_visible()
        await expect(recheck).to_be_enabled()
        await expect(result).to_be_empty()

    async def assert_read_only():
        controls = section.locator("button, a, input, select, textarea, [role=button], [role=link], [tabindex]")
        await expect(controls).to_have_count(1)
        await expect(controls).to_have_attribute("data-testid", "support-recheck")
        await expect(result).not_to_contain_text("접속 가능")

    async def flush_paint():
        await page.evaluate("() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))")

    await open_device(DEVICE)
    await assert_read_only()
    for _ in range(30):
        if await recheck.evaluate("(button) => button === document.activeElement"):
            break
        await page.keyboard.press("Tab")
    await expect(recheck).to_be_focused()
    await page.keyboard.press("Enter")
    index = await read(DEVICE)
    await expect(recheck).to_be_disabled()
    await page.keyboard.press("Enter")
    assert await page.evaluate("window.supportFixture.reads") == expected_reads
    await finish(index, minute=1)
    await expect(result).to_contain_text("이전 조회와 상태 항목이 같습니다")
    await expect(result).to_contain_text("현재 잠금, 접속 정책, 현장 승인 상태는 기기 보고에서 확인할 수 없습니다")
    await assert_read_only()

    await finish(await begin(), state="no-data")
    await expect(detail.get_by_role("alert")).to_be_visible()
    await expect(result).to_have_count(0)
    await detail.get_by_test_id("retry-detail").click()
    await finish(await read(DEVICE), minute=1)
    await expect(recheck).to_be_enabled()
    await expect(result).to_be_empty()

    await finish(await begin(), state="locked", minute=2)
    await expect(result).to_contain_text("이전 조회와 달라진 항목이 있습니다")
    await expect(result).to_contain_text("현장 확인 필요")
    await expect(result).to_contain_text("현재 잠금, 접속 정책, 현장 승인 상태는 기기 보고에서 확인할 수 없습니다")
    for label, value in (("화면 캡처", "거부됨"), ("입력 제어", "미확인")):
        field = result.locator("dl > div").filter(has=page.get_by_text(label, exact=True))
        await expect(field.locator("small")).to_have_text("이전 허용됨")
        await expect(field.locator("dd")).to_have_text(f"이전 허용됨{value}")
    await expect(result.locator("time")).to_have_attribute("datetime", "2026-12-30T00:02:00.000Z")
    await assert_read_only()
    assert await section.evaluate("""element => {
        const dialog = element.closest("dialog");
        const bounds = element.getBoundingClientRect();
        return innerWidth === 320 && bounds.left >= -1 && bounds.right <= 321 &&
            element.scrollWidth <= element.clientWidth + 1 &&
            dialog.scrollWidth <= dialog.clientWidth + 1;
    }"""), "Support recheck overflows at 320px"

    await finish(await begin(), minute=3, generation=2)
    await expect(result).to_contain_text("등록 세대가 달라졌거나 확인되지 않습니다")
    await expect(result.locator("dl")).to_have_count(0)
    await assert_read_only()

    late = await begin()
    await page.keyboard.press("Escape")
    await expect(dialog).to_have_count(0)
    assert await page.evaluate("index => window.supportFixture.aborted(index)", late)
    await open_device(NEIGHBOR)
    await finish(late, state="locked", minute=4, generation=2)
    await flush_paint()
    await expect(detail.get_by_role("heading", name=NEIGHBOR, exact=True)).to_be_visible()
    await expect(recheck).to_be_enabled()
    await expect(result).to_be_empty()

    late = await begin(NEIGHBOR)
    await page.evaluate("window.supportFixture.revoke()")
    await expect(page).to_have_url(origin + "/#/manage/login")
    await expect(dialog).to_have_count(0)
    assert await page.evaluate("index => window.supportFixture.aborted(index)", late)
    await finish(late, minute=5)
    await flush_paint()
    await expect(section).to_have_count(0)
    assert await page.evaluate("window.supportFixture.reads") == expected_reads
    assert await page.evaluate("window.supportFixture.unexpected") == []
    assert await page.evaluate("window.policyViolations") == []
    assert not failures, failures


async def run():
    with TemporaryDirectory(prefix="rete-support-recheck-") as directory:
        environment = {name: directory for name in ("HOME", "USERPROFILE", "TMPDIR")}
        environment["PATH"] = os.environ.get("PATH", os.defpath)
        process = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", SUPPORT_SERVER, directory,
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
    print("PASS: isolated 320px support recheck, read-only results and stale-response rejection")
