"""Exercise role withdrawal through the mounted workspace controls."""

import os
import re

from playwright.sync_api import expect

from journey import check_overflow, device_post, team_change, team_viewer
from role_wire import ACTION, PATH, check_wire, reload_scope, role_response
from session_replacement import ROLE_CONTROLS, check_session_replacement
from session_steps import login, logout_session
from tab_session import check_cleared, check_secretless
from workspace_reports import check_devices

RECEIPTS = '[data-testid^="role-receipt-"]'
PERMISSIONS = {"device.read", "export"}


def review(page, binding, permissions):
    button = page.get_by_test_id("role-review-viewer")
    expect(button).to_have_accessible_name(re.compile(r"\S"))
    with page.expect_response(role_response(page, "inspect")) as pending:
        button.click()
    return inspection(page, pending.value, binding, permissions)


def inspection(page, response, binding, permissions):
    assert response.status == 200, "Role check: inspection rejected"
    check_wire(page, response, binding)
    payload = response.json()
    revision = payload.get("revision")
    assert isinstance(revision, str) and re.fullmatch(r"[0-9a-f]{64}", revision), (
        "Role check: invalid inspection revision"
    )
    actual = payload.get("permissions")
    assert isinstance(actual, list) and len(actual) == len(permissions) and set(actual) == permissions, (
        "Role check: unexpected permissions"
    )
    assert payload == dict(binding, revision=revision, permissions=actual), "Role check: inspection fields"
    panel = page.get_by_test_id("role-panel-viewer")
    expect(panel).to_be_visible()
    expect(page.get_by_test_id("role-review-viewer")).to_be_enabled()
    for permission in PERMISSIONS:
        control = panel.get_by_test_id(f"role-remove-viewer-{permission}")
        if permission in permissions:
            expect(control).to_be_visible()
            expect(control).to_have_accessible_name(re.compile(r"\S"))
        else:
            expect(control).to_have_count(0)
    assert revision not in page.content(), "Role check: inspection revision in markup"
    assert binding["scopeRevision"] not in panel.evaluate("(panel) => panel.outerHTML"), (
        "Role check: scope revision in role panel"
    )
    check_secretless(page)
    return revision


def capture(page, screenshots, width, state):
    check_overflow(page, width)
    panel = page.get_by_test_id("role-panel-viewer")
    assert panel.evaluate("""panel => {
        const {left, right} = panel.getBoundingClientRect();
        return left >= -1 && right <= document.documentElement.clientWidth + 1 &&
            panel.scrollWidth <= panel.clientWidth + 1;
    }"""), "Role check: panel overflows horizontally"
    if screenshots is not None:
        image = page.screenshot(animations="disabled", full_page=True)
        path = screenshots / f"role-{state}-{width}.png"
        with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as output:
            output.write(image)


def check_workspace_access(page):
    get = page.get_by_test_id
    get("team-alias-viewer").fill("Role review")
    get("team-edit-viewer").click()
    with page.expect_response(team_change) as pending:
        get("team-confirm").click()
    assert team_viewer(pending.value)["alias"] == "Role review", "Role check: team edit failed"
    expect(get("team-row-viewer").get_by_text("Role review", exact=True)).to_be_visible()
    with page.expect_response(device_post("detail", id="alpha")) as pending:
        get("scoped-open-alpha").click()
    check_devices(pending.value, ["alpha"])
    expect(get("scoped-detail")).to_be_visible()


