"""Exercise scoped devices with real, pinned loopback HTTPS in Chromium."""

import argparse
import json
import os
from pathlib import Path
import sys

if not __debug__ or "PYTHONOPTIMIZE" in os.environ:
    raise SystemExit("Assertions required. Remove -O/-OO and unset PYTHONOPTIMIZE.")

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from playwright.sync_api import expect, sync_playwright

from https_guards import DEVICE_PATH, QUERY_PROBE, check_cookie, check_disclosure, guard_requests
from team_https_process import team_server

SNAPSHOT_KEYS = {
    "organizationId", "principalId", "scopeRevision", "checkedAt", "directorySyncedAt",
    "canExport", "rows",
}
ROWS = {
    identifier: {"id": identifier, "name": "Shared device", "siteId": "s1", "groupId": "group-1"}
    for identifier in ("alpha", "beta")
}
CLEAR = '[data-testid^="scoped-row-"], [data-testid="scoped-detail"], [data-testid="scoped-preview"]'


def check_snapshot(response, identifiers):
    assert response.status == 200, "Expected successful device response"
    body = response.json()
    assert body.keys() == SNAPSHOT_KEYS and body["canExport"] is True
    rows = body["rows"]
    assert len(rows) == len(identifiers)
    assert {row["id"]: row for row in rows} == {key: ROWS[key] for key in identifiers}


def check_probes(page):
    def request(command=None, *, path=DEVICE_PATH, action="review", mime="application/json"):
        return page.evaluate("""async ({path, command, action, mime}) => {
            const options = { cache: "no-store", credentials: "same-origin", redirect: "error",
                              signal: AbortSignal.timeout(5000) };
            if (command !== null) {
                options.method = "POST";
                options.headers = { "Content-Type": mime };
                if (action !== null) options.headers["X-Rete-Device-Action"] = action;
                options.body = JSON.stringify(command);
            }
            const response = await fetch(path, options);
            return { status: response.status, body: await response.text() };
        }""", {"path": path, "command": command, "action": action, "mime": mime})

    denials = []
    for identifier in ("missing-device", "outside", "unassigned-group"):
        denial = request({"action": "detail", "id": identifier})
        assert denial["status"] == 404
        denials.append(denial["body"])
    assert denials[0] == denials[1] == denials[2], "Device denials disclose scope"
    assert json.loads(denials[0]) == {"error": "device-not-found"}
    assert request()["status"] in (400, 404, 405), "Device GET route was reachable"
    command = {"action": "list", "query": ""}
    assert request(path=QUERY_PROBE)["status"] == 404
    assert request(command, path=QUERY_PROBE)["status"] == 404
    assert request(command, action=None)["status"] in (400, 403)
    assert request(command, action="read")["status"] in (400, 403)
    assert request(command, mime="application/json; charset=utf-8")["status"] in (400, 403)
    assert request({**command, "extra": True})["status"] == 400


