"""Check that a cancelled, parsed device response cannot replace another detail."""

import re

from check import API, require
from tags import device_row


ORIGIN = "https://console.localhost:9443"

HOLD_DETAIL_JSON = """expectedUrl => {
    const nativeFetch = window.fetch;
    let release;
    const held = new Promise(resolve => { release = resolve; });
    const gate = { parsed: false, delivered: false, signal: null };
    let active = true;
    let restoreJson;
    window.fetch = async function(input, init) {
        const url = new URL(input instanceof Request ? input.url : input, document.baseURI);
        const method = init?.method ?? (input instanceof Request ? input.method : "GET");
        if (url.href !== expectedUrl || method.toUpperCase() !== "GET" || gate.signal) {
            return nativeFetch.call(this, input, init);
        }
        gate.signal = init?.signal ?? (input instanceof Request ? input.signal : null);
        const response = await nativeFetch.call(this, input, init);
        if (!active) return response;
        const nativeJson = response.json;
        restoreJson = () => { delete response.json; };
        response.json = async function() {
            const body = await nativeJson.call(this);
            gate.revision = body?.scopeRevision;
            gate.deviceId = body?.device?.id;
            gate.deviceName = body?.device?.name;
            gate.parsed = true;
            await held;
            gate.delivered = true;
            return body;
        };
        return response;
    };
    gate.release = release;
    gate.restore = () => {
        active = false;
        window.fetch = nativeFetch;
        restoreJson?.();
        release();
    };
    return gate;
}"""


def open_detail(page, device_id, revision):
    url = ORIGIN + API + "/clients/" + device_id
    with page.expect_response(lambda response: (
        response.url == url and response.request.method == "GET"
    )) as received:
        device_row(page, device_id).get_by_test_id("open-device").click()
    response = received.value
    request = response.request
    require(request.url == url and response.status == 200
            and request.header_value("x-rete-scope-revision") == revision,
            "Unexpected detail GET response or request revision")
    return response


def detail_name(response, device_id, revision):
    body = response.json()
    device = body["device"]
    require(body["scopeRevision"] == revision and device["id"] == device_id
            and isinstance(device["name"], str) and bool(device["name"].strip()),
            "Unexpected detail response revision, device ID or name")
    return device["name"]


def verify_late(page, expect, first, second, revision):
    require(first != second and all(re.fullmatch(r"scale-[0-9]{4}", device_id)
                                     for device_id in (first, second)),
            "Two distinct synthetic scale device IDs are required")
    panel = page.get_by_test_id("detail")
    title = panel.get_by_role("heading", level=2).first
    close = panel.get_by_test_id("close-detail")
    expect(panel).to_be_hidden()

    first_name = detail_name(open_detail(page, first, revision), first, revision)
    expect(title).to_have_text(first_name)
    close.click()
    expect(panel).to_be_hidden()

    gate = page.evaluate_handle(HOLD_DETAIL_JSON, ORIGIN + API + "/clients/" + first)
    try:
        open_detail(page, first, revision)
        page.wait_for_function("gate => gate.parsed", arg=gate)
        require(gate.evaluate("""(gate, [revision, id, name]) =>
            gate.revision === revision && gate.deviceId === id && gate.deviceName === name
            && gate.signal?.aborted === false && !gate.delivered
        """, [revision, first, first_name]), "Unexpected held detail or request signal")

        close.click()
        expect(panel).to_be_hidden()
        page.wait_for_function("gate => gate.signal.aborted", arg=gate)
        second_name = detail_name(open_detail(page, second, revision), second, revision)
        require(first_name != second_name, "Synthetic detail names must be distinct")
        expect(title).to_have_text(second_name)
        require(not gate.evaluate("gate => gate.delivered"),
                "Held detail returned before the second detail was displayed")

        gate.evaluate("gate => gate.release()")
        page.wait_for_function("gate => gate.delivered", arg=gate)
        page.evaluate("() => new Promise(resolve => requestAnimationFrame("
                      "() => requestAnimationFrame(resolve)))")
        expect(title).to_have_text(second_name)
    finally:
        try:
            gate.evaluate("gate => gate.restore()")
        finally:
            gate.dispose()

    close.click()
    expect(panel).to_be_hidden()
