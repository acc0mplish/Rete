"""Check stale-session recovery on a freshly signed-in OIDC admin page."""

from enrollment_hold import HOLD_PATH, is_hold, open_confirmation, read_state, require


HOLD_SESSION_MOCK = """async path => {
    const original = window.fetch;
    const header = "X-Rete-Session-Revision";
    const currentSession = async () => {
        const response = await original.call(window, "/api/management/me", { cache: "no-store" });
        return response.ok ? response.headers.get(header) : null;
    };
    const revision = await currentSession();
    const mock = {
        valid: revision !== null && /^[0-9a-f]{32}$/.test(revision),
        posts: 0,
        matched: false,
        sameSession: async () => (await currentSession()) === revision,
        restore: () => { window.fetch = original; },
    };
    window.fetch = async function(input, init) {
        const request = input instanceof Request ? input : null;
        const url = new URL(request ? request.url : input, document.baseURI);
        const method = init?.method ?? request?.method ?? "GET";
        if (url.origin !== location.origin || url.pathname !== path
            || method.toUpperCase() !== "POST") {
            return original.call(this, input, init);
        }
        const headers = new Headers(init?.headers ?? request?.headers);
        mock.posts += 1;
        mock.matched = mock.valid && headers.get(header) === revision;
        return Response.json({ code: "stale-session" }, { status: 409 });
    };
    return mock;
}"""


def check_hold_session(page):
    """Use the organization tab with the hold panel closed and registration active."""
    from playwright.sync_api import expect

    panel = page.get_by_test_id("enrollment-hold")
    expect(panel.get_by_test_id("hold-close")).to_have_count(0)

    mock = page.evaluate_handle(HOLD_SESSION_MOCK, HOLD_PATH)
    try:
        require(mock.evaluate("mock => mock.valid"), "Management GET /me lacks a valid session revision")
        with page.expect_response(lambda response: is_hold(response.request, "GET")) as pending:
            panel.get_by_test_id("hold-load").press("Enter")
        response = pending.value
        require(response.status == 200, "Enrollment hold GET failed")
        _, paused = read_state(response, "Enrollment hold GET response is invalid")
        require(not paused, "Enrollment hold requires an initially unpaused organization")

        confirm, _ = open_confirmation(panel, expect, "pause")
        require(mock.evaluate("mock => mock.posts === 0"), "Enrollment hold posted before confirmation")
        confirm.press("Enter")

        recovery = panel.get_by_role("alert").filter(has_text="로그인 세션").filter(has_text="새로고침")
        expect(recovery).to_be_visible()
        expect(confirm).to_be_hidden()
        close = panel.get_by_test_id("hold-close")
        close.press("Enter")
        expect(close).to_have_count(0)
        expect(recovery).to_be_hidden()
        panel.get_by_test_id("hold-load").press("Enter")
        expect(close).to_be_visible()
        expect(recovery).to_be_visible()
        expect(panel.get_by_test_id("hold-pause")).to_be_hidden()
        expect(panel.get_by_test_id("hold-resume")).to_be_hidden()
        expect(confirm).to_be_hidden()
        require(mock.evaluate("mock => mock.matched"), "Enrollment hold POST session header differs from GET /me")
        require(mock.evaluate("mock => mock.sameSession()"), "Enrollment hold recovery did not keep the login")
        expect(page.get_by_test_id("logout")).to_be_visible()
        expect(page.get_by_test_id("nav-organization")).to_be_visible()
        expect(page.get_by_test_id("login-view")).to_have_count(0)
        require(mock.evaluate("mock => mock.posts === 1"), "Enrollment hold must send exactly one POST")
    finally:
        try:
            mock.evaluate("mock => mock.restore()")
        finally:
            mock.dispose()
