"""Assert the synthetic workspace report and export contracts."""

from datetime import datetime, timedelta, timezone
import json
from pathlib import Path

from playwright.sync_api import expect

DEVICES = {
    "alpha": {"id": "alpha", "name": "서울 업무 PC", "siteId": "s1", "groupId": "group-1"},
    "beta": {"id": "beta", "name": "서울 지원 PC", "siteId": "s1", "groupId": "group-1"},
}
REPORTS = '[data-testid^="scoped-report-"]'
NEVER_REPORTED = dict(state="never-reported", os=None, version=None, lastReportAt=None)
REPORT_LABELS = {"normal": "조회 시 정상", "delayed": "보고 지연"}


def alpha_report(report, checked_at):
    received_at = report["lastReportAt"]
    assert isinstance(received_at, str), "Alpha report has no receipt timestamp"
    receipt = datetime.fromisoformat(received_at.removesuffix("Z") + "+00:00")
    canonical = receipt.isoformat(timespec="milliseconds").replace("+00:00", "Z")
    assert received_at == canonical, "Alpha receipt is not canonical ISO UTC"
    epoch = datetime(1970, 1, 1, tzinfo=timezone.utc)
    age_ms = checked_at - (receipt - epoch) // (timedelta(milliseconds=1))
    assert 0 <= age_ms <= 900_000, "Alpha receipt is future-dated or too old for this fixture"
    state = "normal" if age_ms <= 180_000 else "delayed"
    package = Path(__file__).resolve().parents[3] / "package.json"
    version = json.loads(package.read_text(encoding="utf-8"))["version"]
    return dict(state=state, os="linux", version=version, lastReportAt=canonical)


def check_devices(response, identifiers, *, export=False):
    assert response.status == 200, "Device request was rejected"
    snapshot = response.json()
    assert snapshot["organizationId"] == "synthetic-org" and snapshot["principalId"] == "admin"
    rows = snapshot["rows"]
    assert len(rows) == len(identifiers), "Unexpected device row count"
    actual = {row["id"]: row for row in rows}
    assert actual.keys() == set(identifiers), "Device scope leaked other sites or groups"
    expected = {key: DEVICES[key] for key in identifiers}
    reports = {}
    if not export:
        checked_at = snapshot["checkedAt"]
        assert type(checked_at) is int and checked_at > 0, "Invalid device snapshot clock"
        for key in identifiers:
            report = alpha_report(actual[key]["report"], checked_at) if key == "alpha" else NEVER_REPORTED
            reports[key] = report
            expected[key] = {**expected[key], "report": report}
    assert actual == expected, "Unexpected fields or values in scoped device response"
    return reports


def check_report(container, identifier, report):
    expect(container.locator(REPORTS)).to_have_count(1)
    element = container.get_by_test_id(f"scoped-report-{identifier}")
    expect(element).to_be_visible()
    clock = element.locator("time")
    if identifier == "beta":
        expect(element).to_have_text("보고 없음")
        expect(clock).to_have_count(0)
        return
    expect(element.locator(".org-devices__report-badge")).to_have_text(REPORT_LABELS[report["state"]])
    expect(element.get_by_text(f'Linux {report["version"]}', exact=True)).to_be_visible()
    expect(clock).to_be_visible()
    expect(clock).to_have_attribute("datetime", report["lastReportAt"])
    expect(clock).to_contain_text("KST")


def check_preview(preview, page):
    rows = preview.locator("ul > li")
    expect(rows).to_have_count(2)
    expect(preview.locator(REPORTS)).to_have_count(0)
    for identifier, device in DEVICES.items():
        row = rows.filter(has=page.get_by_text(f"ID {identifier}", exact=True))
        expect(row).to_have_count(1)
        expect(row.locator("strong, span")).to_have_text([
            device["name"], f"ID {identifier}", f'사업장 {device["siteId"]}', f'그룹 {device["groupId"]}',
        ])


def capture_workspace(page, screenshots, reports, check_overflow):
    for width in (1280, 320):
        page.set_viewport_size({"width": width, "height": 900})
        check_overflow(page, width)
        for identifier, report in reports.items():
            check_report(page.get_by_test_id(f"scoped-row-{identifier}"), identifier, report)
        if screenshots is not None:
            path = Path(screenshots) / f"workspace-ko-{width}.png"
            with path.open("xb") as output:
                output.write(page.screenshot(animations="disabled", full_page=True))