def run_journey(page, revoke, screenshots, *, width):
    get = page.get_by_test_id
    page.set_viewport_size({"width": width, "height": 900})
    requests = []

    def record(request):
        action = request.header_value(ACTION)
        if action is not None or PATH in request.url:
            requests.append(action)

    page.on("request", record)
    scope_revision, _ = login(page)
    binding = dict(organizationId="synthetic-org", memberId="viewer", scopeRevision=scope_revision)
    row = get("team-row-viewer")
    expect(row.get_by_test_id("role-review-viewer")).to_be_visible()
    expect(page.locator('[data-testid^="role-review-"]')).to_have_count(1)
    expect(get("role-panel-viewer")).to_have_count(0)
    assert not requests, "Role check: request before review"
    review(page, binding, PERMISSIONS)

    get("role-remove-viewer-export").click()
    confirm = get("role-confirm-viewer")
    expect(confirm).to_be_visible()
    expect(confirm).to_have_accessible_name(re.compile(r"\S"))
    expect(confirm).to_have_accessible_description(re.compile(r"\S"))
    panel = get("role-panel-viewer")
    cancel = get("role-cancel-viewer")
    expect(panel).to_contain_text("이 화면에서 되돌릴 수 없습니다.")
    expect(cancel).to_have_accessible_name("취소")
    capture(page, screenshots, width, "confirmation")
    cancel.click()
    expect(confirm).to_have_count(0)
    expect(page.locator(RECEIPTS)).to_have_count(0)
    assert requests == ["inspect"], "Role check: request during selection or cancellation"

    revision = review(page, binding, PERMISSIONS)
    get("role-remove-viewer-export").click()
    with page.expect_response(role_response(page, "inspect")) as remaining:
        with page.expect_response(role_response(page, "withdraw")) as removed:
            confirm.click()
    response = removed.value
    assert response.status == 200, "Role check: withdrawal rejected"
    check_wire(page, response, binding, revision=revision, permission="export")
    receipt = response.json()
    generation = receipt.get("generation")
    assert type(generation) is int and 0 < generation <= 2**53 - 1, "Role check: receipt generation"
    assert receipt == dict(binding, permission="export", generation=generation), "Role check: receipt fields"
    inspection(page, remaining.value, binding, {"device.read"})
    expect(page.locator(RECEIPTS)).to_have_count(1)
    expect(get("role-receipt-viewer")).to_be_visible()
    receipt_requests = ["inspect", "inspect", "withdraw", "inspect"]
    assert requests == receipt_requests, "Role check: unexpected request sequence"
    capture(page, screenshots, width, "receipt")
    expect(cancel).to_have_accessible_name("닫기")
    cancel.click()
    expect(panel).to_have_count(0)
    assert requests == receipt_requests, "Role check: request while closing receipt"

    assert reload_scope(page) == scope_revision, "Role check: reload scope changed"
    expect(get("role-review-viewer")).to_be_visible()
    expect(get("role-panel-viewer")).to_have_count(0)
    expect(page.locator(RECEIPTS)).to_have_count(0)
    review(page, binding, {"device.read"})
    check_workspace_access(page)
    check_overflow(page, width)

    revision = review(page, binding, {"device.read"})
    scope_revision = check_session_replacement(page, binding, revision)
    binding["scopeRevision"] = scope_revision
    revision = review(page, binding, {"device.read"})
    logout_session(page, scope_revision)
    expect(page.locator(ROLE_CONTROLS)).to_have_count(0)
    check_cleared(page)
    assert revision not in page.content(), "Role check: inspection revision survived logout"
    page.set_viewport_size({"width": width, "height": 900})
    next_scope, _ = login(page)
    binding["scopeRevision"] = next_scope
    revision = review(page, binding, {"device.read"})

    revoke()
    with page.expect_response(role_response(page, "inspect")) as rejected:
        get("role-review-viewer").click()
    response = rejected.value
    assert response.status in (401, 403), "Role check: revoked scope was accepted"
    check_wire(page, response, binding)
    expect(get("workspace-ended")).to_be_visible()
    expect(page.locator(ROLE_CONTROLS)).to_have_count(0)
    check_cleared(page)
    markup = page.content()
    assert revision not in markup and next_scope not in markup, "Role check: revision survived revocation"
    check_overflow(page, width)
    assert requests == receipt_requests + ["inspect"] * 6, (
        "Role check: unexpected request after withdrawal"
    )
