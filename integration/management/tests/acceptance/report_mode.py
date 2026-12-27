#!/usr/bin/env python3
"""Check PRD-23 against a fresh local setup.py fixture over HTTPS and OIDC."""

import argparse
import json
from pathlib import Path
from urllib.parse import urlencode, urlsplit

from check import API, DEVICES, api, inventory, require, sign_in, spki_pin, unreported
from fleet import detail
from report_control import DEVICE, VIEWPORT, check_mobile, post_control


SITES = {"pc1": "s1", "pc2": "s2"}
OPTION_LABELS = {"": "관리 보고 전체", "accepting": "수락 중", "suspended": "정지"}


def session_scope(page, origin, subject, role):
    sign_in(page, origin, subject)
    session = api(page, "/me")
    require(session["principal"]["role"] == role, f"Expected {subject} to be {role}")
    return session["scopeRevision"]


def row(page, device):
    return page.get_by_test_id("device-row").filter(has_text=DEVICES[device])


def check_options(control, counts, expect):
    expect(control).to_be_visible()
    for value, label in OPTION_LABELS.items():
        count = counts[value] if value else sum(counts.values())
        expect(control.locator(f'option[value="{value}"]')).to_have_text(f"{label} ({count}대)")


def check_listing(page, scope, visible, suspended, mode, expect):
    accepting = visible - suspended
    counts = {"accepting": len(accepting), "suspended": len(suspended)}
    expected = {"": visible, "accepting": accepting, "suspended": suspended}[mode]
    query = "?" + urlencode({"reportMode": mode}) if mode else ""
    listing = api(page, "/clients" + query, revision=scope)
    items = listing["items"]
    require(listing["scopeRevision"] == scope and listing["reportModeCounts"] == counts
            and listing["total"] == len(expected) == len(items)
            and {item["id"] for item in items} == expected,
            f"Unexpected {mode or 'all'} listing for {sorted(visible)}")
    if mode:
        require(listing["planned"] == 0, "Mode filter included planned assets")

    for item in items:
        unreported(item)
        if item["id"] in suspended:
            require(item.get("reportSuspended") is True, "Suspended row lost its marker")
        else:
            require("reportSuspended" not in item, "Accepting row exposed a suspension marker")

    control = page.get_by_test_id("report-mode-filter")
    expect(control).to_have_value(mode)
    check_options(control, counts, expect)
    expect(page.get_by_test_id("device-row")).to_have_count(len(expected))
    for device in DEVICES:
        expect(row(page, device)).to_have_count(int(device in expected))
    expect(page.get_by_test_id("report-suspended-row")).to_have_count(len(expected & suspended))
    for device in expected & suspended:
        expect(row(page, device).get_by_test_id("report-suspended-row")).to_have_text("관리 보고 정지")
    expect(page.get_by_test_id("status-never-reported").locator("strong")).to_have_text(str(len(expected)))

    sites = {SITES[device] for device in expected - suspended}
    diagnostics = listing["siteDiagnostics"]
    require(len(diagnostics) == len(sites) and {entry["site"]["id"] for entry in diagnostics} == sites,
            f"Unexpected diagnostic sites for {mode or 'all'}")
    for entry in diagnostics:
        require(entry["cause"] == "report-delay"
                and entry["registered"] == entry["affected"] == entry["neverReported"] == 1,
                f'Unexpected diagnostic counts for {entry["site"]["id"]}')

    section = page.get_by_test_id("site-diagnostics")
    if not sites:
        expect(section).to_have_count(0)
    else:
        toggle = section.get_by_test_id("toggle-diagnostics")
        expect(toggle).to_contain_text(f"영향 사업장 {len(sites)}곳 · 영향 기기 {len(sites)}대")
        if section.get_attribute("open") is None:
            toggle.click()
        expect(section.get_by_text(
            "집계 기준 · 보고 상태 필터 제외 · 관리 보고 정지 기기 제외", exact=True
        )).to_be_visible()
        expect(section.get_by_test_id("diagnostic-site")).to_have_count(len(sites))
        for site in sites:
            entry = section.locator(f'[data-site-id="{site}"]')
            expect(entry).to_contain_text("보고 지연 · 영향 기기 1대")
            expect(entry).to_contain_text("최초 미보고 1대")
        check_mobile(section)
    check_mobile(control)


def check_suspended_filters(page, scope, visible, expect):
    suspended = {DEVICE}
    control = page.get_by_test_id("report-mode-filter")
    check_listing(page, scope, visible, suspended, "", expect)
    checkbox = row(page, DEVICE).get_by_role("checkbox")
    checkbox.check()
    expect(checkbox).to_be_checked()

    control.select_option("suspended")
    check_listing(page, scope, visible, suspended, "suspended", expect)
    expect(checkbox).not_to_be_checked()
    control.select_option("accepting")
    check_listing(page, scope, visible, suspended, "accepting", expect)

    page.get_by_role("button", name="조건 초기화", exact=True).click()
    check_listing(page, scope, visible, suspended, "", expect)
    expect(checkbox).not_to_be_checked()


