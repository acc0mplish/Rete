#!/usr/bin/env python3
"""Check query selection in Chrome against the real scale HTTPS/OIDC fixture."""

import argparse
import json
from pathlib import Path
import re
import sys
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

from check import API, api, require, sign_in, spki_pin
from fleet import detail, post, target
from fleet_scale import (
    ISSUER, OPERATORS, ORIGIN, PAGE_SIZE, PROVIDER_CONFIG_NAME, SCALE_SUBJECTS,
    SYNTHETIC_DEVICES,
)
from tags import device_row


def scale_fixture(config_path):
    config = json.loads(config_path.read_text(encoding="utf-8"))
    provider = json.loads(config_path.with_name(PROVIDER_CONFIG_NAME).read_text(encoding="utf-8"))
    require(config["origin"] == ORIGIN and config["oidc"]["issuer"] == provider["issuer"] == ISSUER
            and provider["redirectUri"] == ORIGIN + "/auth/callback"
            and provider.get("enableScaleSubjects") is True, "use the local scale_setup.py fixture")
    members = config["members"]
    require(len(members) == OPERATORS and {member["subject"] for member in members} == set(SCALE_SUBJECTS)
            and len({member["id"] for member in members}) == OPERATORS
            and all(member["issuer"] == ISSUER and member["role"] == "admin" for member in members),
            "expected 20 distinct scale admin accounts")
    ids = {device["id"] for device in config["devices"]}
    require(ids == {"pc1", "pc2"} | {f"scale-{i:04d}" for i in range(1, SYNTHETIC_DEVICES + 1)}
            and len(config["devices"]) == len(ids), "expected 1,202 distinct scale devices")
    return config, provider, ids


