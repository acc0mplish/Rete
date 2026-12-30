"""Exercise the mounted organization report controls and detail projection."""

import os
import re
import stat

from playwright.sync_api import expect

from journey import check_overflow, device_post
from workspace_reports import DEVICES, alpha_report

CONTROLS = (
    "report-review", "report-state", "report-suspend", "report-resume",
    "report-confirm", "report-cancel",
)
BADGES = {
    "normal": "조회 시 정상",
    "delayed": "보고 지연",
    "long-unreported": "장기 미보고",
    "never-reported": "보고 없음",
    "suspended": "보고 일시정지",
}


def check_controls_absent(page):
    get = page.get_by_test_id
    for test_id in CONTROLS:
        expect(get(test_id)).to_have_count(0)


def check_review_only(page):
    get = page.get_by_test_id
    review = get("report-review")
    expect(review).to_be_visible()
    expect(review).to_have_accessible_name(re.compile(r"\S"))
    expect(page.locator('[data-testid="report-review"]')).to_have_count(1)
    expect(get("scoped-detail").get_by_test_id("report-review")).to_have_count(1)
    for test_id in CONTROLS[1:]:
        expect(get(test_id)).to_have_count(0)


def check_layout(page, width):
    check_overflow(page, width)
    fits = page.evaluate("""() => {
        const root = document.documentElement;
        const detail = document.querySelector('[data-testid="scoped-detail"]');
        if (!detail) return true;
        const panels = [detail, ...detail.querySelectorAll('.org-devices__detail')];
        const controls = [...detail.querySelectorAll(
            'button, [data-testid="report-state"]'
        )];
        return panels.every(element => {
            const rect = element.getBoundingClientRect();
            return rect.left >= -1 && rect.right <= root.clientWidth + 1 &&
                element.scrollWidth <= element.clientWidth + 1;
        }) && controls.every(element => {
            const rect = element.getBoundingClientRect();
            return rect.left >= -1 && rect.right <= root.clientWidth + 1;
        });
    }""")
    assert fits, "Report check: report controls overflow horizontally"


def capture(page, screenshots, width, state):
    check_layout(page, width)
    if screenshots is None:
        return
    image = page.screenshot(animations="disabled", full_page=True)
    path = screenshots / f"report-{state}-{width}.png"
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as output:
        os.fchmod(output.fileno(), 0o600)
        output.write(image)
    assert stat.S_IMODE(path.stat().st_mode) == 0o600, "Report check: screenshot mode"


def check_detail_response(response, scope_revision, *, suspended):
    assert response.status == 200, "Report check: device detail rejected"
    snapshot = response.json()
    assert snapshot.keys() == {
        "organizationId", "principalId", "scopeRevision", "checkedAt",
        "directorySyncedAt", "canExport", "rows",
    }, "Report check: device detail fields"
    assert snapshot["organizationId"] == "synthetic-org", "Report check: detail organization"
    assert snapshot["principalId"] == "admin", "Report check: detail principal"
    assert snapshot["scopeRevision"] == scope_revision, "Report check: detail scope"
    assert type(snapshot["checkedAt"]) is int and snapshot["checkedAt"] > 0, (
        "Report check: detail clock"
    )
    assert type(snapshot["directorySyncedAt"]) is int and (
        0 < snapshot["directorySyncedAt"] <= snapshot["checkedAt"]
    ), "Report check: directory clock"
    assert type(snapshot["canExport"]) is bool, "Report check: export flag"
    rows = snapshot["rows"]
    assert isinstance(rows, list) and len(rows) == 1, "Report check: detail row count"
    row = rows[0]
    assert isinstance(row, dict) and row.keys() == {"id", "name", "siteId", "groupId", "report"}, (
        "Report check: detail row fields"
    )
    report = row["report"]
    assert isinstance(report, dict) and list(report.keys()) == [
        "state", "os", "version", "lastReportAt",
    ], "Report check: report fields"
    if suspended:
        expected = {"state": "suspended", "os": None, "version": None, "lastReportAt": None}
    else:
        expected = alpha_report(report, snapshot["checkedAt"])
    assert report == expected, "Report check: detail report state"
    assert row == {**DEVICES["alpha"], "report": report}, "Report check: detail row"
    return report


def check_report_badge(page, state):
    badge = page.get_by_test_id("scoped-detail").get_by_test_id(
        "scoped-report-alpha"
    ).locator(".org-devices__report-badge")
    expect(badge).to_have_text(BADGES[state])
    if state in ("suspended", "never-reported"):
        expect(page.get_by_test_id("scoped-detail").get_by_test_id(
            "scoped-report-alpha"
        ).locator("time")).to_have_count(0)


def open_alpha_detail(page, scope_revision, *, suspended=False):
    get = page.get_by_test_id
    expect(get("scoped-row-alpha")).to_be_visible()
    with page.expect_response(device_post("detail", id="alpha")) as pending:
        get("scoped-open-alpha").click()
    report = check_detail_response(pending.value, scope_revision, suspended=suspended)
    expect(get("scoped-detail")).to_be_visible()
    expect(get("scoped-detail")).to_contain_text(DEVICES["alpha"]["name"])
    check_report_badge(page, report["state"])
    return report
