"""Exercise the combined organization workspace over its synthetic HTTPS session."""

from playwright.sync_api import expect

from session_steps import check_session_response, check_signin, session_response
from tab_session import check_cleared, check_secretless, exercise_session
from workspace_reports import (
    DEVICES, capture_workspace, check_devices, check_preview, check_report,
)

TEAM_PATH = "/synthetic/organization/teams"
DEVICE_PATH = "/synthetic/organization/devices"
ALIAS = "지원 담당자"

def check_overflow(page, width):
    fits = page.evaluate("""() => {
        const page = document.documentElement;
        if (page.scrollWidth > page.clientWidth + 1) return false;
        const selectors = [
            '[data-testid="workspace-signin"]',
            '[data-testid="workspace-ready"]',
            '[data-testid="team-panel"]',
            '[data-testid="scoped-devices"]',
        ];
        return selectors.every(selector => [...document.querySelectorAll(selector)].every(element => {
            const rect = element.getBoundingClientRect();
            return element.scrollWidth <= element.clientWidth + 1 &&
                rect.left >= -1 && rect.right <= page.clientWidth + 1;
        }));
    }""")
    assert fits, f"Organization workspace overflows at {width}px"

def team_viewer(response):
    assert response.status == 200, "Team request was rejected"
    snapshot = response.json()
    assert snapshot["organizationId"] == "synthetic-org" and snapshot["principalId"] == "admin"
    assert {team["id"]: team["label"] for team in snapshot["teams"]} == {
        "inside": "운영팀", "second": "기술지원팀",
    }, "Team scope leaked other sites or groups"
    rows = {row["id"]: row for row in snapshot["rows"]}
    assert set(rows) == {"viewer"}, "Team response included unexpected members"
    return rows["viewer"]

def team_change(response):
    return response.url.endswith(TEAM_PATH) and response.request.method == "POST"

def device_post(action, **fields):
    command = {"action": action, **fields}
    return lambda response: (
        response.url.endswith(DEVICE_PATH) and response.request.method == "POST"
        and response.request.post_data_json == command
    )

