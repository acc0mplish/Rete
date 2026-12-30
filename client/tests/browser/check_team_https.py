"""Check the synthetic team panel against its local HTTPS server."""

import argparse
from datetime import datetime, timezone
import os

if not __debug__ or "PYTHONOPTIMIZE" in os.environ:
    raise SystemExit("Assertions required. Remove -O/-OO and unset PYTHONOPTIMIZE.")

from playwright.sync_api import expect, sync_playwright

from team_https_process import team_server

TEAM_PATH = "/synthetic/organization/teams"
SESSION_COOKIE = "__Host-rete-session"


def guard_requests(context, page, origin, bootstrap, blocked):
    # Playwright route.continue_ reuses its header overrides across redirects.
    # CDP request-stage overrides apply to a single hop.
    cdp = context.new_cdp_session(page)
    sent = False

    def continue_request(event):
        nonlocal sent
        request = event["request"]
        url, method = request["url"], request["method"]
        request_id = {"requestId": event["requestId"]}
        document = event["resourceType"] == "Document"
        allowed = (method == "GET" and url in {
            f"{origin}/", f"{origin}/fixture.js", f"{origin}/fixture.css",
        }) or (url == origin + TEAM_PATH and method in {"GET", "POST"})
        if not allowed or "redirectedRequestId" in event or (document and url != f"{origin}/"):
            blocked.append(True)
            cdp.send("Fetch.failRequest", {**request_id, "errorReason": "BlockedByClient"})
            return
        if document and not sent:
            sent = True
            headers = [{"name": name, "value": value}
                       for name, value in request["headers"].items()
                       if name.lower() != "x-rete-bootstrap"]
            headers.append({"name": "X-Rete-Bootstrap", "value": bootstrap})
            request_id["headers"] = headers
        cdp.send("Fetch.continueRequest", request_id)

    def paused(event):
        try:
            continue_request(event)
        except Exception:
            blocked.append(True)

    cdp.on("Fetch.requestPaused", paused)
    cdp.send("Fetch.enable", {"patterns": [{"urlPattern": "*", "requestStage": "Request"}]})

    def reject_socket(socket):
        blocked.append(True)
        socket.close()

    context.route_web_socket("**/*", reject_socket)
    return lambda: sent


def check_cookie(context, origin):
    cookies = [cookie for cookie in context.cookies(origin) if cookie["name"] == SESSION_COOKIE]
    assert len(cookies) == 1, "Expected one synthetic session cookie"
    cookie = cookies[0]
    assert cookie["httpOnly"] and cookie["secure"], "Missing session cookie protections"
    assert cookie["domain"] == "127.0.0.1" and cookie["path"] == "/", "Invalid session cookie scope"


