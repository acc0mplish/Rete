"""Check synthetic Korean IME search in a fresh 320px administrator page."""

from urllib.parse import parse_qs, urlsplit

from check import API, DEVICES, api, require, sign_in


def is_listing(request):
    return request.method == "GET" and urlsplit(request.url).path == API + "/clients"


def search_query(request):
    return parse_qs(urlsplit(request.url).query, keep_blank_values=True).get("q")


def render_turn(page):
    page.evaluate("() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))")


def change_search(page, action, query):
    with page.expect_response(
        lambda response: is_listing(response.request) and search_query(response.request) == [query]
    ) as pending:
        action()
    response = pending.value
    require(response.status == 200, f"IME search list HTTP {response.status}")
    try:
        payload = response.json()
    except Exception:
        raise AssertionError("Could not read IME search list JSON") from None
    require(isinstance(payload, dict) and isinstance(payload.get("items"), list), "Expected IME search list items")
    page.locator(".rm-list-result").filter(has_not_text="갱신 중").wait_for(state="visible")


def check_search_ime(page, origin, expect):
    page.set_viewport_size({"width": 320, "height": 844})
    sign_in(page, origin, "u1")
    require(api(page, "/me")["principal"]["role"] == "admin", "Expected IME fixture administrator")
    search = page.get_by_test_id("search")
    rows = page.get_by_test_id("device-row")
    summary = page.get_by_test_id("active-filters")
    chip = summary.get_by_test_id("remove-filter-q")
    expect(rows).to_have_count(2)
    expect(search).to_have_value("")
    search.focus()

    committed = "한글" * 45
    observed = []

    def record(request):
        if is_listing(request):
            observed.append(search_query(request))

    page.on("request", record)
    try:
        search.dispatch_event("compositionstart", {"bubbles": True})
        for draft in ("하", "한"):
            search.evaluate("""(input, text) => {
                const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
                setValue.call(input, text);
                input.dispatchEvent(new CompositionEvent("compositionupdate", {bubbles: true, data: text}));
                input.dispatchEvent(new InputEvent("input", {
                    bubbles: true, data: text, inputType: "insertCompositionText", isComposing: true,
                }));
            }""", draft)
            render_turn(page)
            expect(search).to_have_value(draft)
            expect(summary).to_have_count(0)
            require(not observed, "IME draft requested a client list")

        def commit():
            search.evaluate("""(input, text) => {
                const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
                setValue.call(input, text);
                input.dispatchEvent(new CompositionEvent("compositionend", {bubbles: true, data: text}));
            }""", committed)

        change_search(page, commit, committed)
        empty = page.get_by_text("조건에 맞는 클라이언트가 없습니다", exact=True)
        expect(empty).to_be_visible()
        expect(search).to_have_value(committed)
        search.evaluate("""input => input.dispatchEvent(new InputEvent("input", {
            bubbles: true, data: input.value, inputType: "insertText", isComposing: false,
        }))""")
        render_turn(page)
        expect(empty).to_be_visible()
        expect(search).to_have_value(committed)
        expect(search).to_be_focused()
        expect(summary.get_by_role("button")).to_have_count(1)
        expect(chip).to_contain_text(committed)
        require(summary.evaluate("""summary => {
            const root = document.documentElement;
            const {left, right} = summary.querySelector("button").getBoundingClientRect();
            return innerWidth === 320 && root.scrollWidth <= root.clientWidth
                && summary.scrollWidth <= summary.clientWidth
                && left >= 0 && right <= root.clientWidth;
        }"""), "IME search chip overflows at 320px")
        require(observed == [[committed]], "IME composition and final input must request exactly one client list")
    finally:
        page.remove_listener("request", record)

    change_search(page, lambda: chip.press("Space"), "")
    expect(summary).to_have_count(0)
    expect(search).to_have_value("")
    expect(search).to_be_focused()
    expect(rows).to_have_count(2)

    change_search(page, lambda: search.fill(DEVICES["pc1"]), DEVICES["pc1"])
    expect(search).to_have_value(DEVICES["pc1"])
    expect(chip).to_contain_text(DEVICES["pc1"])
    expect(rows).to_have_count(1)
    expect(rows).to_contain_text(DEVICES["pc1"])
