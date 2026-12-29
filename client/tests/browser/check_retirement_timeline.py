"""Check the real installation review in isolated Korean and English fixtures."""

import asyncio
import os
from contextlib import suppress
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

from check_trust_expiry import CLIENT, TIMEOUT_MS, VITE_SERVER

SERVER = VITE_SERVER.replace("trust-expiry.js", "retirement-timeline.js").replace(
    "Missing trust rollout fixture bundle", "Missing retirement timeline fixture bundle"
)

LABELS = {
    "ko": {
        "pending": "현장 확인 대기 중입니다.",
        "history": ["회수 대기", "분실 기록", "관리 정지"],
        "retirement": ["퇴역 기록", "제거 기록"],
        "registry": "등록부 퇴역",
        "unknown": "확인된 상태 이력 없음",
        "limits": "현재 실물 상태와 접근 가능 여부는 미확인입니다.",
    },
    "en": {
        "pending": "Awaiting on-site verification.",
        "history": ["Pending recovery", "Reported lost", "Management paused"],
        "retirement": ["Retirement recorded", "Removal recorded"],
        "registry": "Registry retirement",
        "unknown": "No confirmed status history",
        "limits": "Current physical condition and access availability are unknown.",
    },
}


async def exercise(context, origin, language):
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
    await page.goto(origin + "/")
    await page.wait_for_function("typeof window.showRetirementFixture === 'function'")
    result = page.get_by_test_id("asset-lookup-result")
    timeline = result.get_by_test_id("retirement-timeline")
    labels = LABELS[language]

    async def show(scenario):
        await page.evaluate("([lang, key]) => window.showRetirementFixture(lang, key)", [language, scenario])
        await page.evaluate("() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))")

    await show("pending")
    await expect(timeline).to_have_attribute("lang", language)
    await expect(timeline.get_by_role("listitem")).to_have_text(labels["history"])
    await expect(timeline).to_contain_text(labels["pending"])
    await expect(timeline).to_contain_text(labels["limits"])
    await expect(result).to_contain_text("보고 정지")
    await expect(result.locator("button, a, input, select, textarea")).to_have_count(0)
    for section in (result, timeline):
        assert await section.evaluate("""element => {
            const bounds = element.getBoundingClientRect();
            const root = document.getElementById("root");
            return innerWidth === 320 && bounds.left >= -1 && bounds.right <= 321 &&
                element.scrollWidth <= element.clientWidth + 1 &&
                root.scrollWidth <= root.clientWidth + 1;
        }"""), f"{language} fixture overflows at 320px"

    await show("retired")
    await expect(timeline.get_by_role("listitem")).to_have_text(labels["retirement"] + labels["history"])
    await expect(timeline).not_to_contain_text(labels["pending"])
    await expect(timeline).not_to_contain_text("00000000-0000")
    for scenario in ("stale", "foreign", "invalid"):
        await show(scenario)
        await expect(timeline).to_contain_text(labels["unknown"])
        await expect(timeline.get_by_role("listitem")).to_have_count(0)
        await expect(timeline).not_to_contain_text(labels["pending"])
    for scenario in ("absent", "active"):
        await show(scenario)
        await expect(timeline).to_have_count(0)
        await expect(result).to_contain_text("새 작업 허용 여부는 이 조회에서 확인할 수 없습니다.")
    await show("registry")
    await expect(timeline.get_by_text(labels["registry"], exact=True)).to_be_visible()
    await expect(timeline.locator("time")).to_have_attribute("datetime", "2026-12-30T00:00:00.000Z")
    await expect(timeline).to_contain_text(labels["limits"])
    await expect(timeline.get_by_role("listitem")).to_have_count(1)
    assert not failures, failures


async def run():
    with TemporaryDirectory(prefix="rete-retirement-timeline-") as directory:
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
                    for language, locale in (("ko", "ko-KR"), ("en", "en-US")):
                        context = await browser.new_context(
                            locale=locale, service_workers="block", reduced_motion="reduce",
                            viewport={"width": 320, "height": 800},
                        )
                        try:
                            await asyncio.wait_for(exercise(context, f"http://127.0.0.1:{port}", language), 45)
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
    print("PASS: Korean and English 320px installation history with isolated evidence")
