"""Check asset lookup submission with synthetic IME events on the setup.py fixture."""

from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import Page, expect

from check import API, DEVICES, require


def check_asset_lookup_ime(page: Page) -> None:
    """Use an isolated setup.py page already signed in as u1 on the organization tab."""
    device_id = "pc1"
    toggle = page.get_by_test_id("asset-lookup-toggle")
    asset_id = page.get_by_test_id("asset-lookup-id")
    result = page.get_by_test_id("asset-lookup-result")
    original_viewport = page.viewport_size
    origin = urlsplit(page.url)
    requests = []

    def is_lookup(request):
        url = urlsplit(request.url)
        return (
            (url.scheme, url.netloc) == (origin.scheme, origin.netloc)
            and url.path == API + "/asset-lookup"
        )

    def record(request):
        if is_lookup(request):
            query = parse_qs(urlsplit(request.url).query, keep_blank_values=True)
            requests.append((request.method, query))

    def render_turn():
        page.evaluate(
            "() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))"
        )

    def expect_blocked(phase):
        render_turn()
        require(not requests, f"{phase} triggered an asset lookup")
        expect(result).to_have_count(0)
        expect(asset_id).to_have_value(device_id)

    page.on("request", record)
    try:
        page.set_viewport_size({"width": 320, "height": 844})
        expect(toggle).to_be_visible()
        if toggle.get_attribute("aria-expanded") == "false":
            toggle.click()
        expect(asset_id).to_be_visible()
        expect(asset_id).to_have_value("")
        expect(page.get_by_test_id("asset-lookup-generation")).to_have_value("")
        expect(result).to_have_count(0)
        expect(page.get_by_test_id("asset-lookup-read")).to_be_enabled()
        asset_id.fill(device_id)
        require(asset_id.evaluate("input => input.form.checkValidity()"), "Asset lookup form is invalid")
        asset_id.dispatch_event("compositionstart", {"bubbles": True})
        asset_id.dispatch_event("keydown", {
            "key": "Enter", "code": "Enter", "bubbles": True, "cancelable": True, "isComposing": True,
        })
        # Synthetic keydown has no implicit submit, so exercise the form's submit handler explicitly.
        asset_id.evaluate("input => input.form.requestSubmit()")
        expect_blocked("Enter during composition")

        asset_id.dispatch_event("compositionend", {"bubbles": True, "data": device_id})
        asset_id.evaluate("input => input.form.requestSubmit()")
        expect_blocked("Trailing submit after compositionend before Enter keyup")
        asset_id.dispatch_event("keyup", {"key": "Enter", "code": "Enter", "bubbles": True})

        with page.expect_response(lambda response: is_lookup(response.request)) as pending:
            asset_id.press("Enter")
        response = pending.value
        require(response.status == 200, f"Asset lookup HTTP {response.status}")
        body = response.json()
        record_data = body.get("record")
        require(
            body.get("id") == device_id and record_data is not None
            and record_data.get("kind") == "active" and record_data.get("name") == DEVICES[device_id],
            "Asset lookup did not return the active synthetic pc1 record",
        )
        expect(result.get_by_text(device_id, exact=True)).to_be_visible()
        expect(result.get_by_text(DEVICES[device_id], exact=True)).to_be_visible()
        render_turn()
        require(
            requests == [("GET", {"device": [device_id]})],
            "Plain Enter must make exactly one GET for pc1",
        )
        require(result.evaluate("""result => {
            const root = document.documentElement;
            const {left, right} = result.getBoundingClientRect();
            return innerWidth === 320 && root.scrollWidth <= root.clientWidth
                && document.body.scrollWidth <= root.clientWidth && result.scrollWidth <= result.clientWidth
                && left >= 0 && right <= root.clientWidth;
        }"""), "Asset lookup result overflows at 320px")
    finally:
        page.remove_listener("request", record)
        if original_viewport is not None:
            page.set_viewport_size(original_viewport)
