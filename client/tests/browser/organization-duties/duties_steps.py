"""Open, reload, logout and revoke the synthetic duty workspace."""

from playwright.sync_api import expect

from duty_devices import LIST as DEVICE_LIST, check_snapshot as check_device
from duty_roster import check_load as check_team, check_persisted as roster_persisted
from duty_traffic import duties_response, panel_response
from duties_ui import check_cleared_duty, check_ready
from duties_wire import check_duties_response
from session_steps import check_session_response, check_signin, login, logout_session, session_response


def check_panel(page, response, duty, revision, session, *, team=None, alias=None):
    if duty == "roster":
        check_team(page, response, revision, session, team, alias)
    else:
        check_device(page, response, revision, session, DEVICE_LIST)


def open_login(page, traffic, duty, width, *, team=None, alias=None, persisted=False):
    mark = traffic.mark()
    with page.expect_response(duties_response(page)) as duty_pending:
        with page.expect_response(panel_response(page, duty)) as panel_pending:
            revision, session = login(page)
    check_duties_response(page, duty_pending.value, revision, session, duty)
    check_panel(page, panel_pending.value, duty, revision, session, team=team, alias=alias)
    check_ready(page, duty, width, revision, session)
    traffic.check_opening(mark, revision, session, duty)
    traffic.assert_routes()
    if duty == "roster" and persisted:
        roster_persisted(page)
    return revision, session


def reload_workspace(page, traffic, duty, width, revision, session, *, team=None, alias=None, persisted=False):
    url = page.url
    mark = traffic.mark()
    with page.expect_response(duties_response(page)) as duty_pending:
        with page.expect_response(session_response(page, "current")) as restored:
            with page.expect_response(panel_response(page, duty)) as panel_pending:
                navigation = page.reload(wait_until="commit")
    assert navigation is not None and navigation.status == 200 and page.url == url, (
        "Duties check: workspace reload failed"
    )
    assert navigation.request.header_value("x-rete-bootstrap") is None, (
        "Duties check: bootstrap nonce replayed"
    )
    assert navigation.header_value("set-cookie") is None, (
        "Duties check: reload reissued the session cookie"
    )
    assert check_session_response(restored.value) == revision, (
        "Duties check: reload changed the session revision"
    )
    check_duties_response(page, duty_pending.value, revision, session, duty)
    check_panel(page, panel_pending.value, duty, revision, session, team=team, alias=alias)
    check_ready(page, duty, width, revision, session)
    traffic.check_opening(mark, revision, session, duty)
    traffic.assert_routes()
    if duty == "roster" and persisted:
        roster_persisted(page)


def logout_normal(page, traffic, duty, revision):
    before = traffic.duties_count()
    logout_session(page, revision)
    assert traffic.duties_count() == before, "Duties check: duty requested after logout"
    check_cleared_duty(page, duty)


def revoke_and_reload(page, traffic, revoke, duty, revision, session):
    revoke()
    with page.expect_response(panel_response(page, duty)) as rejected:
        page.get_by_test_id("team-reload" if duty == "roster" else "scoped-reload").click()
    response = rejected.value
    assert response.status in (401, 403), "Duties check: revoked refresh was not denied"
    assert response.header_value("set-cookie") is None, "Duties check: denial mutated cookies"
    get = page.get_by_test_id
    expect(get("workspace-ended")).to_be_visible()
    expect(get("workspace-ready")).to_have_count(0)
    expect(get("workspace-logout")).to_be_enabled()
    expect(get("workspace-ended")).to_contain_text("다시 로그인하세요")
    content = page.content()
    assert revision not in content, "Duties check: revoked revision appears in markup"
    assert session["value"] not in content, "Duties check: revoked cookie appears in markup"
    check_cleared_duty(page, duty)


def logout_revoked(page, traffic, duty, revision):
    before = traffic.duties_count()
    with page.expect_response(session_response(page, "current")) as current:
        with page.expect_response(session_response(page, "logout")) as logout:
            page.get_by_test_id("workspace-logout").click()
    assert logout.value.status == 401, "Duties check: revoked logout was not rejected"
    assert logout.value.request.header_value("x-rete-session-revision") == revision, (
        "Duties check: revoked logout revision"
    )
    assert logout.value.header_value("set-cookie") is None, (
        "Duties check: failed logout mutated cookies"
    )
    assert current.value.status == 401, "Duties check: revoked session was not confirmed absent"
    assert traffic.duties_count() == before, "Duties check: duty requested on revoked logout"
    check_signin(page)
    expect(page.get_by_test_id("workspace-auth-error")).to_have_count(0)
    check_cleared_duty(page, duty)


def reload_signed_out(page, traffic, duty, url):
    before = traffic.duties_count()
    with page.expect_response(session_response(page, "current")) as rechecked:
        navigation = page.reload(wait_until="commit")
    assert navigation is not None and navigation.status == 200 and page.url == url, (
        "Duties check: signed-out reload failed"
    )
    assert navigation.request.header_value("x-rete-bootstrap") is None, (
        "Duties check: signed-out bootstrap replay"
    )
    assert navigation.header_value("set-cookie") is None, (
        "Duties check: signed-out reload reissued cookies"
    )
    assert rechecked.value.status == 401, "Duties check: revoked login was not denied on reload"
    assert traffic.duties_count() == before, "Duties check: duty requested while signed out"
    check_signin(page)
    check_cleared_duty(page, duty)
