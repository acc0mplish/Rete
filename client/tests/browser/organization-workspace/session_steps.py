"""Check the manual synthetic sign-in and server-side logout over Chromium HTTPS."""

import os
import re

from playwright.sync_api import expect

from team_https_process import _object

SESSION_PATH = "/synthetic/organization/session"
DEVICE_PATH = "/synthetic/organization/devices"
SESSION_COOKIE = "__Host-rete-session"
LAUNCH_COOKIE = "__Secure-rete-launch"


def session_response(page, action):
    url = page.url.rstrip("/") + SESSION_PATH
    return lambda response: (
        response.url == url and response.request.method == "POST"
        and response.request.header_value("x-rete-workspace-action") == action
    )


def check_session_response(response):
    assert response.status == 200, "Workspace session request failed"
    media_type = response.header_value("content-type") or ""
    assert media_type.split(";", 1)[0].strip().lower() == "application/json", (
        "Unexpected workspace session media type"
    )
    assert response.header_value("cache-control") == "no-store", "Workspace session is cacheable"
    assert response.request.post_data is None, "Workspace session request carried a body"
    assert response.request.header_value("x-rete-session-revision") is None, (
        "Non-logout request sent a revision"
    )
    payload = _object(response.body())
    revision = payload.get("scopeRevision")
    assert payload.keys() == {"scopeRevision"} and isinstance(revision, str) and re.fullmatch(
        r"[0-9a-f]{32}", revision
    ), "Invalid workspace session response"
    return revision


def check_signin(page):
    get = page.get_by_test_id
    expect(get("workspace-signin")).to_be_visible()
    expect(get("workspace-login")).to_be_enabled()
    expect(get("workspace-auth-error")).to_be_hidden()
    for test_id in ("workspace-ready", "workspace-ended", "team-panel", "scoped-devices"):
        expect(get(test_id)).to_have_count(0)
    expect(page.locator("input, textarea, select, [contenteditable=true]")).to_have_count(0)
    assert page.evaluate("document.cookie === ''"), "Workspace cookie is script-visible"


def check_signin_bounds(page, width, height):
    signin = page.get_by_test_id("workspace-signin")
    button = signin.get_by_role("button").and_(page.get_by_test_id("workspace-login"))
    status = signin.locator(".org-login__brand span")
    expect(button).to_have_accessible_name(re.compile(r"\S"))

    bounds = signin.evaluate("""signin => {
        const {x, y, width, height} = signin.getBoundingClientRect();
        const {scrollWidth, scrollHeight} = document.scrollingElement;
        const root = document.documentElement;
        return {
            signin: [x, y, width, height],
            viewport: [root.clientWidth, root.clientHeight],
            scroll: [scrollWidth, scrollHeight],
        };
    }""")
    assert bounds["signin"] == [0, 0, width, height], f"Login does not fill viewport: {bounds}"
    assert bounds["viewport"] == bounds["scroll"] == [width, height], (
        f"Unexpected login page overflow: {bounds}"
    )
    for label, locator in (("button", button), ("status", status)):
        expect(locator).to_be_visible()
        box = locator.bounding_box()
        assert box is not None and (
            0 <= box["x"] < box["x"] + box["width"] <= width
            and 0 <= box["y"] < box["y"] + box["height"] <= height
        ), f"Login {label} is outside the {width}x{height} viewport: {box}"


def capture_signin(page, screenshots, check_overflow):
    height = 900
    for width in (1280, 320):
        page.set_viewport_size({"width": width, "height": height})
        check_signin(page)
        check_overflow(page, width)
        check_signin_bounds(page, width, height)
        if screenshots is not None:
            image = page.screenshot(animations="disabled", full_page=True)
            path = screenshots / f"workspace-login-ko-{width}.png"
            with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as output:
                output.write(image)
    page.set_viewport_size({"width": 1280, "height": 900})


def login(page):
    with page.expect_response(session_response(page, "login")) as pending:
        page.get_by_test_id("workspace-login").click()
    revision = check_session_response(pending.value)
    expect(page.get_by_test_id("workspace-ready")).to_be_visible()
    cookies = page.context.cookies()
    sessions = [cookie for cookie in cookies if cookie["name"] == SESSION_COOKIE]
    assert len(sessions) == 1 and {cookie["name"] for cookie in cookies} == {
        SESSION_COOKIE, LAUNCH_COOKIE,
    }, "Unexpected cookies after sign-in"
    session = sessions[0]
    assert re.fullmatch(r"[A-Za-z0-9_-]{43}", session["value"]), "Invalid opaque session cookie"
    assert session["domain"] == "127.0.0.1" and session["path"] == "/"
    assert session["secure"] and session["httpOnly"] and session["sameSite"] == "Strict"
    assert page.evaluate("document.cookie === ''"), "Workspace cookie is script-visible"
    assert all(cookie["value"] not in page.content() for cookie in cookies), (
        "Workspace credential appears in markup"
    )
    return revision, session


def check_old_cookie_denied(page, session):
    # Restore the captured cookie in the private browser jar, then let Chromium send it.
    page.context.add_cookies([session])
    probes = (
        (SESSION_PATH, {"X-Rete-Workspace-Action": "current"}, None, (401,)),
        (DEVICE_PATH, {"X-Rete-Device-Action": "review", "Content-Type": "application/json"},
         '{"action":"list","query":""}', (401, 403)),
    )
    for path, headers, body, denied in probes:
        url = page.url.rstrip("/") + path
        with page.expect_response(lambda response: response.url == url) as pending:
            page.evaluate("""async ({path, headers, body}) => {
                const response = await fetch(path, {
                    method: 'POST', mode: 'cors', credentials: 'same-origin',
                    redirect: 'error', headers, body,
                });
                await response.arrayBuffer();
            }""", {"path": path, "headers": headers, "body": body})
        response = pending.value
        sent = (response.request.header_value("cookie") or "").split(";")
        assert any(item.strip() == f'{SESSION_COOKIE}={session["value"]}' for item in sent), (
            "Revoked cookie was not sent to the HTTPS server"
        )
        assert response.status in denied, "HTTPS server accepted the revoked workspace cookie"
        assert response.header_value("set-cookie") is None, "Denial mutated workspace cookies"


def logout_session(page, revision):
    page.set_viewport_size({"width": 320, "height": 900})
    logout = page.get_by_test_id("workspace-logout")
    expect(logout).to_be_visible()
    with page.expect_response(session_response(page, "logout")) as pending:
        logout.click()
    response = pending.value
    assert response.status == 204, "Workspace logout failed"
    assert response.request.post_data is None, "Workspace logout carried a body"
    assert response.request.header_value("x-rete-session-revision") == revision, (
        "Logout did not identify the active session revision"
    )
    assert response.header_value("set-cookie") is None, "Logout mutated workspace cookies"
    check_signin(page)
