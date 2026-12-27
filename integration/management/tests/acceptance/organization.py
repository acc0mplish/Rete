#!/usr/bin/env python3
"""Verify PRD-8 navigation against a running setup.py HTTPS/OIDC fixture."""

import argparse
import json
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from check import API, DEVICES, api, require, sign_in, spki_pin
from fleet import detail, post, target


CLIENTS = "/#/manage/clients"
ORGANIZATION = "/#/manage/organization"
SITES = {"pc1": "s1", "pc2": "s2"}
GROUP_NAME = "PRD-8 shared group"


def expect_rows(page, expect, device_ids):
    rows = page.get_by_test_id("device-row")
    expect(rows).to_have_count(len(device_ids))
    for device_id in device_ids:
        expect(rows.filter(has_text=DEVICES[device_id])).to_be_visible()


def check_navigation(admin, viewer, origin, expect):
    sign_in(admin, origin, "u1")
    session = api(admin, "/me")
    require(session["principal"]["role"] == "admin", "u1 is not admin")
    revision = session["scopeRevision"]
    for device_id in SITES:
        row = detail(admin, revision, device_id)
        require(post(admin, revision, [target(row)], {"group": GROUP_NAME}, 200)
                == {"updated": 1}, f"{device_id} group assignment failed")

    admin.reload()
    expect_rows(admin, expect, SITES)
    session = api(admin, "/me")
    scope_groups = session["scope"]["groups"]
    groups = {group["siteId"]: group["id"] for group in scope_groups}
    require(len(scope_groups) == 2 and all(group["label"] == GROUP_NAME for group in scope_groups)
            and groups.keys() == set(SITES.values()) and len(set(groups.values())) == 2,
            "Expected distinct IDs for the same group name at both sites")

    def open_list(action, device_ids, site=None, group=None):
        def is_list(request):
            return request.method == "GET" and request.url.split("?", 1)[0] == origin + API + "/clients"

        # Match the endpoint only so an initial unscoped request fails the assertion.
        with admin.expect_request(is_list) as first:
            action()
        request = first.value
        query = parse_qs(urlsplit(request.url).query, keep_blank_values=True)
        filters = {key: query[key] for key in ("site", "group", "os", "status", "cursor") if key in query}
        expected = {key: [value] for key, value in (("site", site), ("group", group)) if value is not None}
        print(f"FIRST /clients filters={filters} q={query.get('q')}", flush=True)
        require(filters == expected and query.get("q") == [""], "First list request has incorrect filters")
        response = request.response()
        require(response is not None and response.ok, "First list request failed")
        items = response.json()["items"]
        require(sorted(item["id"] for item in items) == sorted(device_ids), "Unexpected list response rows")
        expect(admin).to_have_url(origin + CLIENTS)
        expect_rows(admin, expect, device_ids)

    admin.get_by_test_id("nav-organization").click()
    targets = [
        ("site", site, None, device_id) for device_id, site in SITES.items()
    ] + [
        ("group", site, groups[site], device_id) for device_id, site in SITES.items()
    ]
    for index, (kind, site, group, device_id) in enumerate(targets):
        opener = admin.get_by_test_id(f"browse-{kind}").and_(
            admin.locator(f'[data-scope-id="{group or site}"]')
        )
        open_list(lambda: opener.press("Enter"), [device_id], site, group)
        expect(admin.get_by_role("heading", level=1, name="클라이언트", exact=True)).to_be_focused()
        if index < len(targets) - 1:
            admin.go_back()
            expect(admin).to_have_url(origin + ORGANIZATION)

    open_list(admin.get_by_test_id("nav-clients").click, SITES)

    admin.get_by_test_id("nav-organization").click()
    queue = admin.get_by_test_id("review-queue-toggle")
    browse = admin.get_by_test_id("review-queue-browse")

    def queue_action(site):
        return admin.locator(f'[data-testid="review-queue-row"][data-site-id="{site}"]').get_by_test_id(
            "review-queue-browse"
        )

    queue.click()
    expect(queue).to_have_attribute("aria-expanded", "true")
    expect(browse).to_have_count(len(SITES))
    for site in SITES.values():
        expect(queue_action(site)).to_be_visible()

    with admin.expect_response(lambda response: response.request.method == "GET"
                               and response.url == origin + API + "/me") as refreshed:
        admin.get_by_test_id("refresh").click()
    require(refreshed.value.ok, "Organization session refresh failed")
    # Scope actions return only after the refreshed session is ready.
    expect(admin.get_by_test_id("browse-site")).to_have_count(len(SITES))
    expect(browse).to_have_count(0)
    for test_id in ("group-health-read", "review-queue-toggle", "onboarding-toggle",
                    "enrollment-audit-toggle", "retired-toggle", "history-toggle", "service-audit-toggle"):
        expect(admin.get_by_test_id(test_id)).to_have_count(1)
    expect(queue).to_have_attribute("aria-expanded", "false")

    queue.click()
    open_list(queue_action("s2").click, ["pc2"], site="s2")

    sign_in(viewer, origin, "u2")
    session = api(viewer, "/me")
    require(session["principal"]["role"] == "viewer" and not session["permissions"]["organization"],
            "u2 viewer permissions mismatch")
    expect_rows(viewer, expect, ["pc1"])
    expect(viewer.get_by_test_id("nav-organization")).to_have_count(0)
    viewer.goto(origin + ORGANIZATION)
    expect(viewer.get_by_text("접근 권한이 없습니다", exact=True)).to_be_visible()
    for test_id in ("organization", "browse-site", "browse-group"):
        expect(viewer.get_by_test_id(test_id)).to_have_count(0)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True, help="Fresh fixture server.json")
    parser.add_argument("--chrome", action="store_true", help="Use installed Chrome")
    args = parser.parse_args()

    from playwright.sync_api import expect, sync_playwright

    path = args.config.resolve(strict=True)
    config = json.loads(path.read_text(encoding="utf-8"))
    provider = json.loads(path.with_name("provider.json").read_text(encoding="utf-8"))
    pins = ",".join(spki_pin(cert) for cert in (config["tls"]["cert"], provider["cert"]))
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(
            channel="chrome" if args.chrome else "chromium",
            args=[f"--ignore-certificate-errors-spki-list={pins}"],
        )
        try:
            check_navigation(browser.new_page(), browser.new_page(), config["origin"], expect)
        finally:
            browser.close()
    print("PASS PRD-8 first scoped requests, matching rows, navigation reset and viewer denial")


if __name__ == "__main__":
    main()
