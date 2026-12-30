"""Shared-profile recovery and logout across real workspace tabs."""

from playwright.sync_api import expect

from session_steps import (
    LAUNCH_COOKIE, SESSION_PATH, capture_signin, check_old_cookie_denied, check_session_response,
    check_signin, login, logout_session, session_response,
)
from workspace_reports import REPORTS

CLEARED = (
    "team-panel", "team-row-viewer", "team-choice-viewer", "scoped-devices",
    "scoped-row-alpha", "scoped-row-beta", "scoped-detail", "scoped-preview", "scoped-export",
)


def check_secretless(page):
    assert page.evaluate("() => document.cookie === ''"), "Session cookie is visible to page script"
    assert "__Host-rete-session=" not in page.content(), "Session cookie appears in markup"


def check_cleared(page):
    expect(page.locator(REPORTS)).to_have_count(0)
    for test_id in CLEARED:
        expect(page.get_by_test_id(test_id)).to_have_count(0)
    check_secretless(page)


def recover_session(other, revision, check_overflow):
    get = other.get_by_test_id
    other.bring_to_front()
    check_signin(other)
    with other.expect_response(session_response(other, "login")) as conflict:
        get("workspace-login").click()
    assert conflict.value.status == 409, "Expected a shared-session login conflict"
    expect(get("workspace-auth-error")).to_be_visible()
    expect(get("workspace-login")).to_have_count(0)
    current = get("workspace-current")
    expect(current).to_be_visible()
    expect(current).to_be_enabled()
    expect(current).to_have_accessible_name("세션 다시 확인")
    check_cleared(other)
    check_overflow(other, 320)

    with other.expect_response(session_response(other, "current")) as restored:
        current.click()
    assert check_session_response(restored.value) == revision, "Recovered a different session"
    for test_id in ("workspace-ready", "team-row-viewer", "scoped-row-alpha", "scoped-row-beta"):
        expect(get(test_id)).to_be_visible()
    check_secretless(other)


def hold_first_current(late, page):
    # Hold the real HTTPS response at the fetch boundary before sign-in.
    late.bring_to_front()
    late.add_init_script("""{
        const original = window.fetch.bind(window);
        window.fetch = async (url, init) => {
            if (new Headers(init?.headers).get('x-rete-workspace-action') !== 'current')
                return original(url, init);
            window.fetch = original;
            const response = await original(url, init);
            await new Promise(resolve => { window.releaseCurrent = resolve; });
            return response;
        };
    }""")
    with late.expect_response(session_response(page, "current")) as pending:
        late.goto(page.url)
    assert pending.value.status == 401, "Expected initial unauthenticated current"
    late.wait_for_function("typeof window.releaseCurrent === 'function'")


def logout_with_late_current(page, late, revision):
    settled = False

    def pause_logout(route):
        nonlocal settled
        if route.request.header_value("x-rete-workspace-action") != "logout":
            route.continue_()
            return
        # Queue a marker behind any invalidation emitted by the delayed 401.
        page.evaluate("""() => {
            const channel = new BroadcastChannel('rete-organization-workspace');
            channel.onmessage = ({data}) => {
                if (data === 'settled') {
                    window.currentSettled = true;
                    channel.close();
                }
            };
        }""")
        late.evaluate("() => window.releaseCurrent()")
        check_signin(late)
        late.evaluate("""() => {
            const channel = new BroadcastChannel('rete-organization-workspace');
            channel.postMessage('settled');
            channel.close();
        }""")
        page.wait_for_function("window.currentSettled === true", timeout=2000)
        expect(page.get_by_test_id("workspace-logout")).to_be_disabled(timeout=1000)
        settled = True
        route.continue_()

    url = page.url.rstrip("/") + SESSION_PATH
    page.route(url, pause_logout)
    try:
        logout_session(page, revision)
        assert settled, "Logout bypassed the delayed current response"
    finally:
        page.unroute(url, pause_logout)


def exercise_session(page, screenshots, check_overflow):
    capture_signin(page, screenshots, check_overflow)
    assert {cookie["name"] for cookie in page.context.cookies()} == {LAUNCH_COOKIE}, (
        "Workspace session issued before manual sign-in"
    )
    other = page.context.new_page()
    late = page.context.new_page()
    failures = []
    try:
        other.on("pageerror", lambda _: failures.append(True))
        other.on("download", lambda _: failures.append(True))
        other.set_viewport_size({"width": 320, "height": 900})
        opened = other.goto(page.url)
        assert opened is not None and opened.status == 200 and other.url == page.url
        assert opened.request.header_value("x-rete-bootstrap") is None, "Bootstrap nonce replayed"
        check_signin(other)
        late.on("pageerror", lambda _: failures.append(True))
        late.on("download", lambda _: failures.append(True))
        hold_first_current(late, page)
        page.bring_to_front()
        check_signin(page)
        revision, session = login(page)
        recover_session(other, revision, check_overflow)

        page.bring_to_front()
        logout_with_late_current(page, late, revision)
        other.bring_to_front()
        check_signin(other)
        check_cleared(other)
    finally:
        late.close()
        other.close()
        page.bring_to_front()
    assert not failures, "Unexpected workspace tab error or download"
    check_old_cookie_denied(page, session)
    with page.expect_response(session_response(page, "current")) as reloaded:
        page.reload()
    assert reloaded.value.status == 401, "Reload restored a revoked workspace session"
    check_signin(page)
    page.set_viewport_size({"width": 1280, "height": 900})
    next_revision, next_session = login(page)
    assert next_revision != revision, "Sign-in reused a revoked revision"
    assert next_session["value"] != session["value"], "Sign-in reused a revoked session cookie"
    return next_revision
