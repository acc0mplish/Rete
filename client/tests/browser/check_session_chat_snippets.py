"""Exercise the controlled snippets composer with synthetic chat in Chrome."""

import argparse
import asyncio

from check_session_chat import bundle, open_fixture

SNIPPET = "Hello from a local snippet"
PICKER = "Insert local snippet"


async def exercise(context, assets, expect, *, profile_off):
    page, check_activity = await open_fixture(context, assets)
    host = page.get_by_role("region", name="Session chat", exact=True)
    controller = page.get_by_role("region", name="세션 채팅", exact=True)
    picker = host.get_by_role("button", name=PICKER, exact=True)
    send = host.get_by_role("button", name="Send", exact=True)
    chat_draft = host.get_by_label("Chat draft", exact=True)
    plain_draft = host.get_by_label("Message", exact=True)

    await expect(plain_draft).to_be_visible()
    await expect(picker).to_have_count(0)
    await page.evaluate("""() => {
        window.sessionChatSnippets.seed();
        window.sessionChatSnippets.consent(true);
    }""")

    if profile_off:
        await expect(chat_draft).to_have_count(0)
        await expect(picker).to_have_count(0)
        await plain_draft.fill("Plain profile message")
        await send.click()
        await expect(controller.get_by_text("Plain profile message", exact=True)).to_be_visible()
        await check_activity()
        return

    await expect(send).to_be_disabled()
    await chat_draft.fill(" " * 3)
    await expect(send).to_be_disabled()
    await chat_draft.fill("x" * 1025)
    await expect(chat_draft).to_have_value(" " * 3)
    await chat_draft.fill("x" * 1023 + "😀")
    await expect(chat_draft).to_have_value(" " * 3)
    await expect(send).to_be_disabled()
    await chat_draft.fill("Before after")
    await chat_draft.evaluate("(field) => field.setSelectionRange(7, 12)")
    await picker.click()
    search = host.get_by_role("searchbox", name="Search snippets")
    secret = host.get_by_role("button", name="password=synthetic-fixture-secret", exact=True)
    await search.fill("synthetic-fixture-secret")
    await expect(host.get_by_text("No matching snippets.", exact=True)).to_be_visible()
    await expect(secret).to_have_count(0)
    await search.fill("")
    await search.press("Enter")
    await host.get_by_role("button", name=SNIPPET, exact=True).click()

    message = "Before " + SNIPPET
    await expect(chat_draft).to_have_value(message)
    await expect(chat_draft).to_be_focused()
    await expect(controller.get_by_role("log").get_by_role("listitem")).to_have_count(0)
    assert all(counts["sent"] == 0 and counts["received"] == 0
               for counts in await page.evaluate("window.sessionChatSnippets.audit()"))
    await send.click()
    await expect(chat_draft).to_have_value("")
    await expect(controller.get_by_text(message, exact=True)).to_be_visible()
    await controller.get_by_label("Chat draft", exact=True).fill("Reply")
    await controller.get_by_role("button", name="보내기", exact=True).click()
    await expect(host.get_by_text("Reply", exact=True)).to_be_visible()

    long_snippet = host.get_by_role("button", name="S" * 100, exact=True)
    before = await page.evaluate("window.sessionChatSnippets.audit()")
    original = "x" * 998 + "😀"
    await chat_draft.fill(original)
    await chat_draft.evaluate("(field) => field.setSelectionRange(0, 0)")
    await picker.click()
    await long_snippet.click()
    await expect(chat_draft).to_have_value(original)
    await expect(chat_draft).to_be_focused()
    selection = "(field) => [field.selectionStart, field.selectionEnd]"
    assert await chat_draft.evaluate(selection) == [0, 0]
    assert await chat_draft.evaluate("""field => {
        field.setSelectionRange(2, 5);
        const clipboardData = new DataTransfer();
        clipboardData.setData("text/plain", "P".repeat(100));
        return !field.dispatchEvent(new ClipboardEvent("paste", {
            bubbles: true, cancelable: true, clipboardData,
        }));
    }""")
    await expect(chat_draft).to_have_value(original)
    assert await chat_draft.evaluate(selection) == [2, 5]
    assert await page.evaluate("window.sessionChatSnippets.audit()") == before
    await send.click()
    await expect(controller.get_by_text(original, exact=True)).to_be_visible()

    await chat_draft.fill("A😀B")
    await chat_draft.evaluate("(field) => field.setSelectionRange(2, 2)")
    await picker.click()
    await long_snippet.click()
    await expect(chat_draft).to_have_value("A😀B")
    assert await chat_draft.evaluate(selection) == [2, 2]
    await chat_draft.fill("x" * 922 + "😀")
    await chat_draft.evaluate("(field) => field.setSelectionRange(0, 0)")
    await picker.click()
    await long_snippet.click()
    exact = "S" * 100 + "x" * 922 + "😀"
    await expect(chat_draft).to_have_value(exact)
    assert await chat_draft.evaluate(selection) == [100, 100]
    await send.click()
    await expect(controller.get_by_text(exact, exact=True)).to_be_visible()

    await picker.click()
    await search.fill("local snippet")
    await host.get_by_role("button", name=SNIPPET, exact=True).click()
    await picker.click()
    await page.evaluate("window.sessionChatSnippets.consent(false)")
    await expect(picker).to_have_count(0)
    await expect(plain_draft).to_have_value("")
    await expect(send).to_be_disabled()
    await page.evaluate("window.sessionChatSnippets.consent(true)")
    await expect(chat_draft).to_have_value("")
    await expect(search).to_have_count(0)

    await chat_draft.fill("Discard on replacement")
    await picker.click()
    await page.evaluate("window.sessionChatSnippets.replacePair()")
    await expect(chat_draft).to_have_value("")
    await expect(search).to_have_count(0)
    await expect(send).to_be_disabled()

    await chat_draft.fill("Clear history on policy revocation")
    await send.click()
    await expect(controller.get_by_text("Clear history on policy revocation", exact=True)).to_be_visible()
    await chat_draft.fill("Discard on policy revocation")
    await picker.click()
    await page.evaluate("window.sessionChatSnippets.setPolicy(false)")
    await expect(host.get_by_role("status")).to_have_text("Chat is unavailable.")
    await expect(controller.get_by_role("status")).to_have_text("채팅을 사용할 수 없습니다.")
    await page.evaluate("window.sessionChatSnippets.setPolicy(true)")
    await expect(chat_draft).to_have_value("")
    await expect(search).to_have_count(0)
    await expect(host.get_by_text("No messages yet.", exact=True)).to_be_visible()

    await chat_draft.fill("Discard on clear")
    await picker.click()
    await host.get_by_role("button", name="Clear chat").click()
    await expect(chat_draft).to_have_value("")
    await expect(search).to_have_count(0)

    await check_activity()


async def run(also_profile_off):
    from playwright.async_api import async_playwright, expect

    profiles = ("full", "agent") if also_profile_off else ("full",)
    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch(channel="chrome", args=[
            "--disable-background-networking", "--disable-component-update",
            "--disable-sync", "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND",
            "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
        ])
        try:
            for profile in profiles:
                assets = await bundle("session-chat-snippets.js", "1", profile)
                context = await browser.new_context(service_workers="block", locale="en-US")
                try:
                    context.set_default_timeout(5000)
                    await exercise(context, assets, expect, profile_off=profile == "agent")
                finally:
                    await context.close()
        finally:
            await browser.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--also-profile-off", action="store_true")
    asyncio.run(run(parser.parse_args().also_profile_off))
