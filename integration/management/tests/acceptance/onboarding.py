#!/usr/bin/env python3
"""Prepare and check onboarding against a fresh local HTTPS/OIDC/mTLS fixture."""

import argparse
import json
import os
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from check import API, DEVICES, api, inventory, require, sign_in, spki_pin, unreported
from fleet import detail
from report_control import VIEWPORT, post_control
from reports import send_report
from retired import ISSUER, ORGANIZATION, ORIGIN, SITES


ONBOARDING = "/onboarding"
BASE_CONFIG = "server.json"
ONBOARDING_CONFIG = "server-onboarding.json"
PLANNED = [
    {
        "id": f"prd29-planned-{index:02d}",
        "name": f"Synthetic installation {index:02d}",
        "site": SITES[index % len(SITES)],
    }
    for index in range(19)
]


def read_fixture(path):
    require(path.is_file() and not path.is_symlink(), "Expected a regular setup.py fixture file")
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raise RuntimeError("Could not read setup.py fixture JSON") from None


def local_paths(config, root, **paths):
    return all(config.get(key) == str(root / name) for key, name in paths.items())


def fixture(path, preparing):
    root = path.parent
    filename = BASE_CONFIG if preparing else ONBOARDING_CONFIG
    database = "fleet.sqlite" if preparing else "fleet-onboarding.sqlite"
    require(path.name == filename, f"Expected local setup.py {filename}")
    config = read_fixture(path)
    devices = config["devices"]
    require(
        config["origin"] == ORIGIN
        and config["reportPort"] == 9444
        and config["organization"] == {"id": "a", "label": "Rete 검증 조직"}
        and config["oidc"]["issuer"] == ISSUER
        and config["oidc"]["clientId"] == "test-console"
        and local_paths(config["oidc"], root, ca="ca.pem")
        and local_paths(config["tls"], root, cert="server.pem", key="server.key", deviceCa="ca.pem")
        and local_paths(config, root, db=database, ui="ui")
        and [site["id"] for site in config["sites"]] == list(SITES)
        and [(device["id"], device["name"], device["site"], device["generation"]) for device in devices]
        == [(device_id, DEVICES[device_id], site, 1) for device_id, site in zip(DEVICES, SITES)]
        and (("plannedAssets" not in config) if preparing else config.get("plannedAssets") == PLANNED),
        "Expected an unmodified synthetic setup.py fixture and PRD-29 assets",
    )
    return config


