"""Check the existing management lookup in Chrome with synthetic registry replies."""

import asyncio
import os
from contextlib import suppress
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

from check_trust_expiry import CLIENT, TIMEOUT_MS, VITE_SERVER

SERVER = VITE_SERVER.replace("trust-expiry.js", "installation-review.js").replace(
    "Missing trust rollout fixture bundle", "Missing installation review fixture bundle"
).replace(
    "  oxc:", '  define: { __RETE_MANAGEMENT_PREVIEW__: "false" },\n  oxc:', 1
)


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
    await page.goto(origin + "/#/manage/clients")
    await expect(page.get_by_test_id("nav-clients")).to_have_attribute("aria-current", "page")
    await expect(page.get_by_test_id("status-normal")).to_be_visible()
    await page.get_by_test_id("nav-organization").click()
    await expect(page).to_have_url(origin + "/#/manage/organization")
    await page.get_by_test_id("org-jump-asset").click()
    toggle = page.get_by_test_id("asset-lookup-toggle")
    device = page.get_by_test_id("asset-lookup-id")
    generation = page.get_by_test_id("asset-lookup-generation")
    submit = page.get_by_test_id("asset-lookup-read")
    result = page.get_by_test_id("asset-lookup-result")
    expected_reads = []

    async def read(device_id, revision="scope-1"):
        await device.fill(device_id)
        await submit.click()
        expected_reads.append({"id": device_id, "revision": revision})
        try:
            async with asyncio.timeout(TIMEOUT_MS / 1000):
                while len(reads := await page.evaluate("window.installationFixture.reads")) < len(expected_reads):
                    await asyncio.sleep(0.01)
        except TimeoutError as error:
            raise AssertionError(f"Timed out waiting for installation lookup of {device_id}") from error
        assert reads == expected_reads
        return len(expected_reads) - 1

    async def finish(index, kind):
        await page.evaluate(
            "([index, kind]) => window.installationFixture.finish(index, kind)", [index, kind]
        )

    async def flush_paint():
        await page.evaluate("() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))")

    await expect(toggle).to_have_attribute("aria-expanded", "false")
    assert await page.evaluate("window.installationFixture.reads") == []
    await toggle.click()
    await generation.fill("1")
    await finish(await read("device-01"), "active")
    for label in (
        "활성 등록", "설치본 교체", "불일치", "보고 정지", "사업장 보고 수집 장애",
        "조회 기준 시각보다 늦습니다", "작업을 보류", "재개 절차", "수집 복구", "분실·폐기 여부",
    ):
        await expect(result).to_contain_text(label)
    await expect(result.locator("time[datetime='2026-12-30T00:01:00.000Z']")).to_be_visible()
    await expect(result.locator("button, a, input, select, textarea")).to_have_count(0)
    assert await result.evaluate("""element => {
        const bounds = element.getBoundingClientRect();
        const root = document.getElementById("root");
        return innerWidth === 320 && bounds.left >= -1 && bounds.right <= 321 &&
            element.scrollWidth <= element.clientWidth + 1 &&
            root.scrollWidth <= root.clientWidth + 1;
    }"""), "Installation evidence overflows at 320px"

    await generation.fill("2")
    await expect(result).to_have_count(0)
    await finish(await read("device-01"), "active")
    await expect(result.get_by_text("일치", exact=True)).to_be_visible()
    await expect(result).not_to_contain_text("불일치")

    await device.fill("device-02")
    await expect(result).to_have_count(0)
    stale = await read("device-02")
    newest = await read("device-03")
    assert await page.evaluate("index => window.installationFixture.aborted(index)", stale)
    await finish(newest, "missing")
    await expect(result).to_contain_text("확인 가능한 기록 없음")
    await expect(result).to_contain_text("비교 불가")
    await finish(stale, "stale")
    await flush_paint()
    await expect(result).to_contain_text("device-03")
    await expect(page.get_by_text("stale-fixture-name", exact=True)).to_have_count(0)

    await finish(await read("device-04"), "planned")
    await expect(result).to_contain_text("설치 예정")
    await expect(result).to_contain_text("등록 진행 상황")
    await finish(await read("device-05"), "retired")
    await expect(result).to_contain_text("퇴역 시각")
    await expect(result).to_contain_text("퇴역 사유")
    await expect(result).not_to_contain_text("표시 이름")
    for kind in ("foreign", "wrongId"):
        await finish(await read("device-06"), kind)
        await expect(page.get_by_text("설치본 기록을 불러오지 못했습니다.", exact=False)).to_be_visible()
        await expect(result).to_have_count(0)
        await expect(page.locator("body")).not_to_contain_text("fixture-name")

    stale = await read("device-07")
    await page.evaluate("window.installationFixture.replaceAccount()")
    await expect(page.locator(".rete-ms-context")).to_contain_text("교체 계정 관리자")
    await expect(toggle).to_have_attribute("aria-expanded", "false")
    assert await page.evaluate("index => window.installationFixture.aborted(index)", stale)
    await finish(stale, "stale")
    await flush_paint()
    await expect(result).to_have_count(0)
    await expect(page.get_by_text("stale-fixture-name", exact=True)).to_have_count(0)
    await toggle.click()
    await expect(device).to_have_value("")
    await expect(generation).to_have_value("")
    await expect(result).to_have_count(0)
    await finish(await read("device-08", "scope-2"), "nextActive")
    await expect(result).to_contain_text("device-08")
    await expect(result).to_contain_text("fixture-site-2")
    await expect(result).to_contain_text("Replacement account asset")
    await expect(page.get_by_text("stale-fixture-name", exact=True)).to_have_count(0)
    assert await page.evaluate("window.installationFixture.unexpected") == []
    assert not failures, failures


async def run():
    with TemporaryDirectory(prefix="rete-installation-review-") as directory:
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
    print("PASS: 320px management lookup, registry evidence, and stale/scope isolation")
