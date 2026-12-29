"""Check codec profile capture and comparison in isolated Chrome."""

import asyncio

import check_color_mode as chrome


async def check(browser, origin, expect):
    context = await browser.new_context(viewport={"width": 320, "height": 740}, service_workers="block")

    async def route_http(route):
        url = chrome.urlsplit(route.request.url)
        if f"{url.scheme}://{url.netloc}" != origin:
            await route.abort()
        elif url.path == "/" and route.request.is_navigation_request():
            await route.fulfill(
                content_type="text/html",
                headers={"Content-Security-Policy": "connect-src 'none'"},
                body='<!doctype html><meta charset="utf-8"><body></body>',
            )
        else:
            await route.continue_()

    async def close_socket(socket):
        await socket.close()

    try:
        context.set_default_timeout(chrome.STEP_TIMEOUT_MS)
        await context.route("**/*", route_http)
        await context.route_web_socket("**/*", close_socket)
        page = await context.new_page()
        await page.goto(origin)
        await page.evaluate("async () => { window.fixture = await import('/tests/browser/codec-compatibility.js'); }")
        diagnostics = page.get_by_test_id("quality-diagnostics")
        comparison = page.get_by_test_id("codec-compatibility")
        profile_a = page.get_by_test_id("codec-profile-A")
        profile_b = page.get_by_test_id("codec-profile-B")

        async def render(lang, slot, title):
            await page.evaluate("([lang, slot]) => window.fixture.render(lang, slot)", [lang, slot])
            if await diagnostics.get_attribute("open") is None:
                await diagnostics.locator("summary").click()
            toggle = comparison.get_by_role("button", name=title)
            if await toggle.get_attribute("aria-expanded") == "false":
                await toggle.click()

        await render("en", "A", "Compare codec profiles")
        await expect(diagnostics.locator("dd").first).to_have_text("AV1")
        await comparison.get_by_role("button", name="Capture A").click()
        await expect(profile_a.locator("dd").nth(0)).to_have_text("AV1")
        await expect(profile_a.locator("dd").nth(1)).to_have_text("H.265 / HEVC")
        await expect(profile_a).to_contain_text("The host does not list the selected encoder.")
        await expect(profile_a).to_contain_text("The host reported a different encoder.")
        await expect(profile_a.locator("dd").nth(2)).to_have_text("H.264")
        await expect(profile_b).to_contain_text("Not captured")

        await render("ko", "B", "코덱 프로필 비교")
        await comparison.get_by_role("button", name="B 캡처").click()
        await expect(profile_a).to_contain_text("호스트 목록에 선택한 인코더가 없습니다.")
        await expect(profile_b).to_contain_text("선택한 코덱을 요청했습니다.")
        await expect(profile_b.get_by_test_id("codec-support-av1").locator("dd").last).to_have_text("미확인")
        assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth")

        await comparison.get_by_role("button", name="캡처 지우기").click()
        for profile in (profile_a, profile_b):
            await expect(profile).to_contain_text("캡처 없음")
    finally:
        await context.close()


if __name__ == "__main__":
    chrome.check = check
    asyncio.run(chrome.run())
    print("PASS: codec captures, fallback, unknown support and narrow layout in English and Korean")
