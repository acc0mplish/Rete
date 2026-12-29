"""Check PRD-354 enrollment hold on an already signed-in admin page."""

import re
from urllib.parse import urlsplit

HOLD_PATH = "/api/management/enrollment-hold"
REVISION = re.compile(r"[0-9a-f]{64}")
ACTIVE = "등록 가능"
PAUSED = "정지 중"


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def is_hold(request, method):
    return request.method == method and urlsplit(request.url).path == HOLD_PATH


def read_state(response, message):
    try:
        body = response.json()
    except Exception:
        raise RuntimeError(message) from None
    require(isinstance(body, dict), message)
    revision = body.get("revision")
    paused = body.get("paused")
    require(isinstance(revision, str) and REVISION.fullmatch(revision) is not None
            and isinstance(paused, bool), message)
    return revision, paused


def check_post_body(request, action, revision):
    try:
        body = request.post_data_json
    except Exception:
        raise RuntimeError("Enrollment hold POST body is not JSON") from None
    require(isinstance(body, dict) and set(body) == {"action", "revision"}
            and body["action"] == action and body["revision"] == revision
            and REVISION.fullmatch(revision) is not None,
            "Enrollment hold POST body must contain only the matching action and revision")


def check_state(panel, expect, expected):
    state = panel.get_by_test_id("hold-state")
    expect(state).to_be_visible()
    expect(state).to_contain_text(expected)


def check_fit(panel):
    fits = panel.evaluate("""panel => {
        const root = document.documentElement;
        const bounds = panel.getBoundingClientRect();
        const tolerance = 1;
        return window.innerWidth === 320
            && bounds.left >= -tolerance && bounds.right <= root.clientWidth + tolerance
            && panel.scrollWidth <= panel.clientWidth + tolerance;
    }""")
    require(fits, "Enrollment hold panel overflows horizontally at 320px")


def load_state(page, panel, expect, posts, paused):
    before = len(posts)
    with page.expect_response(lambda response: is_hold(response.request, "GET")) as pending:
        panel.get_by_test_id("hold-load").press("Enter")
    response = pending.value
    require(response.status == 200, "Enrollment hold load failed")
    revision, actual = read_state(response, "Enrollment hold load response is invalid")
    require(actual is paused, "Enrollment hold loaded an unexpected state")
    check_state(panel, expect, PAUSED if paused else ACTIVE)
    require(len(posts) == before, "Loading enrollment hold sent a POST")
    return revision


def open_confirmation(panel, expect, action):
    button = panel.get_by_test_id("hold-" + action)
    expect(button).to_be_visible()
    button.press("Enter")
    confirm = panel.get_by_test_id("hold-confirm")
    cancel = panel.get_by_test_id("hold-cancel")
    expect(confirm).to_be_visible()
    expect(cancel).to_be_visible()
    return confirm, cancel


def cancel_confirmation(panel, expect, action, confirm, cancel, posts, count):
    cancel.press("Enter")
    expect(confirm).to_be_hidden()
    expect(cancel).to_be_hidden()
    expect(panel.get_by_test_id("hold-" + action)).to_be_visible()
    require(len(posts) == count, "Cancelling enrollment hold sent a POST")


def submit_confirmation(page, confirm, action, revision, posts, count):
    with page.expect_response(lambda response: is_hold(response.request, "POST")) as pending:
        confirm.press("Enter")
    response = pending.value
    require(response.status == 200, "Enrollment hold " + action + " POST failed")
    check_post_body(response.request, action, revision)
    require(len(posts) == count + 1,
            "Enrollment hold " + action + " did not send exactly one POST")
    new_revision, paused = read_state(
        response, "Enrollment hold " + action + " response is invalid")
    require(paused is (action == "pause"), "Enrollment hold POST returned the wrong state")
    require(new_revision != revision, "Enrollment hold POST did not rotate revision")
    return new_revision


def check_enrollment_hold(page):
    """Exercise pause, cancel, resume and 320px layout in the hold panel."""
    from playwright.sync_api import expect
    original = page.viewport_size
    require(original is not None, "Enrollment hold check requires an explicit viewport")
    posts = []

    def record(request):
        if is_hold(request, "POST"):
            posts.append(request)

    page.on("request", record)
    try:
        page.set_viewport_size({"width": 320, "height": original["height"]})
        panel = page.get_by_test_id("enrollment-hold")
        expect(panel).to_be_visible()
        panel.scroll_into_view_if_needed()
        active_revision = load_state(page, panel, expect, posts, False)
        check_fit(panel)
        confirm, cancel = open_confirmation(panel, expect, "pause")
        require(not posts, "Opening pause confirmation sent a POST")
        check_fit(panel)
        cancel_confirmation(panel, expect, "pause", confirm, cancel, posts, 0)
        check_state(panel, expect, ACTIVE)
        check_fit(panel)
        confirm, cancel = open_confirmation(panel, expect, "pause")
        check_fit(panel)
        paused_revision = submit_confirmation(
            page, confirm, "pause", active_revision, posts, 0)
        expect(confirm).to_be_hidden()
        expect(cancel).to_be_hidden()
        expect(panel.get_by_test_id("hold-resume")).to_be_visible()
        check_state(panel, expect, PAUSED)
        require(len(posts) == 1, "Pause enrollment hold sent duplicate POSTs")
        check_fit(panel)
        confirm, cancel = open_confirmation(panel, expect, "resume")
        require(len(posts) == 1, "Opening resume confirmation sent a POST")
        check_fit(panel)
        cancel_confirmation(panel, expect, "resume", confirm, cancel, posts, 1)
        check_state(panel, expect, PAUSED)
        check_fit(panel)
        confirm, cancel = open_confirmation(panel, expect, "resume")
        check_fit(panel)
        resumed_revision = submit_confirmation(
            page, confirm, "resume", paused_revision, posts, 1)
        expect(confirm).to_be_hidden()
        expect(cancel).to_be_hidden()
        expect(panel.get_by_test_id("hold-pause")).to_be_visible()
        check_state(panel, expect, ACTIVE)
        require(len(posts) == 2, "Resume enrollment hold sent duplicate POSTs")
        check_fit(panel)
        final_revision = load_state(page, panel, expect, posts, False)
        require(final_revision == resumed_revision,
                "Reload after resume reported a different revision")
        check_fit(panel)
    finally:
        page.remove_listener("request", record)
        page.set_viewport_size(original)
