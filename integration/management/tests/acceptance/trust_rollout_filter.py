"""Check PRD-360 using a coordinator-seeded live management console."""

from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import expect


PATH = "/api/management/trust-rollout"
COUNTS = {
    "target": 21, "previous": 21, "unexpected": 1, "unreported": 2,
    "stale": 0, "suspended": 0, "outage": 0,
}
BASE_FIELDS = {"scopeRevision", "asOf", "revision", "counts", "total", "offset", "items"}


def is_rollout_get(response, origin):
    url = urlsplit(response.url)
    return (
        response.request.method == "GET"
        and (url.scheme, url.netloc) == origin
        and url.path == PATH
    )


def check_response(response, status, offset, expected_rows):
    query = parse_qs(urlsplit(response.url).query, keep_blank_values=True)
    expected_query = {"status": [status]} if status else {}
    if offset or "offset" in query:
        expected_query["offset"] = [str(offset)]
    assert query == expected_query, f"Unexpected rollout query for {status=}, {offset=}"
    assert response.status == 200, f"Rollout GET returned HTTP {response.status}"
    payload = response.json()
    fields = BASE_FIELDS | ({"status", "matched"} if status else set())
    assert set(payload) == fields, "Unexpected rollout response fields"
    assert payload["counts"] == COUNTS and payload["total"] == 45
    assert payload["revision"] is not None and payload["offset"] == offset
    if status:
        assert payload["status"] == status and payload["matched"] == COUNTS[status]
    assert [(item["id"], item["status"]) for item in payload["items"]] == expected_rows
    return payload["asOf"]


def check_page(page, action, status, offset, devices):
    url = urlsplit(page.url)
    with page.expect_response(lambda response: is_rollout_get(response, (url.scheme, url.netloc))) as pending:
        action()
    expected_rows = [(f"pc{number:02d}", status or "target") for number in devices]
    as_of = check_response(pending.value, status, offset, expected_rows)
    panel = page.get_by_test_id("trust-rollout")
    expect(panel.get_by_role("status").locator("time")).to_have_attribute("datetime", as_of)
    expect(panel.get_by_role("alert")).to_have_count(0)
    rows = panel.get_by_test_id("trust-rollout-row")
    expect(rows).to_have_count(len(expected_rows))
    for index, (device_id, row_status) in enumerate(expected_rows):
        expect(rows.nth(index)).to_have_attribute("data-device-id", device_id)
        expect(rows.nth(index)).to_have_attribute("data-status", row_status)


def check_width(panel):
    assert panel.evaluate("""(panel, filters) => {
        const root = document.documentElement;
        const controls = filters.map(id => panel.querySelector(`[data-testid="${id}"]`));
        return root.clientWidth <= 320 && root.scrollWidth <= root.clientWidth + 1
            && panel.scrollWidth <= panel.clientWidth + 1
            && controls.every(control => {
                const rect = control?.getBoundingClientRect();
                return rect && rect.width > 0 && rect.height > 0
                    && rect.left >= -1 && rect.right <= root.clientWidth + 1;
            });
    }""", [f"trust-rollout-filter-{status}" for status in ("all", *COUNTS)]), (
        "Rollout panel or filter controls overflow at 320px"
    )


def check_trust_rollout_filter(page):
    """Use a freshly logged-in admin page already on the organization tab."""
    toggle = page.get_by_test_id("trust-rollout-toggle")
    panel = page.get_by_test_id("trust-rollout")
    expect(toggle).to_have_attribute("aria-expanded", "false")
    expect(panel).to_be_hidden()

    viewport = page.viewport_size
    assert viewport is not None, "Rollout check requires a resizable Playwright viewport"
    page.set_viewport_size({"width": 320, "height": viewport["height"]})
    try:
        check_page(page, toggle.click, None, 0, range(1, 21))
        check_width(panel)
        check_filtered_navigation(page, panel)
        check_width(panel)
    finally:
        page.set_viewport_size(viewport)


def check_filtered_navigation(page, panel):
    previous = panel.get_by_test_id("trust-rollout-filter-previous")
    next_page = panel.get_by_test_id("trust-rollout-next")
    refresh = panel.get_by_test_id("trust-rollout-refresh")
    stale = panel.get_by_test_id("trust-rollout-filter-stale")
    all_devices = panel.get_by_test_id("trust-rollout-filter-all")

    previous.focus()
    expect(previous).to_be_focused()
    check_page(page, lambda: page.keyboard.press("Enter"), "previous", 0, range(22, 42))
    check_page(page, next_page.click, "previous", 20, (42,))
    expect(next_page).to_be_disabled()
    check_page(page, refresh.click, "previous", 20, (42,))
    check_page(page, stale.click, "stale", 0, ())
    check_page(page, all_devices.click, None, 0, range(1, 21))
    expect(next_page).to_be_enabled()
