"""Private Chrome request and disclosure guards for the scoped HTTPS fixture."""

from base64 import b64decode

DEVICE_PATH = "/synthetic/organization/devices"
QUERY_PROBE = DEVICE_PATH + "?query=alpha"
SESSION_COOKIE = "__Host-rete-session"
DENIALS = {
    401: b'{"error":"organization-login-required"}',
    403: b'{"error":"device-forbidden"}',
}


def guard_requests(context, page, origin, bootstrap, blocked):
    assets = {origin + path for path in ("/", "/fixture.js", "/fixture.css")}
    api = origin + DEVICE_PATH
    query_probe = origin + QUERY_PROBE
    allowed_urls = assets | {api, query_probe}
    cdp = context.new_cdp_session(page)
    sent = False
    inspected = []

    def outside(route):
        blocked.append(True)
        route.abort()

    context.route(lambda url: url not in allowed_urls, outside)

    def paused(event):
        nonlocal sent
        try:
            request = event["request"]
            url, method = request["url"], request["method"]
            request_id = {"requestId": event["requestId"]}
            device_post = url == api and method == "POST"
            if "responseStatusCode" in event or "responseErrorReason" in event:
                if not device_post or "responseErrorReason" in event:
                    raise ValueError("Unexpected device response")
                status = event["responseStatusCode"]
                if status in DENIALS:
                    # The transport cancels these bodies as soon as JS sees the status.
                    result = cdp.send("Fetch.getResponseBody", request_id)
                    body = result["body"].encode("ascii")
                    if result["base64Encoded"]:
                        body = b64decode(body, validate=True)
                    if body != DENIALS[status]:
                        raise ValueError("Unexpected device denial")
                    inspected.append(status)
                cdp.send("Fetch.continueResponse", request_id)
                return
            document = event["resourceType"] == "Document"
            allowed = (
                (method == "GET" and url in assets)
                or (method in {"GET", "POST"} and url in {api, query_probe})
            )
            if not allowed or "redirectedRequestId" in event or (document and url != origin + "/"):
                raise ValueError("Unexpected request")
            headers = request["headers"]
            if any(name.lower() == "x-rete-bootstrap" for name in headers):
                raise ValueError("Unexpected bootstrap header")
            if device_post:
                request_id["interceptResponse"] = True
            # CDP request-stage overrides apply only to this hop.
            if document and not sent:
                request_id["headers"] = [
                    {"name": name, "value": value} for name, value in headers.items()
                ] + [{"name": "X-Rete-Bootstrap", "value": bootstrap}]
                sent = True
            cdp.send("Fetch.continueRequest", request_id)
        except Exception:
            blocked.append(True)
            cdp.send("Fetch.failRequest", {"requestId": event["requestId"], "errorReason": "BlockedByClient"})

    cdp.on("Fetch.requestPaused", paused)
    cdp.send("Fetch.enable", {"patterns": [{"urlPattern": "*", "requestStage": "Request"}]})

    def reject_socket(socket):
        blocked.append(True)
        socket.close()

    context.route_web_socket("**/*", reject_socket)
    context.on("page", lambda _: blocked.append(True))
    return (lambda: sent), inspected


def check_cookie(context, page, origin):
    cookies = context.cookies()
    assert len(cookies) == 1, "Expected one synthetic session cookie"
    cookie = cookies[0]
    assert cookie["name"] == SESSION_COOKIE and cookie["value"], "Missing synthetic session"
    assert cookie["httpOnly"] and cookie["secure"] and cookie["sameSite"] == "Strict"
    assert cookie["domain"] == "127.0.0.1" and cookie["path"] == "/"
    assert context.cookies(origin) == cookies, "Synthetic session has the wrong origin"
    assert page.evaluate("() => document.cookie === ''"), "Session visible in JavaScript"
    return cookie["value"]


def check_disclosure(page, responses, origin, bootstrap, cookie, initial, inspected):
    secrets = (bootstrap, cookie)
    assert page.url == origin + "/"
    markup = page.content()
    assert all(secret not in markup for secret in secrets)
    for response in responses:
        request = response.request
        assert all(secret not in request.url for secret in secrets)
        assert all(secret not in (request.post_data or "") for secret in secrets)
        if response != initial:
            assert request.header_value("x-rete-bootstrap") is None
            assert response.header_value("set-cookie") is None
        if request.url == origin + DEVICE_PATH and request.method == "POST" and response.status in DENIALS:
            inspected.remove(response.status)
            body = DENIALS[response.status]
        else:
            body = response.body()
        assert all(secret.encode("ascii") not in body for secret in secrets)
    assert not inspected, "Unmatched device denials"
