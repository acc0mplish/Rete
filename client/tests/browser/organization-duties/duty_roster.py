"""Exercise roster-only actions and exact team wire contracts."""

import json
from urllib.parse import urlsplit

from playwright.sync_api import expect

from duty_traffic import team_change_response
from duties_wire import (
    SEATS, TEAM_PATH, check_json_response, check_session_cookie, origin_for, strict_json,
)

ALIAS = "지원 담당자"
TEAM_KEYS = [
    "organizationId", "principalId", "scopeRevision", "version", "checkedAt",
    "directorySyncedAt", "canAssign", "canEdit", "teams", "rows",
]
ROW_KEYS = ["id", "label", "alias", "teamId", "eligibleTeamIds"]
TEAMS = [{"id": "inside", "label": "운영팀"}, {"id": "second", "label": "기술지원팀"}]


def validate_snapshot(payload, revision, *, team, alias):
    assert list(payload) == TEAM_KEYS, "Duties check: team response fields"
    assert payload["organizationId"] == "synthetic-org", "Duties check: team organization"
    assert payload["principalId"] == SEATS["roster"]["principalId"], "Duties check: team principal"
    assert payload["scopeRevision"] == revision, "Duties check: team scope revision"
    assert isinstance(payload["version"], str) and payload["version"], "Duties check: team version"
    checked = payload["checkedAt"]
    synced = payload["directorySyncedAt"]
    assert type(checked) is int and checked > 0, "Duties check: team clock"
    assert type(synced) is int and 0 < synced <= checked, "Duties check: team directory clock"
    assert payload["canAssign"] is True and payload["canEdit"] is True, (
        "Duties check: roster permissions"
    )
    assert payload["teams"] == TEAMS, "Duties check: team scope"
    rows = payload["rows"]
    assert isinstance(rows, list) and len(rows) == 1, "Duties check: team row count"
    row = rows[0]
    assert isinstance(row, dict) and list(row) == ROW_KEYS, "Duties check: team row fields"
    assert row["id"] == "viewer", "Duties check: team member"
    assert isinstance(row["label"], str) and row["label"].strip(), "Duties check: team label"
    if alias is None:
        assert row["alias"] is None, "Duties check: unexpected team alias"
    else:
        assert row["alias"] == alias, "Duties check: team alias"
    assert row["teamId"] == team, "Duties check: team assignment"
    assert row["eligibleTeamIds"] == ["inside", "second"], "Duties check: eligible teams"
    return row


def check_load(page, response, revision, session, expected_team, expected_alias):
    check_json_response(response)
    origin = origin_for(page)
    request = response.request
    assert response.url == request.url == origin + TEAM_PATH, "Duties check: team load route"
    assert not urlsplit(request.url).query, "Duties check: team load query"
    assert request.method == "GET", "Duties check: team load method"
    assert request.header_value("x-rete-team-action") == "read", "Duties check: team load action"
    assert request.post_data is None, "Duties check: team load body"
    assert request.header_value("content-type") is None, "Duties check: team load media type"
    check_session_cookie(request, session)
    payload, _ = strict_json(response)
    validate_snapshot(payload, revision, team=expected_team, alias=expected_alias)


def check_change(page, response, revision, session, action, extra, expected_team, expected_alias):
    check_json_response(response)
    origin = origin_for(page)
    request = response.request
    assert response.url == request.url == origin + TEAM_PATH, "Duties check: team change route"
    assert not urlsplit(request.url).query, "Duties check: team change query"
    assert request.method == "POST", "Duties check: team change method"
    assert request.header_value("x-rete-team-action") == "change", "Duties check: team change action"
    assert request.header_value("origin") == origin, "Duties check: team change origin"
    assert request.header_value("content-type") == "application/json", (
        "Duties check: team change media type"
    )
    check_session_cookie(request, session)
    body = request.post_data
    try:
        command = json.loads(body)
    except Exception:
        raise AssertionError("Duties check: invalid team command body") from None
    key = "teamId" if action == "assign" else "alias"
    expected_keys = [
        "organizationId", "principalId", "scopeRevision", "version", "memberId", "action", key,
    ]
    assert isinstance(command, dict) and list(command) == expected_keys, (
        "Duties check: team command fields"
    )
    assert command == {
        "organizationId": "synthetic-org",
        "principalId": SEATS["roster"]["principalId"],
        "scopeRevision": revision,
        "version": command["version"],
        "memberId": "viewer",
        "action": action,
        key: extra[key],
    }, "Duties check: team command values"
    assert isinstance(command["version"], str) and command["version"], (
        "Duties check: team command version"
    )
    assert body == json.dumps(command, separators=(",", ":"), ensure_ascii=False), (
        "Duties check: team command encoding"
    )
    payload, _ = strict_json(response)
    validate_snapshot(payload, revision, team=expected_team, alias=expected_alias)
    assert payload["version"] != command["version"], "Duties check: team version did not advance"


def act(page, revision, session):
    get = page.get_by_test_id
    expect(get("team-status")).to_have_attribute("data-state", "ready")
    choice = get("team-choice-viewer")
    expect(choice).to_have_value("")
    expect(choice.locator("option")).to_have_count(3)
    expect(choice.locator('option[value="outside"], option[value="other-group"]')).to_have_count(0)

    choice.select_option("second")
    get("team-assign-viewer").click()
    expect(get("team-confirm")).to_be_visible()
    with page.expect_response(team_change_response(page)) as pending:
        get("team-confirm").click()
    check_change(page, pending.value, revision, session, "assign", {"teamId": "second"}, "second", None)
    expect(get("team-status")).to_have_text("변경 사항을 저장했습니다.")
    expect(get("team-choice-viewer")).to_have_value("second")
    expect(get("team-row-viewer")).to_contain_text("기술지원팀")

    alias = get("team-alias-viewer")
    expect(alias).to_have_value("")
    alias.fill(ALIAS)
    get("team-edit-viewer").click()
    expect(get("team-confirm")).to_be_visible()
    with page.expect_response(team_change_response(page)) as pending:
        get("team-confirm").click()
    check_change(page, pending.value, revision, session, "edit", {"alias": ALIAS}, "second", ALIAS)
    expect(get("team-status")).to_have_text("변경 사항을 저장했습니다.")
    expect(get("team-alias-viewer")).to_have_value(ALIAS)
    expect(get("team-choice-viewer")).to_have_value("second")
    expect(get("team-row-viewer").get_by_text(ALIAS, exact=True)).to_be_visible()


def check_persisted(page):
    get = page.get_by_test_id
    expect(get("team-status")).to_have_attribute("data-state", "ready")
    expect(get("team-row-viewer")).to_be_visible()
    expect(get("team-choice-viewer")).to_have_value("second")
    expect(get("team-alias-viewer")).to_have_value(ALIAS)
    expect(get("team-row-viewer").get_by_text(ALIAS, exact=True)).to_be_visible()
    expect(get("team-row-viewer")).to_contain_text("기술지원팀")
