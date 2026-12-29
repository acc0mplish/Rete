"""Exercise delayed rollout filter denials on the seeded organization page."""

from playwright.sync_api import expect

from trust_rollout_filter import PATH, check_page


FILTER_GATE = """({ path, status }) => {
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
            if (url.pathname === path && url.searchParams.get("status") === "previous" && !gate.pending) {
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


def check_filter_access(page, status, mode):
    """Start with a fresh signed-in admin on Organization, rollout closed."""
    assert status in (401, 403), "Expected HTTP 401 or 403"
    assert mode in ("switch", "replace", "close"), "Unknown filter access mode"
    nav = page.get_by_test_id("nav-organization")
    logout = page.get_by_test_id("logout")
    login = page.get_by_test_id("login-view")
    toggle = page.get_by_test_id("trust-rollout-toggle")
    panel = page.get_by_test_id("trust-rollout")
    expect(toggle).to_have_attribute("aria-expanded", "false")
    expect(panel).to_be_hidden()
    check_page(page, toggle.click, None, 0, range(1, 21))

    gate = page.evaluate_handle(FILTER_GATE, {"path": PATH, "status": status})
    try:
        panel.get_by_test_id("trust-rollout-filter-previous").click()
        page.wait_for_function("gate => gate.pending", arg=gate)
        if mode == "switch":
            unexpected = panel.get_by_test_id("trust-rollout-filter-unexpected")
            check_page(page, unexpected.click, "unexpected", 0, (43,))
        elif mode == "close":
            toggle.click()
        else:
            previous = nav.element_handle()
            try:
                gate.evaluate("gate => gate.focus()")
                page.wait_for_function("gate => gate.replaced", arg=gate)
                page.wait_for_function("node => !node.isConnected", arg=previous)
            finally:
                previous.dispose()

        if mode != "switch":
            expect(toggle).to_have_attribute("aria-expanded", "false")
            expect(toggle).to_be_enabled()
            expect(panel).to_be_hidden()
        expect(nav).to_be_visible()
        expect(logout).to_be_visible()
        assert not gate.evaluate("gate => gate.delivered"), "Filter denial arrived early"
        gate.evaluate("gate => gate.release()")
        page.wait_for_function("gate => gate.delivered", arg=gate)
        page.evaluate("() => new Promise(resolve => requestAnimationFrame("
                      "() => requestAnimationFrame(resolve)))")

        if mode == "replace":
            expect(login).to_have_count(0)
            expect(nav).to_be_visible()
            expect(logout).to_be_visible()
            expect(toggle).to_be_enabled()
            expect(toggle).to_have_attribute("aria-expanded", "false")
            expect(panel).to_be_hidden()
        else:
            expect(login).to_have_attribute("data-state", "signed-out" if status == 401 else "forbidden")
            expect(login).to_be_visible()
            expect(panel).to_have_count(0)
            expect(toggle).to_have_count(0)
            expect(nav).to_have_count(0)
            expect(logout).to_have_count(0)
    finally:
        try:
            gate.evaluate("gate => gate.restore()")
        finally:
            gate.dispose()
