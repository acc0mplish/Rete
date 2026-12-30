"""Replace the browser session without notifying the mounted workspace."""

from playwright.sync_api import expect

from role_wire import check_wire, reload_scope, role_response
from session_steps import SESSION_COOKIE, SESSION_PATH, check_session_response, session_response
from tab_session import check_cleared

ROLE_CONTROLS = '[data-testid^="role-"]'


def check_session_replacement(page, binding, revision):
    get = page.get_by_test_id
    previous = binding["scopeRevision"]
    expect(get("role-panel-viewer")).to_be_visible()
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
    assert replacement != previous, "Role check: session scope unchanged"
    cookie = next(item for item in page.context.cookies() if item["name"] == SESSION_COOKIE)

    expect(get("workspace-ready")).to_be_visible()
    expect(get("role-remove-viewer-device.read")).to_be_visible()
    expect(get("scoped-detail")).to_be_visible()
    with page.expect_response(role_response(page, "inspect")) as rejected:
        get("role-review-viewer").click()
    response = rejected.value
    assert response.status == 403, "Role check: expected forbidden after session replacement"
    check_wire(page, response, binding)
    sent = (response.request.header_value("cookie") or "").split(";")
    assert any(item.strip() == f'{SESSION_COOKIE}={cookie["value"]}' for item in sent), (
        "Role check: replacement cookie missing from inspection"
    )
    expect(get("workspace-ended")).to_be_visible()
    expect(get("workspace-ready")).to_have_count(0)
    expect(page.locator(ROLE_CONTROLS)).to_have_count(0)
    check_cleared(page)
    markup = page.content()
    assert previous not in markup and revision not in markup, "Role check: stale revision retained"
    assert reload_scope(page) == replacement, "Role check: replacement session not restored"
    expect(get("role-panel-viewer")).to_have_count(0)
    return replacement
