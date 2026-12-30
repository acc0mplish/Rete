"""Exercise stale report confirmation and manual recovery over synthetic HTTPS."""

from playwright.sync_api import expect

from journey import DEVICE_PATH, device_post
from report_steps import binding_for, expect_actions, expect_confirmation, expect_state, inspect
from report_ui import check_detail_response, check_layout, check_report_badge, check_review_only
from report_wire import (
    PATH, check_wire, parse_observation, report_response, request_command, track_report_requests,
)
from session_steps import login
from workspace_reports import check_report


def run_conflict(page, revoke, screenshots, width):
    page.set_viewport_size({"width": width, "height": 900})
    get = page.get_by_test_id
    actions = track_report_requests(page)
    scope_revision, _ = login(page)
    binding = binding_for(scope_revision)
    detail = get("scoped-detail")
    warning = detail.get_by_text("보고 상태가 변경되었습니다. 다시 확인하세요.", exact=True)
    detail_url = page.url.rstrip("/") + DEVICE_PATH
    matches_detail = device_post("detail", id="alpha")

    def detail_response(response):
        return response.url == detail_url and matches_detail(response)

    with page.expect_response(detail_response) as opened:
        get("scoped-open-alpha").click()
    report = check_detail_response(opened.value, scope_revision, suspended=False)
    check_report(detail, "alpha", report)
    check_review_only(page)

    inspected = ["inspect"]
    prior = inspect(page, binding, actions, inspected, suspended=False)
    expect_state(page, False, prior["generation"])
    get("report-suspend").click()
    expect_confirmation(page)
    check_layout(page, width)
    expect_actions(actions, inspected)

    with page.expect_response(report_response(page, "suspend")) as concurrent:
        status = page.evaluate("""async ({path, command}) => {
            const response = await fetch(path, {
                method: "POST", cache: "no-store", redirect: "error", credentials: "same-origin",
                headers: {"content-type": "application/json", "x-rete-report-action": "suspend"},
                body: JSON.stringify(command),
            });
            return response.status;
        }""", {"path": PATH, "command": request_command(binding, "suspend", prior["revision"])})
    assert status == 200, "Report check: concurrent suspension failed"
    check_wire(page, concurrent.value, binding, "suspend", revision=prior["revision"])
    expect_actions(actions, inspected + ["suspend"])

    with page.expect_response(detail_response) as refreshed:
        with page.expect_response(report_response(page, "suspend")) as stale:
            get("report-confirm").click()
    check_wire(page, stale.value, binding, "suspend", revision=prior["revision"], status=409)
    check_detail_response(refreshed.value, scope_revision, suspended=True)
    check_report_badge(page, "suspended")
    check_review_only(page)
    expect(warning).to_be_visible()
    for test_id in ("workspace-ready", "team-panel", "team-row-viewer"):
        expect(get(test_id)).to_be_visible()
    check_layout(page, width)
    conflicted = inspected + ["suspend", "suspend"]
    expect_actions(actions, conflicted)

    reviewed = conflicted + ["inspect"]
    current = inspect(page, binding, actions, reviewed, suspended=True, generation=prior["generation"])
    assert current["revision"] != prior["revision"], "Report check: suspension reused stale revision"
    expect_state(page, True, current["generation"])
    expect(warning).to_have_count(0)
    check_layout(page, width)
    get("report-cancel").click()
    check_review_only(page)
    expect(warning).to_have_count(0)
    expect_actions(actions, reviewed)

    reopened = reviewed + ["inspect"]
    observed = inspect(page, binding, actions, reopened, suspended=True, generation=current["generation"])
    assert observed == current, "Report check: cancelled inspection changed state"
    get("report-resume").click()
    expect_confirmation(page)
    expect_actions(actions, reopened)
    with page.expect_response(detail_response) as refreshed:
        with page.expect_response(report_response(page, "resume")) as resumed:
            get("report-confirm").click()
    check_wire(page, resumed.value, binding, "resume", revision=current["revision"])
    parse_observation(resumed.value, binding, suspended=False, previous=current)
    report = check_detail_response(refreshed.value, scope_revision, suspended=False)
    check_report(detail, "alpha", report)
    check_review_only(page)
    expect(warning).to_have_count(0)
    check_layout(page, width)
    expect_actions(actions, reopened + ["resume"])
