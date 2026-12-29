"""Exercise delayed history access failures on a fresh admin organization page."""

from enrollment_hold import HOLD_PATH, require
from enrollment_hold_history import HISTORY_PATH, read_get


HISTORY_GATE = """({ path, status }) => {
    const original = window.fetch;
    let release;
    const held = new Promise(resolve => { release = resolve; });
    const gate = { pending: false, delivered: false, replaced: false, release };
    let replace = false;
    gate.focus = () => {
        replace = true;
        window.dispatchEvent(new Event("focus"));
    };
    window.fetch = async function(input, init) {
        const request = input instanceof Request ? input : null;
        const url = new URL(request ? request.url : input, document.baseURI);
        const method = init?.method ?? request?.method ?? "GET";
        if (url.origin === location.origin && method.toUpperCase() === "GET") {
            if (url.pathname === path && !gate.pending) {
                gate.pending = true;
                // Ignore cancellation so the old caller still receives the denial.
                await held;
                const code = status === 401 ? "unauthenticated" : "forbidden";
                const response = Response.json({ code }, { status });
                gate.delivered = true;
                return response;
            }
            if (replace && url.pathname === "/api/management/me") {
                replace = false;
                const response = await original.call(this, input, init);
                const headers = new Headers(response.headers);
                const key = "X-Rete-Session-Revision";
                const revision = headers.get(key);
                if (!response.ok || !/^[0-9a-f]{32}$/.test(revision)) return response;
                headers.set(key, (revision[0] === "0" ? "1" : "0") + revision.slice(1));
                gate.replaced = true;
                return new Response(response.body, { status: response.status, headers });
            }
        }
        return original.call(this, input, init);
    };
    gate.restore = () => {
        window.fetch = original;
        release();
    };
    return gate;
}"""


def check_history_access(page, status, mode):
    """Close just history or replace the same login before releasing a denial."""
    from playwright.sync_api import expect

    require(status in (401, 403), "Expected history status 401 or 403")
    require(mode in ("close", "replace"), "Expected close or replace mode")
    panel = page.get_by_test_id("enrollment-hold")
    nav = page.get_by_test_id("nav-organization")
    logout = page.get_by_test_id("logout")
    login = page.get_by_test_id("login-view")
    hold_close = panel.get_by_test_id("hold-close")
    history_close = panel.get_by_test_id("hold-history-close")
    expect(hold_close).to_have_count(0)
    read_get(page, HOLD_PATH, panel.get_by_test_id("hold-load"))
    history_load = panel.get_by_test_id("hold-history-load")
    expect(history_load).to_be_enabled()

    gate = page.evaluate_handle(HISTORY_GATE, {"path": HISTORY_PATH, "status": status})
    try:
        history_load.press("Enter")
        page.wait_for_function("gate => gate.pending", arg=gate)
        expect(history_close).to_be_visible()
        if mode == "close":
            history_close.press("Enter")
            expect(history_close).to_have_count(0)
            expect(hold_close).to_be_visible()
        else:
            previous = nav.element_handle()
            try:
                gate.evaluate("gate => gate.focus()")
                page.wait_for_function("gate => gate.replaced", arg=gate)
                page.wait_for_function("node => !node.isConnected", arg=previous)
            finally:
                previous.dispose()
            expect(panel.get_by_test_id("hold-load")).to_be_enabled()
            expect(hold_close).to_have_count(0)

        expect(nav).to_be_visible()
        expect(logout).to_be_visible()
        require(not gate.evaluate("gate => gate.delivered"), "History denial arrived early")
        gate.evaluate("gate => gate.release()")
        page.wait_for_function("gate => gate.delivered", arg=gate)
        page.evaluate("() => new Promise(resolve => requestAnimationFrame("
                      "() => requestAnimationFrame(resolve)))")

        if mode == "close":
            expect(login).to_have_attribute("data-state", "signed-out" if status == 401 else "forbidden")
            expect(login).to_be_visible()
            expect(panel).to_have_count(0)
            expect(nav).to_have_count(0)
            expect(logout).to_have_count(0)
        else:
            expect(login).to_have_count(0)
            expect(nav).to_be_visible()
            expect(logout).to_be_visible()
            expect(panel.get_by_test_id("hold-load")).to_be_enabled()
            expect(hold_close).to_have_count(0)
    finally:
        try:
            gate.evaluate("gate => gate.restore()")
        finally:
            gate.dispose()
