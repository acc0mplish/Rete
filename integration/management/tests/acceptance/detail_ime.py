"""Check detail Escape with synthetic keyboard events in a 320px browser."""

from check import DEVICES, require, sign_in
from detail_guard import observe


CASES = (
    ("isComposing Escape", True, 27, False),
    ("keyCode 229 Escape", False, 229, False),
    ("already prevented Escape", False, 27, True),
    ("plain Escape", False, 27, False),
)


class DetailImeFailure(RuntimeError):
    """Only static case and stage labels are safe for CLI output."""


def dispatch_escape(alias, composing, key_code, already_prevented):
    return alias.evaluate("""(input, [isComposing, keyCode, alreadyPrevented]) => {
        const event = new KeyboardEvent("keydown", {
            key: "Escape", code: "Escape", bubbles: true, cancelable: true,
            isComposing, keyCode,
        });
        if (alreadyPrevented) event.preventDefault();
        input.dispatchEvent(event);
        return {
            isComposing: event.isComposing,
            keyCode: event.keyCode,
            defaultPrevented: event.defaultPrevented,
        };
    }""", [composing, key_code, already_prevented])


def check_detail_ime(page, origin, expect):
    from playwright.sync_api import Error

    stage = "320px administrator sign-in"
    failures = []
    try:
        require(page.evaluate("innerWidth") == 320, "Expected a 320px viewport")
        sign_in(page, origin, "u1")

        stage = "read-only detail observation"
        with observe(page):
            opener = page.get_by_test_id("device-row").get_by_role(
                "button", name=f"{DEVICES['pc1']} (pc1) 상세 열기", exact=True,
            )
            detail = page.get_by_role("dialog", name="클라이언트 상세", exact=True)
            alias = detail.get_by_test_id("edit-alias")
            draft = "한글 별칭 초안"
            for label, composing, key_code, already_prevented in CASES:
                stage = f"{label} setup"
                opener.click()
                detail.get_by_test_id("edit-device").click()
                alias.fill(draft)
                expect(alias).to_be_focused()
                expect(alias).to_have_value(draft)

                stage = f"{label} event dispatch"
                event = dispatch_escape(alias, composing, key_code, already_prevented)
                require(event["isComposing"] is composing and event["keyCode"] == key_code,
                        f"{label} event properties mismatch")
                page.evaluate("() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))")

                plain = label == "plain Escape"
                if event["defaultPrevented"] is not (plain or already_prevented):
                    failures.append(f"{label} defaultPrevented mismatch")
                stage = f"{label} post-render assertion"
                try:
                    if plain:
                        expect(detail).to_have_count(0)
                        expect(opener).to_be_focused()
                    else:
                        expect(detail).to_be_visible()
                        expect(alias).to_be_focused()
                        expect(alias).to_have_value(draft)
                except AssertionError:
                    failures.append(stage)

                stage = f"{label} cleanup"
                if not plain and detail.is_visible():
                    detail.get_by_test_id("close-detail").click()
                    expect(detail).to_have_count(0)
            stage = "read-only detail observation"
    except (AssertionError, Error, RuntimeError):
        raise DetailImeFailure(", ".join([*failures, stage])) from None

    if failures:
        raise DetailImeFailure(", ".join(failures))
