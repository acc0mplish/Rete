"""Exercise device-only list/detail access and exact device wire contracts."""

import json
from urllib.parse import urlsplit

from playwright.sync_api import expect

from workspace_reports import DEVICES, NEVER_REPORTED, REPORTS, alpha_report, check_report
from duty_traffic import device_detail_response
from duties_wire import (
    DEVICE_PATH, SEATS, check_json_response, check_session_cookie, origin_for, strict_json,
)

SNAPSHOT_KEYS = [
    "organizationId", "principalId", "scopeRevision", "checkedAt",
    "directorySyncedAt", "canExport", "rows",
]
ROW_KEYS = ["id", "name", "siteId", "groupId", "report"]
REPORT_KEYS = ["state", "os", "version", "lastReportAt"]
LIST = {"action": "list", "query": ""}
DETAIL = {"action": "detail", "id": "alpha"}


def _expected_report(identifier, report, checked):
    assert list(report) == REPORT_KEYS, "Duties check: device report fields"
    if identifier == "beta":
        assert report == NEVER_REPORTED, "Duties check: beta report state"
        return report
    expected = alpha_report(report, checked)
    assert report == expected, "Duties check: alpha report state"
    return report


def check_snapshot(page, response, revision, session, command):
    check_json_response(response)
    origin = origin_for(page)
    request = response.request
    assert response.url == request.url == origin + DEVICE_PATH, "Duties check: device route"
    assert not urlsplit(request.url).query, "Duties check: device query"
    assert request.method == "POST", "Duties check: device method"
    assert request.header_value("x-rete-device-action") == "review", "Duties check: device action"
    assert request.header_value("origin") == origin, "Duties check: device origin"
    assert request.header_value("content-type") == "application/json", (
        "Duties check: device media type"
    )
    assert request.frame == page.main_frame, "Duties check: device request frame"
    assert request.post_data == json.dumps(command, separators=(",", ":")), (
        "Duties check: device command encoding"
    )
    check_session_cookie(request, session)
    payload, _ = strict_json(response)
    assert list(payload) == SNAPSHOT_KEYS, "Duties check: device response fields"
    assert payload["organizationId"] == "synthetic-org", "Duties check: device organization"
    assert payload["principalId"] == SEATS["devices"]["principalId"], "Duties check: device principal"
    assert payload["scopeRevision"] == revision, "Duties check: device scope revision"
    checked = payload["checkedAt"]
    synced = payload["directorySyncedAt"]
    assert type(checked) is int and checked > 0, "Duties check: device clock"
    assert type(synced) is int and 0 < synced <= checked, "Duties check: device directory clock"
    assert payload["canExport"] is False, "Duties check: device export flag escalated"
    rows = payload["rows"]
    assert isinstance(rows, list), "Duties check: device rows type"
    expected_ids = ["alpha", "beta"] if command["action"] == "list" else [command["id"]]
    assert len(rows) == len(expected_ids), "Duties check: device row count"
    actual = {}
    for row in rows:
        assert isinstance(row, dict), "Duties check: device row type"
        assert list(row) == ROW_KEYS, "Duties check: device row fields"
        identifier = row["id"]
        assert identifier not in actual, "Duties check: duplicate device row"
        expected = {
            **DEVICES[identifier],
            "report": _expected_report(identifier, row["report"], checked),
        }
        assert row == expected, "Duties check: device row values"
        actual[identifier] = row
    assert set(actual) == set(expected_ids), "Duties check: device scope"
    return actual


def open_detail(page, revision, session):
    get = page.get_by_test_id
    with page.expect_response(device_detail_response(page, "alpha")) as pending:
        get("scoped-open-alpha").click()
    rows = check_snapshot(page, pending.value, revision, session, DETAIL)
    detail = get("scoped-detail")
    expect(detail).to_be_visible()
    expect(detail.locator("ul > li")).to_have_count(1)
    row = detail.locator("ul > li")
    expect(row).to_contain_text("ID alpha")
    expect(row).to_contain_text(DEVICES["alpha"]["name"])
    expect(row).to_contain_text("s1")
    expect(row).to_contain_text("group-1")
    expect(page.locator(REPORTS)).to_have_count(1)
    check_report(row, "alpha", rows["alpha"]["report"])
    expect(row.get_by_test_id("scoped-report-alpha").locator("time")).to_have_count(1)
    expect(get("report-review")).to_have_count(0)
    expect(get("scoped-export")).to_have_count(0)
    expect(get("scoped-preview")).to_have_count(0)
    expect(get("scoped-status")).to_have_attribute("data-state", "ready")
    expect(get("scoped-row-alpha")).to_have_count(0)
