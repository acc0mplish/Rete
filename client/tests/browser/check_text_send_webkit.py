"""Check opt-in text actions with real WebKit pointer input on loopback."""

import asyncio
import os
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

from check_text_send import CLIENT, SERVER


async def exercise(page, origin, korean):
    title = "텍스트 입력" if korean else "Type text"
    toggle = page.get_by_role("button", name=title, exact=True)
    dialog = page.get_by_role("dialog", name=title)
    field = dialog.get_by_role("textbox")
    send = dialog.get_by_role("button", name="원격 데스크톱에 입력" if korean else "Type on remote desktop")
    cancel = dialog.get_by_role("button", name="닫기" if korean else "Close")
    text = "봄과 가을" if korean else "Spring and autumn"

    async def draft():
        await toggle.click()
        await expect(field).to_have_value("")
        await expect(field).to_be_focused()
        await page.keyboard.insert_text(text)
        await expect(send).to_be_enabled()
        assert await page.evaluate("fixture.drain()") == []

    await page.goto(f"{origin}/enabled/")
    await draft()
    await send.click()
    await expect(dialog).to_have_count(0)
    assert await page.evaluate("fixture.drain()") == [{"type": "text", "text": text}]

    await draft()
    await cancel.hover()
    await page.mouse.down()
    try:
        await expect(field).to_be_focused()
        await expect(field).to_have_value(text)
    finally:
        await page.mouse.up()
    await expect(dialog).to_have_count(0)
    assert await page.evaluate("fixture.drain()") == []

    await draft()
    await page.mouse.click(5, 740)
    await expect(dialog).to_have_count(0)
    assert await page.evaluate("fixture.drain()") == []


async def run():
    with TemporaryDirectory(prefix="rete-text-send-webkit-") as directory:
        env = {key: directory for key in ("HOME", "USERPROFILE", "TMPDIR")}
        env["PATH"] = os.environ.get("PATH", os.defpath)
        server = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", SERVER, directory,
            cwd=CLIENT, env=env, stdout=asyncio.subprocess.PIPE,
        )
        try:
            port = int(await asyncio.wait_for(server.stdout.readline(), 60))
            origin = f"http://127.0.0.1:{port}"
            allowed = {f"{origin}/enabled/{path}" for path in ("", "fixture.css", "fixture.js")}
            unexpected = []

            async def route(handler):
                request = handler.request
                if request.method == "GET" and request.url in allowed:
                    await handler.continue_()
                else:
                    unexpected.append("Unexpected HTTP request")
                    await handler.abort()

            async def reject_socket(socket):
                unexpected.append("Unexpected WebSocket")
                await socket.close()

            async with async_playwright() as playwright:
                browser = await playwright.webkit.launch(env=env)
                try:
                    for locale in ("en-US", "ko-KR"):
                        context = await browser.new_context(
                            locale=locale, service_workers="block", viewport={"width": 1280, "height": 760},
                        )
                        await context.route("**/*", route)
                        await context.route_web_socket("**/*", reject_socket)
                        page = await context.new_page()
                        page.on("pageerror", lambda error: unexpected.append(str(error)))
                        page.set_default_timeout(5000)
                        await exercise(page, origin, locale == "ko-KR")
                        await context.close()
                        assert not unexpected, unexpected
                finally:
                    await browser.close()
        finally:
            if server.returncode is None:
                server.kill()
            await server.wait()


if __name__ == "__main__":
    asyncio.run(run())
