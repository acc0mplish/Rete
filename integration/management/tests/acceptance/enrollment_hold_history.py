"""Check PRD-358 history on an already signed-in administrator's organization page."""

import re
from urllib.parse import urlsplit

from enrollment_hold import HOLD_PATH, REVISION, check_fit, require
from enrollment_hold_history_mock import check_history_responses

HISTORY_PATH = HOLD_PATH + "/history"
UTC_TIMESTAMP = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z")


def read_get(page, path, button):
    endpoint = urlsplit(page.url)
    with page.expect_response(
        lambda response: response.request.method == "GET"
        and urlsplit(response.url)[:3] == (endpoint.scheme, endpoint.netloc, path)
    ) as pending:
        button.press("Enter")
    response = pending.value
    require(response.status == 200, "Enrollment hold GET failed")
    return response


def check_payload(body, state):
    sequence = state["sequence"]
    require(set(body) == {"scopeRevision", "sequence", "events"}
            and body["scopeRevision"] == state["scopeRevision"]
            and REVISION.fullmatch(body["scopeRevision"]) is not None
            and type(body["sequence"]) is int and body["sequence"] == sequence
            and 0 <= sequence <= 2**53 - 1,
            "History does not match the loaded hold state")
    events = body["events"]
    require(isinstance(events, list) and len(events) == min(sequence, 20),
            "History returned the wrong number of events")
    for offset, event in enumerate(events):
        order = sequence - offset
        require(set(event) == {"sequence", "action", "changedAt", "approved", "proofs", "codes"}
                and type(event["sequence"]) is int and event["sequence"] == order
                and event["action"] == ("pause" if order % 2 else "resume")
                and UTC_TIMESTAMP.fullmatch(event["changedAt"]) is not None
                and all(type(event[key]) is int and 0 <= event[key] <= 2**53 - 1
                        for key in ("approved", "proofs", "codes")),
                "Invalid hold history event")
    require((events[0]["changedAt"] if events else None) == state["changedAt"],
            "History latest timestamp does not match the loaded hold state")


def check_rendered(panel, expect, events):
    rows = panel.get_by_test_id("hold-history-row")
    expect(panel.get_by_text("최근 변경을 최대 20건까지 표시합니다.")).to_be_visible()
    expect(rows).to_have_count(len(events))
    expect(panel.get_by_test_id("hold-history-error")).to_be_hidden()
    empty = panel.get_by_test_id("hold-history-empty")
    if not events:
        expect(empty).to_be_visible()
        return
    expect(empty).to_be_hidden()
    for index, event in enumerate(events):
        row = rows.nth(index)
        expect(row).to_be_visible()
        action = "일시 정지" if event["action"] == "pause" else "등록 재개"
        expect(row.get_by_role("heading")).to_have_text(f"{event['sequence']}차 · {action}")
        time = row.locator("time")
        expect(time).to_have_attribute("datetime", event["changedAt"])
        kst = row.evaluate("""(row, changedAt) => new Intl.DateTimeFormat("ko-KR", {
            dateStyle: "medium", timeStyle: "medium", timeZone: "Asia/Seoul",
        }).format(new Date(changedAt)) + " KST" """, event["changedAt"])
        expect(time).to_have_text(kst)
        expect(row.locator("dt")).to_have_text(["기존 승인", "증명 기록", "미사용 시험 코드"])
        expect(row.locator("dd")).to_have_text(
            [f"{event['approved']}건", f"{event['proofs']}건", f"{event['codes']}개"])


def check_enrollment_hold_history(page):
    """Verify real GET and exercise read-only failure, close and empty states."""
    from playwright.sync_api import expect

    original = page.viewport_size
    require(original is not None, "Hold history check requires an explicit viewport")
    panel = page.get_by_test_id("enrollment-hold")
    load = panel.get_by_test_id("hold-history-load")
    close = panel.get_by_test_id("hold-history-close")
    try:
        page.set_viewport_size({"width": 320, "height": original["height"]})
        expect(panel).to_be_visible()
        if panel.get_by_test_id("hold-close").is_visible():
            panel.get_by_test_id("hold-close").press("Enter")
        expect(load).to_be_hidden()
        hold_load = panel.get_by_test_id("hold-load")
        state = read_get(page, HOLD_PATH, hold_load).json()
        expect(load).to_be_enabled()
        response = read_get(page, HISTORY_PATH, load)
        request = response.request
        require(not urlsplit(request.url).query and request.post_data is None,
                "History GET included a query or body")
        require(request.header_value("x-rete-scope-revision") == state["scopeRevision"],
                "History GET used the wrong scope revision")
        body = response.json()
        check_payload(body, state)
        check_rendered(panel, expect, body["events"])
        check_fit(panel)
        require(page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1"),
                "History causes page overflow at 320px")
        close.press("Enter")
        expect(close).to_be_hidden()
        expect(load).to_be_focused()
        expect(panel.get_by_test_id("hold-history-row")).to_have_count(0)
        expect(panel.get_by_test_id("hold-history-empty")).to_be_hidden()
        expect(panel.get_by_test_id("hold-state")).to_be_visible()

        check_history_responses(page, panel, expect, HOLD_PATH, HISTORY_PATH, state, body)
        read_get(page, HOLD_PATH, hold_load)
        expect(load).to_be_enabled()
    finally:
        page.set_viewport_size(original)
