"""Match role responses, validate their wire contract, and restore workspace scope."""

import json
from urllib.parse import urlsplit

from playwright.sync_api import Error, expect

from session_steps import SESSION_PATH, check_session_response, session_response

PATH = "/synthetic/organization/roles"
ACTION = "x-rete-role-action"


def role_response(page, action):
    url = page.url.rstrip("/") + PATH
    return lambda response: response.url == url and response.request.header_value(ACTION) == action


def check_wire(page, response, binding, **withdrawal):
    request = response.request
    endpoint = urlsplit(request.url)
    origin = f"https://{endpoint.netloc}"
    assert endpoint.scheme == "https" and request.url == response.url == origin + PATH, (
        "Role check: unexpected endpoint"
    )
    assert page.url == origin + "/" and request.frame == page.main_frame, "Role check: unexpected frame"
    assert request.frame.url == page.url, "Role check: frame origin differs from page"
    # Chromium's Playwright header view can omit Sec-Fetch headers. The server checks them.
    assert request.header_value("origin") == origin, "Role check: request origin"
    assert request.method == "POST", "Role check: unexpected request method"
    assert request.header_value("content-type") == "application/json", "Role check: request media type"
    assert request.post_data == json.dumps({**binding, **withdrawal}, separators=(",", ":")), (
        "Role check: noncanonical request body"
    )
    assert response.header_value("cache-control") == "no-store", "Role check: cacheable response"
    assert response.header_value("content-type") == "application/json", "Role check: response media type"


def reload_scope(page):
    with page.expect_response(session_response(page, "current")) as restored:
        navigation = page.reload()
    assert navigation is not None and navigation.ok, "Role check: reload failed"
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