def check_support_loss(page, expect):
    control = page.get_by_test_id("report-mode-filter")
    control.select_option("accepting")
    checkbox = row(page, DEVICE).get_by_role("checkbox")
    checkbox.check()
    expect(checkbox).to_be_checked()
    # Remove only the support signal from real responses in this fixture tab.
    page.evaluate("""path => {
        const fetch = window.fetch;
        window.restoreReportModeFetch = () => { window.fetch = fetch; };
        window.fetch = async (input, init) => {
            const url = new URL(input instanceof Request ? input.url : input, location.href);
            const response = await fetch(input, init);
            if (url.origin !== location.origin || url.pathname !== path || !response.ok) {
                return response;
            }
            const body = await response.json();
            delete body.reportModeCounts;
            return new Response(JSON.stringify(body), {
                status: response.status,
                headers: {"Content-Type": "application/json"},
            });
        };
    }""", API + "/clients")
    try:
        page.get_by_test_id("refresh").click()
        expect(page.get_by_role("alert")).to_contain_text("클라이언트 목록을 불러오지 못했습니다")
        expect(control).to_have_count(0)
        page.get_by_role("button", name="조건 초기화", exact=True).click()
        expect(checkbox).to_be_visible()
        expect(checkbox).not_to_be_checked()
        expect(control).to_have_count(0)
        section = page.get_by_test_id("site-diagnostics")
        section.get_by_test_id("toggle-diagnostics").click()
        expect(section.get_by_text("집계 기준 · 보고 상태 필터 제외", exact=True)).to_be_visible()
    finally:
        page.evaluate("""() => {
            window.restoreReportModeFetch();
            delete window.restoreReportModeFetch;
        }""")
    page.get_by_test_id("refresh").click()
    expect(control).to_be_visible()


def check_report_mode(admin, viewer, origin, expect):
    admin_scope = session_scope(admin, origin, "u1", "admin")
    viewer_scope = session_scope(viewer, origin, "u2", "viewer")
    sessions = ((admin, admin_scope, set(DEVICES)), (viewer, viewer_scope, {DEVICE}))
    for page, scope, visible in sessions:
        for item in inventory(page, scope, visible).values():
            unreported(item)
        check_listing(page, scope, visible, set(), "", expect)

    fresh = detail(admin, admin_scope, DEVICE)
    initial = fresh["reportControl"]
    require(initial["suspended"] is False and initial["events"] == [] and fresh["recentReports"] == [],
            "Expected a fresh pc1 fixture")
    suspended = post_control(admin, admin_scope, "suspend", initial["revision"], 200)
    require(suspended["suspended"] is True, "Suspend did not take effect")
    try:
        for page, scope, visible in sessions:
            page.reload()
            check_suspended_filters(page, scope, visible, expect)
    finally:
        resumed = post_control(admin, admin_scope, "resume", suspended["revision"], 200)
        require(resumed["suspended"] is False, "Resume did not take effect")

    for page, scope, visible in sessions:
        page.reload()
        check_listing(page, scope, visible, set(), "", expect)
        control = page.get_by_test_id("report-mode-filter")
        control.select_option("accepting")
        check_listing(page, scope, visible, set(), "accepting", expect)
        control.select_option("suspended")
        check_listing(page, scope, visible, set(), "suspended", expect)
        page.get_by_role("button", name="조건 초기화", exact=True).click()
        check_listing(page, scope, visible, set(), "", expect)
    check_support_loss(admin, expect)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True, help="Fresh fixture server.json")
    parser.add_argument("--chrome", action="store_true", help="Use installed Chrome")
    args = parser.parse_args()

    from playwright.sync_api import expect, sync_playwright

    path = args.config.resolve(strict=True)
    config = json.loads(path.read_text(encoding="utf-8"))
    provider = json.loads(path.with_name("provider.json").read_text(encoding="utf-8"))
    origin = config["origin"]
    require(urlsplit(origin).scheme == "https" and urlsplit(origin).hostname == "console.localhost"
            and config["organization"]["label"] == "Rete 검증 조직"
            and {device["id"]: device["site"] for device in config["devices"]} == SITES,
            "Expected the local synthetic setup.py fixture")
    pins = ",".join(spki_pin(cert) for cert in (config["tls"]["cert"], provider["cert"]))
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(
            channel="chrome" if args.chrome else "chromium",
            args=[f"--ignore-certificate-errors-spki-list={pins}"],
        )
        try:
            admin = browser.new_page(viewport=VIEWPORT)
            viewer = browser.new_page(viewport=VIEWPORT)
            check_report_mode(admin, viewer, origin, expect)
        finally:
            browser.close()
    print("PASS PRD-23 OIDC report modes, selection reset, diagnostics, resume and 390px layout")


if __name__ == "__main__":
    main()
