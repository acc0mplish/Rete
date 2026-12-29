"""Verify retired inventory IME submission on the synthetic PRD-20 fixture."""

from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import Page, expect

from check import API, require


def check_retired_ime(page: Page) -> None:
    """Use an authenticated administrator page with the retired filters reset."""
    device_id = "prd20-retired-01"
    query = "RETIRED-01"
    search = page.get_by_test_id("retired-search")
    applied = page.get_by_test_id("retired-applied")
    rows = page.get_by_test_id("retired-row")
    region = page.get_by_role("region", name="퇴역 기기")
    status = region.get_by_role("status")
    original_viewport = page.viewport_size
    origin = urlsplit(page.url)
    requests = []

    def is_retired(request):
        url = urlsplit(request.url)
        return (
            request.method == "GET"
            and (url.scheme, url.netloc) == (origin.scheme, origin.netloc)
            and url.path == API + "/retired"
        )

    def record(request):
        if is_retired(request):
            requests.append(parse_qs(urlsplit(request.url).query, keep_blank_values=True).get("q"))

    def render_turn():
        page.evaluate(
            "() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))"
        )

    def expect_blocked(phase):
        render_turn()
        require(not requests, f"{phase} requested retired inventory")
        expect(applied).to_contain_text("기기 ID 전체")
        expect(status).to_contain_text("총 21대")
        expect(rows).to_have_count(20)
        expect(search).to_have_value(query)

    listener_installed = False
    try:
        page.set_viewport_size({"width": 320, "height": 844})
        expect(search).to_be_visible()
        expect(search).to_have_value("")
        expect(applied).to_contain_text("기기 ID 전체")
        expect(status).to_contain_text("총 21대")
        expect(rows).to_have_count(20)
        expect(page.get_by_test_id("retired-apply")).to_be_enabled()
        page.on("request", record)
        listener_installed = True

        # Use a valid ID fragment so browser validation cannot mask a submit.
        search.fill(query)
        require(search.evaluate("input => input.form.checkValidity()"), "Retired search form is invalid")
        search.dispatch_event("compositionstart", {"bubbles": True})
        search.dispatch_event("keydown", {"key": "Enter", "code": "Enter", "bubbles": True})
        search.evaluate("input => input.form.requestSubmit()")
        expect_blocked("Enter during composition")

        search.dispatch_event("compositionend", {"bubbles": True, "data": query})
        search.evaluate("input => input.form.requestSubmit()")
        expect_blocked("Trailing submit after compositionend before Enter keyup")
        search.dispatch_event("keyup", {"key": "Enter", "code": "Enter", "bubbles": True})

        with page.expect_response(
            lambda response: is_retired(response.request)
            and parse_qs(urlsplit(response.url).query).get("q") == [query]
        ) as pending:
            search.press("Enter")
        response = pending.value
        require(response.status == 200, f"Retired search HTTP {response.status}")
        body = response.json()
        require(
            body["total"] == 1 and [item["id"] for item in body["items"]] == [device_id]
            and body["nextCursor"] is None,
            "Retired search did not return the matching synthetic installation",
        )
        expect(applied).to_contain_text(f"기기 ID {query}")
        expect(status).to_contain_text("총 1대")
        expect(rows).to_have_count(1)
        expect(rows.get_by_text(device_id, exact=True)).to_be_visible()
        render_turn()
        require(requests == [[query]], "Plain Enter must request retired inventory exactly once")
        require(page.evaluate("""() => {
            const root = document.documentElement;
            return innerWidth === 320 && root.scrollWidth <= root.clientWidth
                && document.body.scrollWidth <= root.clientWidth;
        }"""), "Retired inventory overflows at 320px")
    finally:
        if listener_installed:
            page.remove_listener("request", record)
        if original_viewport is not None:
            page.set_viewport_size(original_viewport)