def check_selection(page, competitor, config, expected_ids, expect):
    origin = config["origin"]
    revisions = []
    for browser_page, subject in zip((page, competitor), SCALE_SUBJECTS[:2]):
        sign_in(browser_page, origin, subject)
        session = api(browser_page, "/me")
        member = next(member for member in config["members"] if member["subject"] == subject)
        require(session["principal"]["id"] == member["id"]
                and session["principal"]["role"] == "admin", "unexpected scale principal")
        revisions.append(session["scopeRevision"])
    revision, competing_revision = revisions

    test_id = page.get_by_test_id
    rows = test_id("device-row")
    checked = rows.locator('input[type="checkbox"]:checked')
    select_page = page.get_by_role("checkbox", name="현재 페이지 전체 선택", exact=True)
    total = test_id("selection-total")
    def visible_selection(count):
        expect(checked).to_have_count(count)
        expect(page.get_by_text(f"현재 페이지에서 {count:,}대 선택", exact=True)).to_be_visible()

    select_results = test_id("select-results")
    clear = test_id("clear-selection")
    bulk = test_id("bulk-edit")
    site = page.get_by_label("사업장", exact=True)
    search = test_id("search")
    page_number = page.locator('[aria-current="page"]').filter(has_text="페이지")
    assignment_url = origin + API + "/assignments"
    limit_reason = page.get_by_text("최대 100대까지 일괄 편집할 수 있습니다.", exact=True)
    site_reason = page.get_by_text("같은 사업장의 기기만 일괄 편집할 수 있습니다.", exact=True)

    def selected(count):
        if count:
            expect(total).to_contain_text(re.compile(rf"(?<![\d,]){count:,}(?![\d,])"))
        else:
            expect(total.filter(has_text=re.compile(r"[1-9]"))).to_have_count(0)
            expect(checked).to_have_count(0)

    def listing_response(response, limit):
        url = urlsplit(response.url)
        return (url.path == API + "/clients" and response.request.method == "GET"
                and parse_qs(url.query).get("limit") == [str(limit)])

    def load_page(action, number=1):
        with page.expect_response(lambda response: listing_response(response, PAGE_SIZE)) as listing:
            action()
        response = listing.value
        require(response.status == 200, f"list returned HTTP {response.status}")
        body = response.json()
        expect(page_number).to_have_text(f"{number} 페이지")
        expect(rows).to_have_count(len(body["items"]))
        if body["items"]:
            expect(device_row(page, body["items"][0]["id"])).to_be_visible()
        return body["items"]

    def collect(count, baseline):
        responses = []

        def record(response):
            if listing_response(response, 100):
                responses.append(response)

        page.on("response", record)
        try:
            select_results.click()
            selected(count)
        finally:
            page.remove_listener("response", record)
        require(len(responses) == (len(baseline) + 99) // 100, "unexpected collection page count")
        ids = set()
        cursor = None
        as_of = None
        for response in responses:
            query = parse_qs(urlsplit(response.url).query)
            require(query.get("cursor", [None]) == [cursor], "collection cursor chain mismatch")
            require(response.status == 200, f"collection returned HTTP {response.status}")
            body = response.json()
            as_of = body["asOf"] if as_of is None else as_of
            require(body["asOf"] == as_of and body["scopeRevision"] == revision
                    and body["total"] == len(baseline), "collection snapshot changed")
            require(len(body["items"]) == min(100, len(baseline) - len(ids)),
                    "incorrect collection page size")
            for row in body["items"]:
                require(row["id"] not in ids and row["editVersion"], "duplicate or unversioned row")
                ids.add(row["id"])
            cursor = body["nextCursor"]
        require(not cursor and ids == baseline, "collection did not finish with all expected IDs")

    def review_and_save(devices, owner, status):
        bulk.click()
        page.get_by_role("checkbox", name="담당자 변경", exact=True).check()
        test_id("edit-owner").fill(owner)
        test_id("review-changes").click()
        review = page.locator("form").filter(has=test_id("confirm-changes"))
        expect(review.locator("li > strong")).to_have_count(len(devices))
        for row in devices:
            expect(review.get_by_text(f'{row["name"]} ({row["id"]})', exact=True)).to_be_visible()
        if status == 409:
            page.evaluate("""assignmentUrl => {
                const nativeFetch = window.fetch;
                const observed = window.__selectionConflict = {nativeFetch};
                window.fetch = async (input, init) => {
                    const method = init?.method ?? input.method ?? "GET";
                    const response = await nativeFetch(input, init);
                    if (response.url === assignmentUrl && method.toUpperCase() === "POST"
                            && response.status === 409) {
                        window.fetch = nativeFetch;
                        observed.body = await response.clone().json();
                    }
                    return response;
                };
            }""", assignment_url)
        try:
            with page.expect_response(lambda response: (
                response.url == assignment_url and response.request.method == "POST"
            )) as saved:
                test_id("confirm-changes").click()
            response = saved.value
            require(response.status == status, f"assignment returned HTTP {response.status}, expected {status}")
            payload = response.request.post_data_json
            targets = payload["targets"]
            require(len(targets) == len(devices) and
                    {item["id"]: item for item in targets} == {row["id"]: target(row) for row in devices}
                    and payload["changes"] == {"owner": owner}, "assignment payload ID, version or change mismatch")
            if status == 409:
                page.wait_for_function("() => 'body' in window.__selectionConflict")
                return page.evaluate("() => window.__selectionConflict.body")
            return response.json()
        finally:
            if status == 409:
                page.evaluate("""() => {
                    window.fetch = window.__selectionConflict.nativeFetch;
                    delete window.__selectionConflict;
                }""")

    expect(rows).to_have_count(PAGE_SIZE)
    expect(page.get_by_role("status").filter(has_text="조회 결과")).to_contain_text("1,202")
    select_page.check()
    selected(PAGE_SIZE)
    visible_selection(PAGE_SIZE)
    load_page(test_id("next").click, 2)
    selected(PAGE_SIZE)
    visible_selection(0)
    select_page.check()
    selected(100)
    select_page.uncheck()
    selected(PAGE_SIZE)
    expect(checked).to_have_count(0)
    load_page(test_id("previous").click)
    expect(checked).to_have_count(PAGE_SIZE)
    rows.first.get_by_test_id("open-device").click()
    expect(test_id("detail")).to_be_visible()
    test_id("close-detail").click()
    selected(PAGE_SIZE)
    expect(checked).to_have_count(PAGE_SIZE)

    # Interrupt a continuation after the first real page has been collected.
    collection_url = re.compile(r"/api/management/clients\?.*\blimit=100(?:&|$)")
    cancel = test_id("cancel-selection")

    def continuation(url):
        return bool(collection_url.search(url)) and "cursor" in parse_qs(urlsplit(url).query)

    held_routes = []

    def hold_continuation(route):
        held_routes.append(route)

    page.route(continuation, hold_continuation)
    try:
        with page.expect_request(lambda request: continuation(request.url)):
            select_results.click()
        expect(cancel).to_be_visible()
        selected(PAGE_SIZE)
        require(len(held_routes) == 1, "expected one pending collection continuation")
        cancel.click()
        expect(page.get_by_text("검색 결과 선택을 취소했습니다.", exact=True)).to_be_visible()
        expect(cancel).to_have_count(0)
        selected(PAGE_SIZE)
    finally:
        try:
            for route in held_routes:
                route.abort()
        finally:
            page.unroute(continuation, hold_continuation)

    def fail_continuation(route):
        route.abort()

    page.route(continuation, fail_continuation)
    try:
        select_results.click()
        expect(page.get_by_text(
            "검색 결과를 선택하지 못했습니다. 다시 시도해 주세요.", exact=True
        )).to_be_visible()
        expect(cancel).to_have_count(0)
        selected(PAGE_SIZE)
        expect(checked).to_have_count(PAGE_SIZE)
    finally:
        page.unroute(continuation, fail_continuation)

    collect(len(expected_ids), expected_ids)
    expect(checked).to_have_count(PAGE_SIZE)
    expect(limit_reason).to_be_visible()
    load_page(test_id("next").click, 2)
    selected(len(expected_ids))
    expect(checked).to_have_count(PAGE_SIZE)
    clear.click()
    selected(0)
    collect(len(expected_ids), expected_ids)
    first = load_page(lambda: site.select_option("s1"))
    selected(0)
    require(all(row["site"]["id"] == "s1" for row in first), "site filter returned another site")
    expect(page.get_by_role("status").filter(has_text="조회 결과")).to_contain_text("601")

    select_page.check()
    second = load_page(test_id("next").click, 2)
    expect(checked).to_have_count(0)
    select_page.check()
    selected(100)
    expect(bulk).to_be_enabled()
    expect(site_reason).to_have_count(0)
    third = load_page(test_id("next").click, 3)
    extra = device_row(page, third[0]["id"]).get_by_role("checkbox")
    extra.check()
    selected(101)
    expect(limit_reason).to_be_visible()
    expect(site_reason).to_have_count(0)
    expect(bulk.and_(page.locator(":enabled"))).to_have_count(0)
    extra.uncheck()
    selected(100)
    expect(checked).to_have_count(0)
    owner = f"Selection acceptance {uuid4().hex}"
    require(review_and_save(first + second, owner, 200) == {"updated": 100}, "expected 100 updates")
    expect(page.get_by_text("100대의 분류를 저장했습니다.", exact=True)).to_be_visible()
    selected(0)

    load_page(lambda: site.select_option(""))
    mixed = load_page(lambda: search.fill("Scale Device 000"))
    pair = [next(row for row in mixed if row["site"]["id"] == key) for key in ("s1", "s2")]
    for row in pair:
        device_row(page, row["id"]).get_by_role("checkbox").check()
    selected(2)
    expect(site_reason).to_be_visible()
    expect(limit_reason).to_have_count(0)
    expect(bulk.and_(page.locator(":enabled"))).to_have_count(0)

    # Keep both selected rows in the same site so a rejected write also proves atomicity.
    same_site = load_page(lambda: site.select_option("s1"))
    selected(0)
    stale, other = same_site[:2]
    for row in (stale, other):
        device_row(page, row["id"]).get_by_role("checkbox").check()
    selected(2)
    before = detail(competitor, competing_revision, other["id"])
    current = detail(competitor, competing_revision, stale["id"])
    require(target(current) == target(stale), "expected original selection version")
    require(post(competitor, competing_revision, [target(current)], {"owner": owner + " rival"}, 200)
            == {"updated": 1}, "competing assignment failed")
    changed = detail(competitor, competing_revision, stale["id"])
    require(changed["editVersion"] != stale["editVersion"], "competing write did not change the version")
    collect(len(same_site), {row["id"] for row in same_site})
    require(review_and_save(same_site, owner + " conflict", 409) == {"code": "stale-assignment"},
            "expected stale-assignment conflict")
    expect(page.get_by_role("alert")).to_contain_text("다른 변경이 먼저 저장되었습니다.")
    for observed in (changed, before):
        current = detail(competitor, competing_revision, observed["id"])
        require(target(current) == target(observed) and current["owner"] == observed["owner"],
                "conflicting assignment changed persisted state")
    page.get_by_role("button", name="다시 조회", exact=True).click()
    selected(0)
    print("PASS PRD-10 scale selection, cross-page review, assignment limits and version conflict")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", required=True, type=Path)
    parser.add_argument("--chrome", action="store_true", help="use installed Chrome")
    args = parser.parse_args()
    from playwright.sync_api import expect, sync_playwright

    config, provider, ids = scale_fixture(args.config.resolve(strict=True))
    pins = ",".join(spki_pin(cert) for cert in (config["tls"]["cert"], provider["cert"]))
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(
            channel="chrome" if args.chrome else "chromium",
            args=[f"--ignore-certificate-errors-spki-list={pins}"],
        )
        try:
            pages = [browser.new_context().new_page() for _ in range(2)]
            check_selection(*pages, config, ids, expect)
        finally:
            browser.close()


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        # Browser and configuration exceptions can embed request URLs or JSON.
        if type(error) is RuntimeError:
            print(f"FAIL {error}", file=sys.stderr)
        else:
            from traceback import extract_tb

            lines = [str(frame.lineno) for frame in extract_tb(error.__traceback__)
                     if frame.filename == __file__]
            print(f"FAIL {type(error).__name__} in selection.py (lines {', '.join(lines)})",
                  file=sys.stderr)
        sys.exit(1)
