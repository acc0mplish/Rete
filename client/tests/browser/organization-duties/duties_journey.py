"""Exercise roster and device duty screens through the real browser."""

from playwright.sync_api import expect

from journey import check_overflow
from duty_devices import open_detail as open_device_detail
from duty_roster import ALIAS, act as roster_act
from duty_traffic import Traffic
from duties_steps import (
    logout_normal, logout_revoked, open_login, reload_signed_out, reload_workspace,
    revoke_and_reload,
)
from duties_ui import (
    capture, check_absent_for_duty, check_no_admin_chrome, check_ready,
)
from session_steps import check_signin


def check(page, revoke, screenshots, *, width, duty):
    assert duty in ("roster", "devices"), "Duties check: invalid duty"
    page.set_viewport_size({"width": width, "height": 900})
    traffic = Traffic(page, duty)
    get = page.get_by_test_id

    check_signin(page)
    check_overflow(page, width)
    assert traffic.duties_count() == 0, "Duties check: duty requested before sign-in"
    assert traffic.panel_count() == 0, "Duties check: panel requested before sign-in"
    traffic.assert_routes()

    if duty == "roster":
        revision, session = open_login(
            page, traffic, duty, width, team=None, alias=None, persisted=False,
        )
    else:
        revision, session = open_login(page, traffic, duty, width)
    assert traffic.duties_count() == 1, "Duties check: duty request count after sign-in"
    traffic.assert_routes()

    if duty == "roster":
        expect(get("team-choice-viewer")).to_have_value("")
        expect(get("team-alias-viewer")).to_have_value("")
        roster_act(page, revision, session)
    else:
        open_device_detail(page, revision, session)
    assert traffic.duties_count() == 1, "Duties check: repeated duty request during actions"
    check_no_admin_chrome(page)
    check_absent_for_duty(page, duty)
    check_overflow(page, width)
    capture(page, screenshots, duty, width)
    traffic.assert_routes()
    url = page.url

    if duty == "roster":
        reload_workspace(
            page, traffic, duty, width, revision, session,
            team="second", alias=ALIAS, persisted=True,
        )
    else:
        reload_workspace(page, traffic, duty, width, revision, session)
    assert traffic.duties_count() == 2, "Duties check: duty request count after refresh"
    traffic.assert_routes()

    logout_normal(page, traffic, duty, revision)
    assert traffic.duties_count() == 2, "Duties check: duty request count after logout"
    page.set_viewport_size({"width": width, "height": 900})
    check_signin(page)
    check_overflow(page, width)
    traffic.assert_routes()

    if duty == "roster":
        next_revision, next_session = open_login(
            page, traffic, duty, width, team="second", alias=ALIAS, persisted=True,
        )
    else:
        next_revision, next_session = open_login(page, traffic, duty, width)
    assert next_revision != revision, "Duties check: sign-in reused a revoked revision"
    assert next_session["value"] != session["value"], "Duties check: sign-in reused a cookie"
    assert traffic.duties_count() == 3, "Duties check: duty request count after new sign-in"
    traffic.assert_routes()

    revoke_and_reload(page, traffic, revoke, duty, next_revision, next_session)
    assert traffic.duties_count() == 3, "Duties check: duty requested after revocation"
    check_no_admin_chrome(page)
    check_absent_for_duty(page, duty)
    check_overflow(page, width)
    traffic.assert_routes()

    logout_revoked(page, traffic, duty, next_revision)
    assert traffic.duties_count() == 3, "Duties check: duty requested on revoked logout"
    check_overflow(page, width)
    traffic.assert_routes()

    reload_signed_out(page, traffic, duty, url)
    assert traffic.duties_count() == 3, "Duties check: duty requested while signed out"
    traffic.assert_routes()
