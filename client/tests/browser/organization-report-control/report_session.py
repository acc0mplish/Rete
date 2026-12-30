"""Check session reload, replacement, logout and report denial behavior."""

from playwright.sync_api import Error, expect

from session_steps import (
    SESSION_COOKIE, SESSION_PATH, check_session_response, check_signin, session_response,
)
from tab_session import check_cleared, check_secretless


def reload_scope(page):
    with page.expect_response(session_response(page, "current")) as restored:
        navigation = page.reload()
    assert navigation is not None and navigation.ok, "Report check: reload failed"
    expect(page.get_by_test_id("workspace-ready")).to_be_visible()
    try:
        return check_session_response(restored.value)
    except Error as error:
        message = str(error)
        if "Network.getResponseBody" not in message or not any(
            f"No {kind} with given identifier found" in message for kind in ("resource", "data")
        ):
            raise
    with page.expect_response(session_response(page, "current")) as rechecked:
        page.evaluate("""async (path) => {
            const response = await fetch(path, {
                method: 'POST', mode: 'cors', credentials: 'same-origin', redirect: 'error',
                headers: {'X-Rete-Workspace-Action': 'current'},
            });
            await response.arrayBuffer();
        }""", SESSION_PATH)
    return check_session_response(rechecked.value)


def replace_session(page, previous):
    with page.expect_response(session_response(page, "login")) as login:
        page.evaluate("""async ([path, revision]) => {
            const post = headers => fetch(path, {
                method: 'POST', mode: 'cors', credentials: 'same-origin', redirect: 'error', headers,
            });
            const logout = await post({
                'x-rete-workspace-action': 'logout', 'x-rete-session-revision': revision,
            });
            if (logout.status !== 204) throw new Error('Synthetic logout failed');
            const login = await post({'x-rete-workspace-action': 'login'});
            if (login.status === 200) await login.arrayBuffer();
        }""", [SESSION_PATH, previous])
    replacement = check_session_response(login.value)
    assert replacement != previous, "Report check: session scope unchanged"
    cookie = next(item for item in page.context.cookies() if item["name"] == SESSION_COOKIE)
    return replacement, cookie


def check_replacement_cookie(response, cookie):
    sent = (response.request.header_value("cookie") or "").split(";")
    assert any(item.strip() == f'{SESSION_COOKIE}={cookie["value"]}' for item in sent), (
        "Report check: replacement cookie missing from request"
    )


def logout_workspace(page, revision):
    logout = page.get_by_test_id("workspace-logout")
    expect(logout).to_be_visible()
    with page.expect_response(session_response(page, "logout")) as pending:
        logout.click()
    response = pending.value
    assert response.status == 204, "Report check: workspace logout failed"
    assert response.request.post_data is None, "Report check: logout carried a body"
    assert response.request.header_value("x-rete-session-revision") == revision, (
        "Report check: logout did not identify active revision"
    )
    assert response.header_value("set-cookie") is None, "Report check: logout mutated cookies"
    check_signin(page)
    check_cleared(page)
    check_secretless(page)
