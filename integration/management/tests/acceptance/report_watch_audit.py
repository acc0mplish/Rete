#!/usr/bin/env python3
"""Verify PRD-37 against a fresh, running setup.py HTTPS/OIDC/mTLS fixture."""

import argparse
from datetime import datetime
import json
from pathlib import Path
import re
from urllib.parse import parse_qs, urlencode, urlsplit
from uuid import uuid4

from check import API, DEVICES, api, require, sign_in, spki_pin
from fleet import detail
from receipt_history import check_width
from reports import REPORTS, send_report


ORIGIN = "https://console.localhost:9443"
ISSUER = "https://localhost:9445"
DEVICE = "pc1"
AUDIT = "/report-watch-audit"
WATCH = f"/report-watches/{DEVICE}"
MOBILE = {"width": 390, "height": 844}
LABELS = {"waiting": "대기 시작", "cancelled": "취소", "received": "수신"}


def load_fixture(path):
    path = path.resolve(strict=True)
    require(path.name == "server.json", "Use fresh setup.py server.json")
    config, provider, reporter = [
        json.loads(path.with_name(name).read_text(encoding="utf-8"))
        for name in ("server.json", "provider.json", "report.json")
    ]

    def local_file(value, name):
        expected = path.parent / name
        return Path(value) == expected and expected.resolve(strict=True) == expected

    identities = {(member["subject"], member["role"]) for member in config["members"]}
    devices = {device["id"]: device for device in config["devices"]}
    require(
        config["origin"] == ORIGIN and config["reportPort"] == 9444
        and config["oidc"]["issuer"] == provider["issuer"] == ISSUER
        and config["oidc"]["clientId"] == provider["clientId"] == "test-console"
        and provider["redirectUri"] == f"{ORIGIN}/auth/callback"
        and identities == {("u1", "admin"), ("u2", "viewer")}
        and {key: device["name"] for key, device in devices.items()} == DEVICES
        and reporter["endpoint"] == "https://127.0.0.1:9444/api/management/reports"
        and reporter["id"] == DEVICE and reporter["generation"] == devices[DEVICE]["generation"] == 1
        and local_file(config["tls"]["cert"], "server.pem")
        and local_file(provider["cert"], "provider.pem")
        and local_file(reporter["ca"], "ca.pem")
        and local_file(reporter["cert"], "pc1.pem")
        and local_file(reporter["key"], "pc1.key"),
        "Use the default local synthetic setup.py fixture",
    )
    return reporter, ",".join(spki_pin(path.parent / name) for name in ("server.pem", "provider.pem"))


def audit_path(device_id=DEVICE):
    return f"{AUDIT}/{device_id}"


def watch_transition(page, scope, revision, action, operation):
    status, body = page.evaluate(
        """async ([url, scope, revision, action, operationId]) => {
            const response = await fetch(url, {
                method: "POST",
                headers: {"Content-Type": "application/json", "X-Rete-Scope-Revision": scope},
                body: JSON.stringify({action, operationId, revision}),
            });
            return [response.status, await response.json()];
        }""",
        [API + WATCH, scope, revision, action, operation],
    )
    state = {"start": "waiting", "cancel": "cancelled"}[action]
    require(status == 200 and body["watch"]["operationId"] == operation and body["watch"]["state"] == state,
            f"Synthetic watch {action} failed (HTTP {status})")
    return body


def seed_watches(page, scope, reporter):
    current = api(page, WATCH, revision=scope)
    device = detail(page, scope, DEVICE)
    require(current["watch"] is None and device["recentReports"] == []
            and current["generation"] == reporter["generation"]
            and api(page, audit_path(), revision=scope)["total"] == 0,
            "Use a fresh pc1 fixture without reports or watch history")
    events = []
    for index in range(11):
        operation = str(uuid4())
        current = watch_transition(page, scope, current["revision"], "start", operation)
        events.append((operation, "waiting", "self", None))
        if index < 10:
            current = watch_transition(page, scope, current["revision"], "cancel", operation)
            events.append((operation, "cancelled", "self", None))
    return list(reversed(events))


def check_page(body, scope, device, expected, total, has_next):
    require(set(body) == {"scopeRevision", "id", "generation", "revision", "total", "items", "nextCursor"}
            and body["scopeRevision"] == scope and body["id"] == device["id"]
            and body["generation"] == device["enrollment"]["generation"]
            and body["revision"] == device["reportControl"]["revision"] and body["total"] == total,
            "Incorrect audit page scope, binding, revision or total")
    actual = []
    for row in body["items"]:
        require(set(row) == {"operationId", "state", "actor", "recordedAt", "sequence"},
                "Unexpected audit row fields")
        timestamp = datetime.strptime(row["recordedAt"], "%Y-%m-%dT%H:%M:%S.%fZ")
        require(timestamp.isoformat(timespec="milliseconds") + "Z" == row["recordedAt"],
                "Audit timestamp must be UTC with milliseconds")
        actual.append((row["operationId"], row["state"], row["actor"], row["sequence"]))
    require(actual == expected, "Incorrect audit event order, actor or sequence")
    cursor = body["nextCursor"]
    require((isinstance(cursor, str) and 0 < len(cursor) <= 512) if has_next else cursor is None,
            "Incorrect audit cursor")
    return cursor


def open_device(page, device_id):
    page.get_by_test_id("device-row").filter(has_text=DEVICES[device_id]).get_by_test_id("open-device").click()


