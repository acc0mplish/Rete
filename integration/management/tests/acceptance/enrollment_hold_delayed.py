"""Keep a fresh approval review open when an older hold GET finishes."""

from urllib.parse import quote

from enrollment_hold_stale import _get, _hold, _open_review, _require


HOLD_FIRST_FETCH = """() => {
    const original = window.fetch;
    let release;
    const held = new Promise(resolve => { release = resolve; });
    const gate = { matched: false, buffered: false, delivered: false };
    window.fetch = async function(input, init) {
        const request = input instanceof Request ? input : null;
        const url = new URL(request ? request.url : input, document.baseURI);
        const method = init?.method ?? request?.method ?? "GET";
        if (gate.matched || method.toUpperCase() !== "GET"
            || url.origin !== location.origin
            || url.pathname !== "/api/management/enrollment-hold") {
            return original.call(this, input, init);
        }
        gate.matched = true;
        const response = await original.call(this, input, init);
        // Finish the real HTTP response before closing the view. Buffer the body
        // so the withheld fetch can still deliver the completed reply later.
        const buffered = new Response(await response.arrayBuffer(), {
            status: response.status, statusText: response.statusText, headers: response.headers,
        });
        gate.buffered = true;
        await held;
        gate.delivered = true;
        return buffered;
    };
    gate.release = release;
    gate.restore = () => {
        window.fetch = original;
        release();
    };
    return gate;
}"""


def check_delayed_hold(page):
    """Use the stale-hold fixture on an authenticated admin's organization tab."""
    from playwright.sync_api import expect

    panel = page.get_by_test_id("enrollment-hold")
    close = panel.get_by_test_id("hold-close")
    expect(close).to_have_count(0)
    expect(page.get_by_test_id("onboarding-toggle")).to_have_attribute("aria-expanded", "false")

    gate = page.evaluate_handle(HOLD_FIRST_FETCH)
    try:
        older = _get(page, "enrollment-hold", panel.get_by_test_id("hold-load"))
        _require(older["paused"] is False and older["approved"] == 20,
                 "Unexpected hold state or approval count in first GET")
        page.wait_for_function("gate => gate.buffered", arg=gate)
        close.click()
        expect(close).to_have_count(0)

        sequence = _hold(page, expect, False, 20)
        _require(sequence == older["sequence"], "Hold sequence changed without a write")
        asset = _open_review(page, expect)
        row = page.get_by_test_id("onboarding-row").filter(
            has=page.get_by_text("기기 ID " + asset, exact=True))
        region = row.get_by_role("region", name="공개키 사전 승인")
        expect(region).to_be_visible()
        _get(page, "enrollment-proofs/" + quote(asset, safe=""),
             region.get_by_test_id("proof-toggle"))
        expect(region.get_by_test_id("proof-challenge")).to_be_visible()
        proof_state = region.get_by_test_id("proof-state")
        expect(proof_state).to_be_visible()
        proof_text = proof_state.inner_text()

        mounted = region.element_handle()
        try:
            _require(not gate.evaluate("gate => gate.delivered"),
                     "First GET was delivered before the fresh review opened")
            gate.evaluate("gate => gate.release()")
            page.wait_for_function("gate => gate.delivered", arg=gate)
            page.evaluate("() => new Promise(resolve => requestAnimationFrame("
                          "() => requestAnimationFrame(resolve)))")

            _require(mounted.evaluate("node => node.isConnected"),
                     "Delayed hold GET unmounted the fresh approval region")
            expect(region).to_be_visible()
            _require(region.evaluate("(node, original) => node === original", mounted),
                     "Delayed hold GET replaced the fresh approval region")
            expect(row.get_by_text("기기 ID " + asset, exact=True)).to_be_visible()
            expect(region.get_by_test_id("enrollment-state")).to_have_text("사전 승인됨")
            expect(proof_state).to_be_visible()
            expect(proof_state).to_have_text(proof_text)
        finally:
            mounted.dispose()
    finally:
        try:
            gate.evaluate("gate => gate.restore()")
        finally:
            gate.dispose()
