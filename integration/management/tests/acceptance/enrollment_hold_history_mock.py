"""Inject hold reads in the browser without changing the server fixture."""

import json

from enrollment_hold import check_fit, require

FETCH_GATE = """({ holdPath, historyPath, responses }) => {
    const original = window.fetch;
    let release;
    const held = new Promise(resolve => { release = resolve; });
    const gate = { calls: 0, pending: false, delivered: false };
    window.fetch = async function(input, init) {
        const request = input instanceof Request ? input : null;
        const url = new URL(request ? request.url : input, document.baseURI);
        const method = init?.method ?? request?.method ?? "GET";
        if (url.origin !== location.origin || method.toUpperCase() !== "GET") {
            return original.call(this, input, init);
        }
        let body;
        if (url.pathname === holdPath && gate.calls === 3) {
            body = responses.state;
        } else if (url.pathname === historyPath) {
            switch (++gate.calls) {
                case 1:
                    gate.pending = true;
                    // Deliver even if closing the view aborts the request signal.
                    await held;
                    body = responses.delayed;
                    gate.delivered = true;
                    break;
                case 2:
                    body = responses.malformed;
                    break;
                case 3:
                    body = responses.duplicate;
                    break;
                case 4:
                    body = responses.empty;
                    break;
                default:
                    throw new Error("Unexpected hold history GET");
            }
        } else {
            return original.call(this, input, init);
        }
        return new Response(body, { headers: { "Content-Type": "application/json" } });
    };
    gate.release = release;
    gate.restore = () => {
        window.fetch = original;
        release();
    };
    return gate;
}"""


def check_history_responses(page, panel, expect, hold_path, history_path, state, history):
    load = panel.get_by_test_id("hold-history-load")
    close = panel.get_by_test_id("hold-history-close")
    rows = panel.get_by_test_id("hold-history-row")
    empty = panel.get_by_test_id("hold-history-empty")
    error = panel.get_by_test_id("hold-history-error")
    hold_load = panel.get_by_test_id("hold-load")
    zero_state = dict(state, sequence=0, changedAt=None, paused=False)
    gate = page.evaluate_handle(FETCH_GATE, {
        "holdPath": hold_path,
        "historyPath": history_path,
        "responses": {
            "state": json.dumps(zero_state),
            "delayed": json.dumps(history),
            "malformed": json.dumps(dict(history, events=None)),
            "duplicate": f'{{"sequence":{history["sequence"]},' + json.dumps(history)[1:],
            "empty": json.dumps(dict(history, sequence=0, events=[])),
        },
    })
    try:
        load.press("Enter")
        page.wait_for_function("gate => gate.pending", arg=gate)
        close.press("Enter")
        expect(close).to_be_hidden()
        require(not gate.evaluate("gate => gate.delivered"), "History reply arrived before close")

        # A newly opened view must keep its own result when the old reply arrives.
        load.press("Enter")
        expect(error).to_be_visible()
        gate.evaluate("gate => gate.release()")
        page.wait_for_function("gate => gate.delivered", arg=gate)
        page.evaluate("() => new Promise(resolve => requestAnimationFrame("
                      "() => requestAnimationFrame(resolve)))")
        expect(error).to_be_visible()
        expect(rows).to_have_count(0)
        expect(empty).to_be_hidden()
        check_fit(panel)

        close.press("Enter")
        expect(error).to_be_hidden()
        load.press("Enter")
        expect(error).to_be_visible()
        expect(rows).to_have_count(0)
        expect(empty).to_be_hidden()
        close.press("Enter")
        expect(error).to_be_hidden()

        hold_load.press("Enter")
        expect(load).to_be_enabled()
        load.press("Enter")
        expect(empty).to_be_visible()
        expect(rows).to_have_count(0)
        expect(error).to_be_hidden()
        check_fit(panel)
        close.press("Enter")
        expect(empty).to_be_hidden()
        require(gate.evaluate("gate => gate.calls") == 4, "Unexpected mock history GET count")
    finally:
        try:
            gate.evaluate("gate => gate.restore()")
        finally:
            gate.dispose()
