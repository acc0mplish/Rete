"""Exercise manual report pause and resume through the mounted workspace controls."""

from playwright.sync_api import expect

from report_session import (
    check_replacement_cookie, logout_workspace, reload_scope, replace_session,
)
from report_steps import (
    binding_for, confirm_write, double_click_selection, expect_actions, expect_confirmation, expect_state,
    inspect,
)
from report_ui import (
    capture, check_controls_absent, check_detail_response, check_layout,
    check_report_badge, check_review_only, open_alpha_detail,
)
from report_wire import check_wire, report_response, track_report_requests
from session_steps import login
from tab_session import check_cleared, check_secretless

NONE = []
INSPECTED = ["inspect"]
REOPENED = ["inspect", "inspect"]
SUSPENDED = ["inspect", "inspect", "suspend"]
SUSPENDED_VIEW = SUSPENDED + ["inspect"]
RESUME_RECHECK = SUSPENDED_VIEW + ["inspect"]
RESUMED = RESUME_RECHECK + ["resume"]
RELOADED = RESUMED + ["inspect"]
REPLACED = RELOADED + ["inspect"]
REVOKED = REPLACED + ["inspect"]


def run_journey(page, revoke, screenshots, *, width):
    page.set_viewport_size({"width": width, "height": 900})
    get = page.get_by_test_id
    actions = track_report_requests(page)
    scope_revision, _ = login(page)
    binding = binding_for(scope_revision)
    check_controls_absent(page)
    expect(get("scoped-row-alpha")).to_be_visible()
    expect(get("scoped-row-beta")).to_be_visible()
    expect_actions(actions, NONE)
    check_layout(page, width)

    open_alpha_detail(page, scope_revision)
    check_review_only(page)
    expect_actions(actions, NONE)

    first = inspect(page, binding, actions, INSPECTED, suspended=False)
    expect_state(page, False, first["generation"])
    check_layout(page, width)
    assert first["revision"] not in page.content(), "Report check: inspection revision in markup"
    detail_markup = get("scoped-detail").evaluate("(detail) => detail.outerHTML")
    assert binding["scopeRevision"] not in detail_markup, "Report check: scope in detail markup"

    double_click_selection(page, "suspend", actions, INSPECTED)
    capture(page, screenshots, width, "confirmation")
    get("report-cancel").click()
    check_review_only(page)
    expect_actions(actions, INSPECTED)
    check_layout(page, width)

    prior = inspect(page, binding, actions, REOPENED, suspended=False)
    assert prior == first, "Report check: cancelled inspection changed state"
    expect_state(page, False, prior["generation"])
    get("report-suspend").click()
    expect_confirmation(page)
    expect_actions(actions, REOPENED)
    suspended, detail = confirm_write(page, binding, "suspend", prior, actions, SUSPENDED)
    report = check_detail_response(detail, scope_revision, suspended=True)
    expect(get("scoped-detail")).to_be_visible()
    check_report_badge(page, report["state"])
    check_review_only(page)
    check_layout(page, width)

    observed = inspect(
        page, binding, actions, SUSPENDED_VIEW, suspended=True,
        generation=prior["generation"],
    )
    assert observed == suspended, "Report check: suspended state was not persisted"
    expect_state(page, True, observed["generation"])
    capture(page, screenshots, width, "suspended")

    double_click_selection(page, "resume", actions, SUSPENDED_VIEW)
    check_layout(page, width)
    get("report-cancel").click()
    check_review_only(page)
    expect_actions(actions, SUSPENDED_VIEW)
    rechecked = inspect(
        page, binding, actions, RESUME_RECHECK, suspended=True,
        generation=observed["generation"],
    )
    assert rechecked == observed, "Report check: cancelled resume changed state"
    expect_state(page, True, rechecked["generation"])
    get("report-resume").click()
    expect_confirmation(page)
    expect_actions(actions, RESUME_RECHECK)
    resumed, detail = confirm_write(page, binding, "resume", rechecked, actions, RESUMED)
    assert resumed["revision"] != prior["revision"], "Report check: resume reused prior revision"
    report = check_detail_response(detail, scope_revision, suspended=False)
    expect(get("scoped-detail")).to_be_visible()
    check_report_badge(page, report["state"])
    check_review_only(page)
    check_layout(page, width)

    assert reload_scope(page) == scope_revision, "Report check: reload changed session scope"
    check_controls_absent(page)
    expect_actions(actions, RESUMED)
    check_secretless(page)
    open_alpha_detail(page, scope_revision)
    check_review_only(page)
    after = inspect(
        page, binding, actions, RELOADED, suspended=False,
        generation=resumed["generation"],
    )
    assert after == resumed, "Report check: reload lost resumed state"
    expect_state(page, False, after["generation"])
    check_layout(page, width)

    replacement, cookie = replace_session(page, scope_revision)
    expect(get("workspace-ready")).to_be_visible()
    expect(get("scoped-detail")).to_be_visible()
    expect(get("report-state")).to_be_visible()
    expect_actions(actions, RELOADED)
    get("report-cancel").click()
    check_review_only(page)
    expect_actions(actions, RELOADED)
    with page.expect_response(report_response(page, "inspect")) as pending:
        get("report-review").click()
    rejected = pending.value
    assert rejected.status == 403, "Report check: replaced session accepted"
    check_wire(page, rejected, binding, "inspect", status=403)
    check_replacement_cookie(rejected, cookie)
    expect_actions(actions, REPLACED)
    expect(get("workspace-ended")).to_be_visible()
    expect(get("workspace-ready")).to_have_count(0)
    check_controls_absent(page)
    check_cleared(page)
    check_secretless(page)
    markup = page.content()
    for revision in (first["revision"], prior["revision"], suspended["revision"], resumed["revision"]):
        assert revision not in markup, "Report check: report revision remained after replacement"
    assert scope_revision not in markup, "Report check: replaced scope remained in markup"
    check_layout(page, width)

    assert reload_scope(page) == replacement, "Report check: replacement session not restored"
    check_controls_absent(page)
    expect(get("scoped-row-alpha")).to_be_visible()
    expect_actions(actions, REPLACED)
    check_layout(page, width)

    logout_workspace(page, replacement)
    check_controls_absent(page)
    expect_actions(actions, REPLACED)

    next_scope, _ = login(page)
    assert next_scope != replacement, "Report check: sign-in reused session scope"
    binding = binding_for(next_scope)
    check_controls_absent(page)
    expect(get("scoped-row-alpha")).to_be_visible()
    expect_actions(actions, REPLACED)
    open_alpha_detail(page, next_scope)
    check_review_only(page)
    check_layout(page, width)

    revoke()
    with page.expect_response(report_response(page, "inspect")) as pending:
        get("report-review").click()
    revoked = pending.value
    assert revoked.status in (401, 403), "Report check: revoked session accepted"
    check_wire(page, revoked, binding, "inspect", status=revoked.status)
    expect_actions(actions, REVOKED)
    expect(get("workspace-ended")).to_be_visible()
    expect(get("workspace-ready")).to_have_count(0)
    check_controls_absent(page)
    check_cleared(page)
    check_secretless(page)
    markup = page.content()
    assert next_scope not in markup, "Report check: revoked scope remained in markup"
    for revision in (first["revision"], prior["revision"], suspended["revision"], resumed["revision"]):
        assert revision not in markup, "Report check: report revision remained after revocation"
    check_layout(page, width)
