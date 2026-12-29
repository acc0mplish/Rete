"""Bilingual synthetic editor assertions used by check_screen_ocr.py."""
LABELS = {
    "en": ("Recognized text", "Find text", "Next match", "Previous match", "Copy text",
           "Working…", "Clipboard approval or a local clipboard writer is unavailable.",
           "Text copied.", "No matches", "Left", "Cancel", "OCR cancelled."),
    "ko": ("인식된 텍스트", "텍스트 찾기", "다음 일치 항목", "이전 일치 항목", "텍스트 복사",
           "처리 중…", "클립보드 승인 또는 로컬 클립보드 쓰기 기능이 없습니다.",
           "텍스트를 복사했습니다.", "일치하는 항목 없음", "왼쪽", "취소", "문자 인식을 취소했습니다."),
}


async def exercise_editor(page, panel, expect, lang):
    result, find, next_match, previous, copy, working, denied, copied, no_matches, left, cancel, cancelled = LABELS[lang]
    editor = panel.get_by_role("textbox", name=result, exact=True)
    query = panel.get_by_role("textbox", name=find, exact=True)
    next_button = panel.get_by_role("button", name=next_match)
    previous_button = panel.get_by_role("button", name=previous)
    copy_button = panel.get_by_role("button", name=copy)
    status = panel.get_by_role("status")
    count = (await page.evaluate("screenOcrFixture.inspect()"))["copies"]
    token = "sample" if lang == "en" else "표본"
    edited = f"{token}\n{token}"
    await expect(editor).to_be_editable()
    assert await editor.get_attribute("maxlength") == "32768"
    assert await query.get_attribute("maxlength") == "256"
    await editor.fill("")
    await expect(editor).to_be_editable()
    await expect(copy_button).to_be_disabled()
    await editor.fill(edited)
    await query.fill("absent")
    await expect(next_button).to_be_disabled()
    await expect(previous_button).to_be_disabled()
    await expect(panel.get_by_text(no_matches, exact=True)).to_be_visible()
    await query.fill(token)
    await query.press("Enter")
    assert await editor.evaluate("el => [el.selectionStart, el.selectionEnd]") == [0, len(token)]
    await previous_button.click()
    assert await editor.evaluate("el => [el.selectionStart, el.selectionEnd]") == [
        len(token) + 1, len(edited),
    ]
    await next_button.click()
    assert await editor.evaluate("el => [el.selectionStart, el.selectionEnd]") == [0, len(token)]
    for action in ("copy", "cut", "dragstart"):
        blocked = await editor.evaluate("""(el, type) =>
            !el.dispatchEvent(new Event(type, { bubbles: true, cancelable: true }))""", action)
        assert blocked
    await expect(editor).to_have_value(edited)
    assert await page.evaluate("innerWidth === 320 && document.documentElement.scrollWidth <= innerWidth")
    assert (await page.evaluate("screenOcrFixture.inspect()"))["copies"] == count

    await page.evaluate("screenOcrFixture.holdCopy()")
    await copy_button.click()
    await expect(status).to_have_text(working)
    await expect(editor).to_have_count(0)
    await expect(query).to_have_count(0)
    await page.evaluate("""() => {
        screenOcrFixture.change('copyPolicy', 'deny', false);
        screenOcrFixture.finishCopy();
    }""")
    await expect(status).to_have_text(denied)
    await expect(editor).to_have_value(edited)
    await expect(query).to_have_value("")
    assert (await page.evaluate("screenOcrFixture.inspect()"))["copies"] == count

    await page.evaluate("""text => {
        screenOcrFixture.expectCopy(text);
        screenOcrFixture.change('copyPolicy', 'allow');
    }""", edited)
    await copy_button.click()
    await expect(status).to_have_text(copied)
    assert (await page.evaluate("screenOcrFixture.inspect()"))["copies"] == count + 1
    audit = (await page.evaluate("screenOcrFixture.inspect()"))["audit"]
    assert all(set(event) == {"action", "decision", "outcome"} for event in audit)

    if lang == "ko":
        await query.fill(token)
        region_left = panel.get_by_role("textbox", name=left, exact=True)
        await region_left.fill("3")
        await expect(editor).to_have_count(0)
        await expect(query).to_have_count(0)
        await panel.get_by_role("button", name="영역 인식").click()
        await expect(editor).to_have_value("<b>Rete synthetic</b>")
        await query.fill(token)
        await page.evaluate("screenOcrFixture.holdCopy()")
        await copy_button.click()
        await expect(status).to_have_text(working)
        await panel.get_by_role("button", name=cancel).click()
        await page.evaluate("screenOcrFixture.finishCopy()")
        await expect(status).to_have_text(cancelled)
        await expect(editor).to_have_count(0)
        await expect(query).to_have_count(0)
        assert (await page.evaluate("screenOcrFixture.inspect()"))["copies"] == count + 1