def check_panel(page, origin, responses, revoke, inspect_document):
    get = page.get_by_test_id
    api = origin + DEVICE_PATH

    def post(response):
        return response.url == api and response.request.method == "POST"

    def operate(control, command):
        with page.expect_response(post) as pending:
            control.click()
        response = pending.value
        assert response.request.post_data_json == command
        return response

    def check_initial():
        expect(get("organization")).to_be_visible()
        for identifier in ROWS:
            row = get(f"scoped-row-{identifier}")
            expect(row).to_contain_text("Shared device")
            expect(row).to_contain_text(f"ID {identifier}")
            expect(row).to_contain_text("Site s1")
            expect(row).to_contain_text("Group group-1")
        expect(page.locator('[data-testid^="scoped-row-"]')).to_have_count(2)
        initial = [response for response in responses if post(response)]
        assert len(initial) == 2, "Expected binding and panel list requests"
        for response in initial:
            assert response.request.post_data_json == {"action": "list", "query": ""}
            check_snapshot(response, ROWS)

    check_initial()
    check_probes(page)
    search = get("scoped-search")
    for identifier in ROWS:
        search.fill(identifier)
        check_snapshot(operate(get("scoped-submit"), {"action": "list", "query": identifier}), [identifier])
        expect(page.locator('[data-testid^="scoped-row-"]')).to_have_count(1)
        expect(get(f"scoped-row-{identifier}")).to_be_visible()
        check_snapshot(operate(get(f"scoped-open-{identifier}"),
                               {"action": "detail", "id": identifier}), [identifier])
        detail = get("scoped-detail")
        expect(detail.locator("li")).to_have_count(1)
        expect(detail.locator("li")).to_contain_text(f"ID {identifier}")

    inspect_document()
    refreshed = page.reload()
    assert refreshed is not None and refreshed.status == 200 and refreshed.url == origin + "/"
    check_initial()

    check_snapshot(operate(get("scoped-export"), {"action": "export"}), ROWS)
    preview = get("scoped-preview")
    expect(preview.locator("li")).to_have_count(2)
    for identifier in ROWS:
        row = preview.locator("li").filter(has=page.get_by_text(f"ID {identifier}", exact=True))
        expect(row).to_have_count(1)
    expect(page.locator("a[download]")).to_have_count(0)
    assert page.evaluate("() => document.cookie === ''"), "Session visible during preview"

    revoke()
    denied = operate(get("scoped-reload"), {"action": "list", "query": ""})
    assert denied.status in (401, 403)
    expect(get("scoped-status")).to_have_attribute("data-state", {401: "login", 403: "denied"}[denied.status])
    expect(page.locator(CLEAR)).to_have_count(0)
    expect(get("scoped-export")).to_have_count(0)

    inspect_document()
    with page.expect_response(post) as pending:
        refreshed = page.reload()
    assert refreshed is not None and refreshed.status == 200 and refreshed.url == origin + "/"
    assert pending.value.status in (401, 403)
    expect(get("scoped-start-denied")).to_be_visible()
    expect(page.locator(CLEAR)).to_have_count(0)
    expect(get("scoped-export")).to_have_count(0)


def run(chrome):
    responses, blocked, errors, downloads = [], [], [], []
    with team_server(_scoped_devices=True) as (ready, revoke), sync_playwright() as playwright:
        origin = ready["origin"]
        browser = playwright.chromium.launch(
            channel="chrome" if chrome else None, timeout=15000, args=[
                f'--ignore-certificate-errors-spki-list={ready["pin"]}',
                "--disable-background-networking", "--disable-component-update",
                "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
            ],
        )
        try:
            context = browser.new_context(locale="en-US", service_workers="block", accept_downloads=False)
            try:
                context.set_default_timeout(5000)
                page = context.new_page()
                page.on("pageerror", lambda _: errors.append(True))
                page.on("download", lambda _: downloads.append(True))
                page.on("response", lambda response: responses.append(response))
                sent, inspected = guard_requests(context, page, origin, ready["bootstrap"], blocked)
                initial = page.goto(origin + "/")
                assert sent() and initial is not None and initial.status == 200
                cookie = check_cookie(context, page, origin)

                def inspect_document():
                    check_disclosure(page, responses, origin, ready["bootstrap"], cookie, initial, inspected)
                    responses.clear()

                check_panel(page, origin, responses, revoke, inspect_document)
                inspect_document()
            finally:
                context.close()
        finally:
            browser.close()
    assert not inspected, "Late device denial"
    assert not (blocked or errors or downloads), "Unexpected request, page error or download"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--chrome", action="store_true", help="use installed Google Chrome")
    args = parser.parse_args()
    os.environ.pop("DEBUG", None)
    os.environ.pop("PWDEBUG", None)
    try:
        run(args.chrome)
    except Exception:
        raise SystemExit("Synthetic scoped-device HTTPS check failed") from None
    print("HTTPS device search, details, preview, isolation and revocation verified")


if __name__ == "__main__":
    main()