def run_journey(page, revoke, screenshots=None):
    get = page.get_by_test_id
    assert page.viewport_size is not None and page.viewport_size["width"] == 1280, \
        "Workspace journey requires a 1280px viewport"
    expect(page.locator("html")).to_have_attribute("lang", "ko")
    revision = exercise_session(page, screenshots, check_overflow)
    expect(get("workspace-ready")).to_be_visible()
    expect(get("team-row-viewer")).to_be_visible()
    expect(get("scoped-row-alpha")).to_be_visible()
    expect(get("scoped-row-beta")).to_be_visible()
    expect(get("team-panel")).to_contain_text("팀 구성원")
    expect(get("scoped-devices")).to_contain_text("담당 기기")
    expect(get("team-status")).to_have_attribute("data-state", "ready")
    expect(get("scoped-status")).to_have_attribute("data-state", "ready")
    expect(get("scoped-status")).to_have_text("기기 2대")
    check_secretless(page)
    check_overflow(page, 1280)

    expect(page.locator('[data-testid^="scoped-row-"]')).to_have_count(2)
    for identifier, device in DEVICES.items():
        row = get(f"scoped-row-{identifier}")
        expect(row).to_contain_text(device["name"])
        expect(row).to_contain_text(f"ID {identifier}")
        expect(row).to_contain_text("s1")
        expect(row).to_contain_text("group-1")
    expect(get("scoped-row-outside")).to_have_count(0)
    expect(get("scoped-row-unassigned-group")).to_have_count(0)

    choice, alias = get("team-choice-viewer"), get("team-alias-viewer")
    expect(choice).to_have_value("")
    expect(choice.locator("option")).to_have_count(3)
    expect(choice.locator('option[value="outside"], option[value="other-group"]')).to_have_count(0)
    choice.select_option("second")
    get("team-assign-viewer").click()
    expect(get("team-confirm")).to_be_visible()
    with page.expect_response(team_change) as pending:
        get("team-confirm").click()
    viewer = team_viewer(pending.value)
    assert viewer["teamId"] == "second", "Viewer was not assigned to team second"
    expect(get("team-status")).to_have_text("변경 사항을 저장했습니다.")
    expect(choice).to_have_value("second")

    alias.fill(ALIAS)
    get("team-edit-viewer").click()
    expect(get("team-confirm")).to_be_visible()
    with page.expect_response(team_change) as pending:
        get("team-confirm").click()
    viewer = team_viewer(pending.value)
    assert viewer["teamId"] == "second" and viewer["alias"] == ALIAS, "Alias was not saved"
    expect(get("team-status")).to_have_text("변경 사항을 저장했습니다.")
    expect(alias).to_have_value(ALIAS)
    expect(get("team-row-viewer").get_by_text(ALIAS, exact=True)).to_be_visible()

    search = get("scoped-search")
    for identifier, device in DEVICES.items():
        search.fill(identifier)
        with page.expect_response(device_post("list", query=identifier)) as pending:
            get("scoped-submit").click()
        reports = check_devices(pending.value, [identifier])
        expect(page.locator('[data-testid^="scoped-row-"]')).to_have_count(1)
        row = get(f"scoped-row-{identifier}")
        expect(row).to_be_visible()
        expect(row).to_contain_text(device["name"])
        expect(row).to_contain_text(f"ID {identifier}")
        check_report(row, identifier, reports[identifier])
        with page.expect_response(device_post("detail", id=identifier)) as pending:
            get(f"scoped-open-{identifier}").click()
        detail_reports = check_devices(pending.value, [identifier])
        assert detail_reports[identifier]["lastReportAt"] == reports[identifier]["lastReportAt"], (
            f"Report receipt changed between list and detail for {identifier}"
        )
        detail = get("scoped-detail")
        expect(detail.locator("ul > li")).to_have_count(1)
        expect(detail.locator("ul > li")).to_contain_text(f"ID {identifier}")
        expect(detail.locator("ul > li")).to_contain_text(device["name"])
        expect(detail.locator("ul > li")).to_contain_text("s1")
        expect(detail.locator("ul > li")).to_contain_text("group-1")
        check_report(detail, identifier, detail_reports[identifier])

    search.fill("")
    with page.expect_response(device_post("list", query="")) as pending:
        get("scoped-submit").click()
    stamped = check_devices(pending.value, DEVICES)

    with page.expect_response(device_post("export")) as pending:
        get("scoped-export").click()
    check_devices(pending.value, DEVICES, export=True)
    check_preview(get("scoped-preview"), page)
    expect(page.locator("a[download]")).to_have_count(0)
    check_secretless(page)

    url = page.url
    with page.expect_response(session_response(page, "current")) as restored:
        with page.expect_response(device_post("list", query="")) as pending:
            refreshed = page.reload(wait_until="commit")
    assert check_session_response(restored.value) == revision, "Reload changed the session revision"
    assert pending.value.status == 200, "Restored device list request failed"
    assert refreshed is not None and refreshed.status == 200 and page.url == url, "Workspace reload failed"
    assert refreshed.request.header_value("x-rete-bootstrap") is None, "Bootstrap nonce replayed"
    assert refreshed.header_value("set-cookie") is None, "Reload reissued the session cookie"
    expect(get("workspace-ready")).to_be_visible()
    expect(get("team-status")).to_have_attribute("data-state", "ready")
    expect(get("scoped-status")).to_have_attribute("data-state", "ready")
    expect(get("team-choice-viewer")).to_have_value("second")
    expect(get("team-alias-viewer")).to_have_value(ALIAS)
    expect(get("team-row-viewer").get_by_text(ALIAS, exact=True)).to_be_visible()
    expect(get("scoped-row-alpha")).to_be_visible()
    expect(get("scoped-row-beta")).to_be_visible()
    expect(page.locator('[data-testid^="scoped-row-"]')).to_have_count(2)
    check_secretless(page)

    with page.expect_response(device_post("list", query="")) as pending:
        get("scoped-reload").click()
    response = pending.value
    reports = check_devices(response, DEVICES)
    receipt = response.json()
    assert receipt.keys() == {"organizationId", "principalId", "scopeRevision",
                              "checkedAt", "directorySyncedAt", "canExport", "rows"}
    assert receipt["scopeRevision"] == revision and receipt["canExport"] is True
    assert type(receipt["directorySyncedAt"]) is int and 0 < receipt["directorySyncedAt"] <= receipt["checkedAt"]
    assert reports["alpha"]["lastReportAt"] == stamped["alpha"]["lastReportAt"]
    expect(get("scoped-status")).to_have_attribute("data-state", "ready")
    expect(page.locator('[data-testid^="scoped-row-"]')).to_have_count(2)
    capture_workspace(page, screenshots, reports, check_overflow)
    expect(get("workspace-logout")).to_be_visible()
    page.set_viewport_size({"width": 1280, "height": 900})

    revoke()
    with page.expect_response(device_post("list", query="")) as pending:
        get("scoped-reload").click()
    assert pending.value.status in (401, 403), "Revoked device refresh was not denied"
    ended = get("workspace-ended")
    expect(ended).to_be_visible()
    expect(get("workspace-logout")).to_be_enabled()
    expect(ended).to_contain_text("다시 로그인하세요")
    expect(get("workspace-ready")).to_have_count(0)
    check_cleared(page)

    with page.expect_response(session_response(page, "current")) as current:
        with page.expect_response(session_response(page, "logout")) as logout:
            get("workspace-logout").click()
    assert logout.value.status == 401, "Revoked logout was not rejected"
    assert logout.value.request.header_value("x-rete-session-revision") == revision
    assert current.value.status == 401, "Revoked session was not confirmed absent"
    check_signin(page)
    expect(get("workspace-auth-error")).to_have_count(0)
    check_cleared(page)
