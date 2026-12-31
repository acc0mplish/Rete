"""Assert duty-specific KLIC screens, absent panels and screenshot evidence."""

import os
import stat
from pathlib import Path

from playwright.sync_api import expect

from journey import check_overflow
from tab_session import check_cleared, check_secretless
from workspace_reports import NEVER_REPORTED, REPORTS, check_report
from duties_wire import SEATS


def check_no_admin_chrome(page):
    get = page.get_by_test_id
    expect(page.locator('[data-testid^="report-"]')).to_have_count(0)
    expect(page.locator('[data-testid^="role-"]')).to_have_count(0)
    expect(page.locator('[data-testid^="trust-"]')).to_have_count(0)
    expect(page.locator("details.org-workspace__session")).to_have_count(0)
    expect(page.locator("summary")).to_have_count(0)
    expect(page.get_by_text("현재 세션과 관리 범위", exact=True)).to_have_count(0)
    expect(page.locator(".org-workspace__jumps")).to_have_count(0)
    expect(page.locator("nav")).to_have_count(0)
    expect(get("organization")).to_have_count(0)
    expect(get("scoped-export")).to_have_count(0)
    expect(get("scoped-preview")).to_have_count(0)


def check_absent_for_duty(page, duty):
    if duty == "roster":
        expect(page.locator('[data-testid^="scoped-"]')).to_have_count(0)
    else:
        expect(page.locator('[data-testid^="team-"]')).to_have_count(0)


def check_identity(page, duty):
    seat = SEATS[duty]
    ready = page.get_by_test_id("workspace-ready")
    expect(ready).to_be_visible()
    expect(ready).to_have_attribute("data-duty", duty)
    expect(ready).to_contain_text("합성 조직")
    identity = page.locator(".org-workspace__identity")
    expect(identity).to_be_visible()
    expect(identity.locator("strong")).to_have_text(seat["label"])
    expect(identity.get_by_text(seat["role"], exact=True)).to_be_visible()
    assert "조직 관리자" not in identity.inner_text(), "Duties check: elevated role label"


def check_ready(page, duty, width, revision, session):
    expect(page.locator("html")).to_have_attribute("lang", "ko")
    check_identity(page, duty)
    check_no_admin_chrome(page)
    check_absent_for_duty(page, duty)
    get = page.get_by_test_id
    if duty == "roster":
        panel = get("team-panel")
        expect(panel).to_be_visible()
        expect(panel).to_contain_text("팀 구성원")
        expect(get("team-status")).to_have_attribute("data-state", "ready")
        expect(get("team-row-viewer")).to_be_visible()
        expect(page.locator('[data-testid^="team-row-"]')).to_have_count(1)
        for control in (
            "team-choice-viewer", "team-assign-viewer",
            "team-alias-viewer", "team-edit-viewer",
        ):
            expect(get(control)).to_be_visible()
    else:
        panel = get("scoped-devices")
        expect(panel).to_be_visible()
        expect(panel).to_contain_text("담당 기기")
        expect(get("scoped-status")).to_have_attribute("data-state", "ready")
        expect(get("scoped-status")).to_have_text("기기 2대")
        expect(get("scoped-row-alpha")).to_be_visible()
        expect(get("scoped-row-beta")).to_be_visible()
        expect(page.locator('[data-testid^="scoped-row-"]')).to_have_count(2)
        summary = get("scoped-fleet-summary")
        expect(summary).to_be_visible()
        expect(summary).to_contain_text("보고 요약")
        expect(page.locator(REPORTS)).to_have_count(2)
        alpha = get("scoped-row-alpha").get_by_test_id("scoped-report-alpha")
        expect(alpha).to_be_visible()
        expect(alpha.locator("time")).to_have_count(1)
        expect(alpha.locator("time")).to_be_visible()
        check_report(get("scoped-row-beta"), "beta", NEVER_REPORTED)
        expect(get("scoped-row-outside")).to_have_count(0)
        expect(get("scoped-row-unassigned-group")).to_have_count(0)
        expect(get("scoped-detail")).to_have_count(0)
        for control in ("scoped-search", "scoped-submit", "scoped-reload"):
            expect(get(control)).to_be_visible()
    check_secretless(page)
    content = page.content()
    assert revision not in content, "Duties check: session revision appears in markup"
    assert session["value"] not in content, "Duties check: session cookie appears in markup"
    check_overflow(page, width)


def capture(page, screenshots, duty, width):
    check_overflow(page, width)
    if screenshots is None:
        return
    image = page.screenshot(animations="disabled", full_page=True)
    assert image[:8] == b"\x89PNG\r\n\x1a\n", "Duties check: screenshot is not a PNG"
    path = Path(screenshots) / f"duties-{duty}-{width}.png"
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as output:
        os.fchmod(output.fileno(), 0o600)
        output.write(image)
    assert stat.S_IMODE(path.stat().st_mode) == 0o600, "Duties check: screenshot mode"


def check_cleared_duty(page, duty):
    check_cleared(page)
    check_no_admin_chrome(page)
    expect(page.locator('[data-testid^="scoped-"]')).to_have_count(0)
    expect(page.locator('[data-testid^="team-"]')).to_have_count(0)
    check_secretless(page)