def prepare(path, config):
    root = path.parent
    database = root / "fleet-onboarding.sqlite"
    require(
        not os.path.lexists(config["db"]) and not os.path.lexists(database),
        "Prepare before starting any server in the fresh setup.py directory",
    )
    output = root / ONBOARDING_CONFIG
    descriptor = os.open(output, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    with os.fdopen(descriptor, "w", encoding="utf-8") as stream:
        json.dump({**config, "db": str(database), "plannedAssets": PLANNED}, stream, ensure_ascii=False)
        stream.write("\n")
    print("PASS prepared server-onboarding.json with 19 planned and two registered installations")


def expected_item(asset, stage, generation, *, collection_outage=False):
    return {
        "id": asset["id"], "name": asset["name"], "siteId": asset["site"],
        "generation": generation, "stage": stage, "collectionOutage": collection_outage,
    }


def check_width(page):
    require(page.evaluate("""() => {
        const root = document.documentElement;
        return window.innerWidth === 390 && root.scrollWidth <= root.clientWidth
            && document.body.scrollWidth <= root.clientWidth;
    }"""), "Onboarding view has horizontal overflow at 390px")


def utc_now_ms():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def check_page(page, expect, revision, action, matching, counts, *, offset=0, **filters):
    started_at = utc_now_ms()
    with page.expect_response(
        lambda response: response.request.method == "GET"
        and urlsplit(response.url)._replace(query="", fragment="").geturl() == ORIGIN + API + ONBOARDING
    ) as pending:
        action()
    response = pending.value
    require(response.status == 200, f"Onboarding inventory HTTP {response.status}")
    require(response.request.header_value("X-Rete-Scope-Revision") == revision,
            "Onboarding request missing current scope revision")
    query = parse_qs(urlsplit(response.url).query, keep_blank_values=True)
    cursor = query.pop("cursor", [])
    require(query == {key: [value] for key, value in filters.items()}
            and (len(cursor) == 1 and bool(cursor[0]) if offset else not cursor),
            "Unexpected onboarding request filters or cursor")

    finished_at = utc_now_ms()
    body = response.json()
    fields = {"scopeRevision", "total", "items", "nextCursor", "counts"}
    if "age" in filters:
        fields.add("asOf")
        as_of = body.get("asOf")
        require(isinstance(as_of, str), "Missing onboarding asOf")
        parsed = datetime.strptime(as_of, "%Y-%m-%dT%H:%M:%S.%fZ")
        require(parsed.isoformat(timespec="milliseconds") + "Z" == as_of
                and started_at <= as_of <= finished_at,
                "Onboarding asOf is outside the request window or is not canonical UTC milliseconds")
    visible = matching[offset:offset + 20]
    next_cursor = body.get("nextCursor")
    valid_cursor = (
        isinstance(next_cursor, str) and 0 < len(next_cursor) <= 512
        if offset + len(visible) < len(matching) else next_cursor is None
    )
    require(set(body) == fields
            and body["scopeRevision"] == revision and body["total"] == len(matching)
            and body["items"] == visible and valid_cursor,
            "Incorrect onboarding scope, total, rows or cursor")
    require(body["counts"] == counts
            and all(type(value) is int for group in body["counts"].values() for value in group.values()),
            "Incorrect onboarding counts before stage, collection and paging")

    rows = page.get_by_test_id("onboarding-row")
    expect(rows).to_have_count(len(visible))
    for index, item in enumerate(visible):
        row = rows.nth(index)
        expect(row).to_be_visible()
        expect(row).to_contain_text(item["id"])
        expect(row).to_contain_text(item["name"])
        if "age" in filters:
            expect(row.get_by_test_id("onboarding-wait")).to_be_visible()
    check_width(page)


def check_admin(page, expect, config, reporter):
    sign_in(page, ORIGIN, "u1")
    session = api(page, "/me")
    require(session["principal"]["role"] == "admin", "u1 is not admin")
    revision = session["scopeRevision"]
    for row in inventory(page, revision, DEVICES).values():
        unreported(row)
    for invalid_revision in (None, "stale"):
        require(api(page, ONBOARDING, 403, invalid_revision) == {"code": "forbidden"},
                "Onboarding accepted missing or stale scope revision")

    pc1, pc2 = config["devices"]
    control = detail(page, revision, pc1["id"])["reportControl"]
    require(control["suspended"] is False and control["events"] == [], "Expected a fresh pc1 binding")
    suspended = post_control(page, revision, "suspend", control["revision"], 200)
    require(suspended["suspended"] is True, "Synthetic pc1 report suspension did not take effect")

    planned = [expected_item(asset, "planned", None) for asset in PLANNED]
    awaiting = expected_item(pc2, "awaiting", 1)
    enrollment = detail(page, revision, pc2["id"])["enrollment"]
    events = enrollment["events"]
    require(enrollment["generation"] == 1 and len(events) == 1
            and events[0]["kind"] == "registered" and events[0]["generation"] == 1
            and events[0]["siteId"] == pc2["site"], "Expected pc2's original registration event")
    awaiting_with_age = {
        **awaiting, "since": {key: events[0][key] for key in ("kind", "recordedAt")},
    }
    suspended_item = expected_item(pc1, "suspended", 1)
    matching = [suspended_item, awaiting, *planned]
    page.get_by_test_id("nav-organization").click()
    toggle = page.get_by_test_id("onboarding-toggle")

    def check(action, items, *, collection="all", **filters):
        counts = {
            stage: {"outage": 0, "unflagged": 0} for stage in ("planned", "awaiting", "suspended")
        }
        for item in matching:
            if filters.get("site", item["siteId"]) != item["siteId"]:
                continue
            if filters.get("q", "").lower() not in item["id"].lower():
                continue
            group = "outage" if item["collectionOutage"] else "unflagged"
            counts[item["stage"]][group] += 1
        check_page(page, expect, revision, action, items, counts, collection=collection, **filters)

    check(lambda: toggle.press("Enter"), matching)
    check(page.get_by_test_id("onboarding-next").click, matching, offset=20)
    check(page.get_by_test_id("onboarding-prev").click, matching)

    search = page.get_by_test_id("onboarding-search")
    site = page.get_by_test_id("onboarding-site")
    stage = page.get_by_test_id("onboarding-stage")
    collection = page.get_by_test_id("onboarding-collection")
    apply = page.get_by_test_id("onboarding-apply")
    reset = page.get_by_test_id("onboarding-reset")
    search.fill("PLANNED-01")
    check(apply.click, [planned[1]], q="PLANNED-01")
    search.fill("")
    for value, items in (("planned", planned), ("suspended", [suspended_item])):
        stage.select_option(value)
        check(apply.click, items, stage=value)

    stage.select_option("awaiting")
    age = page.get_by_test_id("onboarding-age")
    expect(age).to_have_value("all")
    check(apply.click, [awaiting_with_age], stage="awaiting", age="all")
    legacy = api(page, ONBOARDING + "?stage=awaiting&collection=all", revision=revision)
    require(legacy == {
        "scopeRevision": revision, "total": 1, "items": [awaiting], "nextCursor": None,
        "counts": {stage: {"outage": 0, "unflagged": total}
                   for stage, total in (("planned", 19), ("awaiting", 1), ("suspended", 1))},
    }, "Onboarding without age changed its legacy response")

    stage.select_option("suspended")
    site.select_option("s2")
    check(apply.click, [], site="s2", stage="suspended")
    stage.select_option("")
    check(apply.click, [item for item in matching if item["siteId"] == "s2"], site="s2")
    collection.select_option("outage")
    check(apply.click, [], site="s2", collection="outage")
    check(reset.click, matching)
    for control in (search, site, stage):
        expect(control).to_have_value("")
    expect(collection).to_have_value("all")

    toggle.click()
    expect(search).to_be_hidden()
    expect(page.get_by_test_id("onboarding-row").filter(visible=True)).to_have_count(0)
    resumed = post_control(page, revision, "resume", suspended["revision"], 200)
    require(resumed["suspended"] is False, "Synthetic pc1 report resumption did not take effect")
    send_report(reporter, {"sequence": 1, "os": "linux", "version": "1.0.29"})
    matching = matching[1:]
    check(toggle.click, matching)
    stage.select_option("awaiting")
    check(apply.click, [awaiting_with_age], stage="awaiting", age="all")


def check_viewer(page, expect):
    page.goto(ORIGIN)
    for query in ("", "?stage="):
        require(api(page, ONBOARDING + query, 401) == {"code": "unauthenticated"},
                "Unexpected anonymous onboarding error")
    sign_in(page, ORIGIN, "u2")
    session = api(page, "/me")
    require(session["principal"]["role"] == "viewer", "u2 is not viewer")
    for query in ("", "?stage="):
        require(api(page, ONBOARDING + query, 403, session["scopeRevision"]) == {"code": "forbidden"},
                "Unexpected viewer onboarding error")
    page.goto(ORIGIN + ORGANIZATION)
    expect(page.get_by_text("접근 권한이 없습니다", exact=True)).to_be_visible()
    expect(page.get_by_test_id("onboarding-toggle")).to_have_count(0)


def check_browser(path, config, chrome):
    from playwright.sync_api import expect, sync_playwright

    root = path.parent
    provider = read_fixture(root / "provider.json")
    reporter = read_fixture(root / "report.json")
    require(
        provider["issuer"] == ISSUER and provider["redirectUri"] == ORIGIN + "/auth/callback"
        and local_paths(provider, root, cert="provider.pem", key="provider.key")
        and reporter["endpoint"] == "https://127.0.0.1:9444" + API + "/reports"
        and reporter["id"] == "pc1" and reporter["generation"] == 1
        and local_paths(reporter, root, ca="ca.pem", cert="pc1.pem", key="pc1.key")
        and all((root / name).is_file() and not (root / name).is_symlink()
                for name in ("server.pem", "provider.pem", "ca.pem", "pc1.pem", "pc1.key")),
        "Expected local setup.py provider and pc1 reporter fixtures",
    )
    pins = ",".join(spki_pin(cert) for cert in (config["tls"]["cert"], provider["cert"]))
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(
            channel="chrome" if chrome else "chromium",
            args=[f"--ignore-certificate-errors-spki-list={pins}"],
        )
        try:
            check_viewer(browser.new_page(viewport=VIEWPORT), expect)
            check_admin(browser.new_page(viewport=VIEWPORT), expect, config, reporter)
        finally:
            browser.close()
    print("PASS onboarding pagination, filters, counts, first report, access and 390px layout")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--prepare", action="store_true", help="Create a separate config before server startup")
    mode.add_argument("--chrome", action="store_true", help="Check using installed Chrome")
    args = parser.parse_args()
    path = args.config.parent.resolve(strict=True) / args.config.name
    config = fixture(path, args.prepare)
    if args.prepare:
        prepare(path, config)
    else:
        check_browser(path, config, args.chrome)


if __name__ == "__main__":
    main()
