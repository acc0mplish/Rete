"""Synthetic denial and recovery scenarios for the permission recheck fixture."""

from playwright.async_api import expect


async def exercise_denial(
    page, lang, start_check, finish, assert_calls, *, view_pass, view_unknown, failed,
):
    check = page.get_by_test_id("mac-permission-check")
    viewing = page.get_by_test_id("mac-permission-viewing-readiness")
    result = page.get_by_test_id("mac-permission-result")
    delta = page.get_by_test_id("mac-permission-delta-screen")
    denial = page.get_by_test_id("mac-screen-denial")
    status = page.get_by_role("status")
    denial_copy, unknown_delta, passed_delta = {
        "en": ("Screen capture was denied", "Current check: unconfirmed", "Current check: passed"),
        "ko": ("화면 캡처가 거부", "이번 점검은 미확인", "이번 점검은 통과"),
    }[lang]
    unknown = {"screen": False, "input": True}
    denied = {**unknown, "screenDenied": True}
    recovered = {**unknown, "screen": True}

    async def recheck(value, key="Enter"):
        async def press():
            await check.focus()
            await check.press(key)

        await start_check(press)
        await expect(denial).to_have_count(0)
        await finish(value=value)
        await assert_calls()

    async def expect_denial():
        await expect(viewing).not_to_have_text(view_unknown)
        await expect(viewing).not_to_have_text(view_pass)
        await expect(status.get_by_test_id("mac-screen-denial")).to_contain_text(denial_copy)
        await expect(denial).to_have_count(1)

    await recheck(unknown)
    await expect(viewing).to_have_text(view_unknown)
    await expect(denial).to_have_count(0)

    await recheck(denied, key="Space")
    await expect_denial()
    await expect(delta).to_be_visible()
    denied_delta = await delta.inner_text()
    assert denied_delta.strip()

    await recheck(unknown)
    await expect(viewing).to_have_text(view_unknown)
    await expect(denial).to_have_count(0)
    await expect(delta).to_contain_text(unknown_delta)
    await expect(delta).not_to_have_text(denied_delta)

    await recheck(denied)
    await expect_denial()
    # The mock supplies the ordinary response expected after a valid frame.
    await recheck(recovered)
    await expect(viewing).to_have_text(view_pass)
    await expect(denial).to_have_count(0)
    await expect(delta).to_contain_text(passed_delta)

    await recheck(denied)
    await expect_denial()
    await recheck({**recovered, "screenDenied": True})
    await expect(status).to_contain_text(failed)
    await expect(viewing).to_have_text(view_unknown)
    await expect(denial).to_have_count(0)
    await expect(result).to_have_count(0)
    await assert_calls()