def check_browser(page, scope, reporter, history, expect):
    device = detail(page, scope, DEVICE)
    endpoint = ORIGIN + API + audit_path()
    rows = page.get_by_test_id("watch-audit-row")

    def control(name):
        return page.get_by_test_id(f"watch-audit-{name}")

    def read(button, query):
        with page.expect_response(lambda response: response.url.split("?", 1)[0] == endpoint
                                  and response.request.method == "GET") as pending:
            control(button).click()
        response = pending.value
        require(parse_qs(urlsplit(response.url).query, keep_blank_values=True) == query,
                "Audit UI sent incorrect query parameters")
        return response

    def show(button, query, events, total, *, has_next=False):
        response = read(button, query)
        require(response.status == 200, f"Audit HTTP {response.status}, expected 200")
        body = response.json()
        cursor = check_page(body, scope, device, events, total, has_next)
        expect(page.get_by_text(re.compile(rf"총\s*{total}\s*건"))).to_be_visible()
        expect(rows).to_have_count(len(events))
        for index, event in enumerate(body["items"]):
            row = rows.nth(index)
            expect(row).to_contain_text(event["operationId"])
            expect(row).to_contain_text(LABELS[event["state"]])
        check_width(page)
        return cursor

    open_device(page, DEVICE)
    expect(control("toggle")).to_be_visible()
    expect(rows).to_have_count(0)
    cursor = show("toggle", {}, history[:20], 21, has_next=True)
    show("next", {"cursor": [cursor]}, history[20:], 21)
    show("prev", {}, history[:20], 21, has_next=True)

    operation = history[-1][0]
    control("operation").fill(operation)
    matching = [event for event in history if event[0] == operation]
    show("apply", {"operationId": [operation]}, matching, 2)
    control("state").select_option("cancelled")
    show("apply", {"operationId": [operation], "state": ["cancelled"]}, matching[:1], 1)
    control("operation").fill(history[0][0])
    show("apply", {"operationId": [history[0][0]], "state": ["cancelled"]}, [], 0)
    cursor = show("reset", {}, history[:20], 21, has_next=True)
    expect(control("operation")).to_have_value("")
    expect(control("state")).to_have_value("")

    report = REPORTS[1] | {"sequence": 1}
    send_report(reporter, report)
    stale = read("next", {"cursor": [cursor]})
    require(stale.status == 400 and stale.json() == {"code": "cursor-expired"},
            "Accepted report did not expire the previous audit cursor")
    expect(rows).to_have_count(0)
    expect(control("first")).to_be_visible()

    device = detail(page, scope, DEVICE)
    received = (history[0][0], "received", "system", report["sequence"])
    show("first", {}, [received, *history[:19]], 22, has_next=True)
    current = api(page, WATCH, revision=scope)["watch"]
    require(current["operationId"] == received[0] and current["state"] == "received"
            and current["sequence"] == report["sequence"], "Latest watch did not receive the mTLS report")


def check_access(admin, viewer, anonymous, scope, operation, expect):
    sign_in(viewer, ORIGIN, "u2")
    session = api(viewer, "/me")
    require(session["principal"]["role"] == "viewer", "Expected synthetic viewer")
    anonymous.goto(ORIGIN)
    require(api(viewer, audit_path(), 403, session["scopeRevision"]) == {"code": "forbidden"},
            "Viewer audit request did not return forbidden")
    require(api(admin, audit_path(), 403, session["scopeRevision"]) == {"code": "forbidden"},
            "Mismatched scope did not return forbidden")
    require(api(anonymous, audit_path(), 401, scope) == {"code": "unauthenticated"},
            "Anonymous audit request did not return unauthenticated")
    open_device(viewer, DEVICE)
    expect(viewer.get_by_test_id("detail")).to_be_visible()
    expect(viewer.get_by_test_id("watch-audit-toggle")).to_have_count(0)
    other = detail(admin, scope, "pc2")
    for query in ("", "?" + urlencode({"operationId": operation})):
        body = api(admin, audit_path("pc2") + query, revision=scope)
        check_page(body, scope, other, [], 0, False)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True, help="Fresh fixture server.json")
    parser.add_argument("--chrome", action="store_true", help="Use installed Chrome")
    args = parser.parse_args()
    reporter, pins = load_fixture(args.config)

    from playwright.sync_api import expect, sync_playwright

    def local_only(route):
        url = urlsplit(route.request.url)
        if (url.scheme, url.netloc) in {("https", "console.localhost:9443"), ("https", "localhost:9445")}:
            route.continue_()
        else:
            route.abort()

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(
            channel="chrome" if args.chrome else "chromium",
            args=[f"--ignore-certificate-errors-spki-list={pins}"],
        )
        try:
            pages = []
            for _ in range(3):
                context = browser.new_context(viewport=MOBILE, service_workers="block")
                context.route("**/*", local_only)
                pages.append(context.new_page())
            admin, viewer, anonymous = pages
            sign_in(admin, ORIGIN, "u1")
            session = api(admin, "/me")
            require(session["principal"]["role"] == "admin" and session.get("reportWatchAuditSupported") is True,
                    "Synthetic administrator lacks watch audit support")
            scope = session["scopeRevision"]
            history = seed_watches(admin, scope, reporter)
            check_browser(admin, scope, reporter, history, expect)
            check_access(admin, viewer, anonymous, scope, history[0][0], expect)
        finally:
            browser.close()
    print("PASS PRD-37 OIDC access, 20+1 audit events, filters, 390px and mTLS cursor recovery")


if __name__ == "__main__":
    main()