def check_panel(page, origin, events, revoke):
    get = page.get_by_test_id
    row = get("team-row-viewer")
    choice = get("team-choice-viewer")
    alias = get("team-alias-viewer")
    status = get("team-status")
    confirm = get("team-confirm")
    reload = get("team-reload")
    reads = [("GET", 200)] * 2

    expect(get("organization")).to_be_visible()
    expect(row).to_be_visible()
    expect(choice).to_have_value("")
    expect(alias).to_have_value("")
    expect(get("team-panel").locator("li")).to_have_count(1)
    expect(choice.locator("option")).to_have_count(3)
    expect(choice.locator('option[value="outside"], option[value="other-group"]')).to_have_count(0)
    expect(get("team-js-session-cookie")).to_have_text("false")
    assert events == reads, "Unexpected initial team requests"

    for action in ("missing", "incorrect"):
        with page.expect_response(lambda response: response.url == origin + TEAM_PATH
                                  and response.request.method == "POST") as rejected:
            get(f"team-acl-{action}").click()
        assert rejected.value.status == 403, "Invalid action header was not denied"
    denied = [("POST", 403)] * 2

    choice.select_option("inside")
    get("team-assign-viewer").click()
    expect(confirm).to_be_visible()
    assert events == reads + denied, "Assignment sent before confirmation"
    confirm.click()
    expect(status).to_have_text("Changes saved.")
    expect(row).to_contain_text("Inside (inside)")

    alias.fill("Sample alias")
    get("team-edit-viewer").click()
    expect(confirm).to_be_visible()
    assert events == reads + denied + [("POST", 200)], "Alias sent before confirmation"
    confirm.click()
    expect(status).to_have_text("Changes saved.")
    expect(row.get_by_text("Sample alias", exact=True)).to_be_visible()
    saved = reads + denied + [("POST", 200)] * 2
    assert events == saved, "Unexpected team change responses"

    refresh(page, origin)
    expect(status).to_have_text("")
    expect(choice).to_have_value("inside")
    expect(alias).to_have_value("Sample alias")
    expect(row.get_by_text("Sample alias", exact=True)).to_be_visible()
    assert events == saved + reads, "Unexpected team reads on browser reload"

    revoke()
    reload.click()
    before_revocation = saved + reads
    expect(reload).to_have_count(0)
    denial = events[len(before_revocation):]
    assert denial in ([("GET", 401)], [("GET", 403)]), "Revoked team read must be denied"
    expect(status).to_have_text({
        401: "Session expired. Sign in again.",
        403: "Access to the team directory was denied.",
    }[denial[0][1]])
    for test_id in ("team-row-viewer", "team-choice-viewer", "team-alias-viewer",
                    "team-search", "team-filter", "team-reload", "team-assign-viewer",
                    "team-edit-viewer", "team-confirm"):
        expect(get(test_id)).to_have_count(0)

    refresh(page, origin)
    expect(get("team-start-denied")).to_be_visible()
    expect(row).to_have_count(0)
    assert len(events) == len(before_revocation) + 2 and events[-1] in {
        ("GET", 401), ("GET", 403),
    }, "Browser reload after revocation must remain denied"


def refresh(page, origin):
    response = page.reload()
    assert response is not None and response.status == 200 and response.url == f"{origin}/"
    if response.request.header_value("x-rete-bootstrap") is not None:
        raise AssertionError("Bootstrap replayed")
    if response.header_value("set-cookie") is not None:
        raise AssertionError("Reload issued a session cookie")


def run(chrome):
    events, blocked, errors = [], [], []
    with team_server() as (ready, revoke), sync_playwright() as playwright:
        origin = ready["origin"]
        browser = playwright.chromium.launch(
            channel="chrome" if chrome else None, timeout=15000, args=[
                f'--ignore-certificate-errors-spki-list={ready["pin"]}',
                "--disable-background-networking", "--disable-component-update",
                "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
            ],
        )
        try:
            context = browser.new_context(locale="en-US", service_workers="block")
            try:
                context.set_default_timeout(5000)
                page = context.new_page()
                page.on("pageerror", lambda _: errors.append(True))
                page.on("response", lambda response: events.append(
                    (response.request.method, response.status)) if response.url == origin + TEAM_PATH else None)
                page.clock.set_fixed_time(datetime.fromtimestamp(ready["now"] / 1000, tz=timezone.utc))
                sent = guard_requests(context, page, origin, ready["bootstrap"], blocked)
                response = page.goto(f"{origin}/")
                assert sent() and response is not None and response.status == 200
                check_cookie(context, origin)
                check_panel(page, origin, events, revoke)
            finally:
                context.close()
        finally:
            browser.close()
    assert not blocked, "Unexpected synthetic browser request"
    assert not errors, "Synthetic browser page error"

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--chrome", action="store_true", help="use installed Google Chrome")
    args = parser.parse_args()
    os.environ.pop("DEBUG", None)
    os.environ.pop("PWDEBUG", None)
    try:
        run(args.chrome)
    except Exception:
        raise SystemExit("Synthetic HTTPS team check failed") from None
    print("HTTPS team changes, reload persistence, ACL and revocation verified")

if __name__ == "__main__":
    main()
