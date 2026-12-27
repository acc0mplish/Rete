#!/usr/bin/env python3
"""Check PRD-18 with a fresh synthetic setup.py fixture and running HTTPS/OIDC."""

import argparse
import json
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from check import API, DEVICES, api, inventory, require, sign_in, spki_pin, unreported
from features import FIRST_FEATURES, STATUS_LABELS
from reports import send_report


STATUS_NAMES = {**STATUS_LABELS, "unknown": "미보고"}
FEATURE_NAMES = {"terminal": "터미널", "core.host": "호스트"}


def check_listing(result, revision, feature, reports, counts):
    rows = result["items"]
    require(result["scopeRevision"] == revision and result.get("featureFilters") is True,
            "Feature support or scope revision mismatch")
    require(result["total"] == len(reports) == len(rows)
            and {row["id"] for row in rows} == reports.keys(), "Unexpected device results")
    if feature is None:
        require("featureCounts" not in result and all("featureReport" not in row for row in rows),
                "Unfiltered list exposes feature data")
        return

    expected = dict.fromkeys(STATUS_NAMES, 0)
    expected.update(counts)
    actual = result.get("featureCounts")
    require(actual == expected and all(type(value) is int for value in actual.values()),
            f"{feature}: expected counts {expected}, got {actual}")
    require(result["planned"] == 0, "Feature filter includes planned devices")
    for row in rows:
        require(row.get("featureReport") == {"id": feature, "status": reports[row["id"]]},
                f'{row["id"]}: unexpected feature report')


def check_screen(page, expect, feature, status, reports, counts):
    expect(page.get_by_test_id("feature-filter")).to_have_value(feature or "")
    statuses = page.get_by_test_id("feature-status-filter")
    expect(statuses).to_have_value(status or "")
    expect(page.get_by_text("마지막 보고 기준이며 현재 실행 승인 여부와 무관합니다.", exact=True)).to_be_visible()
    rows = page.get_by_test_id("device-row")
    expect(rows).to_have_count(len(reports))
    if feature is None:
        expect(statuses).to_be_disabled()
        expect(rows.get_by_test_id("feature-report")).to_have_count(0)
    else:
        expect(statuses).to_be_enabled()
        for value, label in STATUS_NAMES.items():
            option = statuses.locator(f'option[value="{value}"]')
            if value == "not-applicable" and feature != "core.host":
                expect(option).to_have_count(0)
            else:
                expect(option).to_have_text(f"{label} ({counts.get(value, 0)})")

    for device_id, reported_status in reports.items():
        opener = page.get_by_role("button", name=f"{DEVICES[device_id]} ({device_id}) 상세 열기", exact=True)
        row = rows.filter(has=opener)
        expect(row).to_be_visible()
        if feature is not None:
            expect(row.get_by_test_id("feature-report")).to_have_text(
                f"{FEATURE_NAMES[feature]} · {STATUS_NAMES[reported_status]}"
            )
    if not reports:
        expect(page.get_by_text("조건에 맞는 클라이언트가 없습니다", exact=True)).to_be_visible()

    dimensions = page.locator('[role="group"][aria-label="클라이언트 검색 조건"]').evaluate(
        """group => {
            const root = document.documentElement;
            const controlsFit = [...group.querySelectorAll("select, input, button")].every(control => {
                const {left, right} = control.getBoundingClientRect();
                return left >= -1 && right <= root.clientWidth + 1;
            });
            return {width: innerWidth, documentFits: root.scrollWidth <= root.clientWidth, controlsFit};
        }"""
    )
    require(dimensions == {"width": 390, "documentFits": True, "controlsFit": True},
            f"390px layout overflow: {dimensions}")


def change_filters(page, expect, revision, action, feature, status, reports, counts):
    def matches(response):
        url = urlsplit(response.url)
        query = parse_qs(url.query, keep_blank_values=True)
        return (response.request.method == "GET" and url.path == API + "/clients"
                and query.get("feature") == ([feature] if feature else None)
                and query.get("featureStatus") == ([status] if status else None))

    with page.expect_response(matches) as pending:
        action()
    response = pending.value
    require(response.status == 200, f"Feature query HTTP {response.status}")
    check_listing(response.json(), revision, feature, reports, counts)
    check_screen(page, expect, feature, status, reports, counts)


def check_filters(admin, viewer, config, reporter, expect):
    origin = config["origin"]
    sign_in(admin, origin, "u1")
    revision = api(admin, "/me")["scopeRevision"]
    for row in inventory(admin, revision, DEVICES).values():
        unreported(row)
    require(reporter["id"] == "pc1", "Expected the pc1 mTLS reporter")
    send_report(reporter, {"sequence": 1, "os": "linux", "version": "1.0.1", "features": FIRST_FEATURES})

    admin.reload()
    all_devices = dict.fromkeys(DEVICES)
    check_listing(api(admin, "/clients", revision=revision), revision, None, all_devices, {})
    check_screen(admin, expect, None, None, all_devices, {})
    feature = admin.get_by_test_id("feature-filter")
    status = admin.get_by_test_id("feature-status-filter")
    terminal_counts = {"policy-blocked": 1, "unknown": 1}
    change_filters(admin, expect, revision, lambda: feature.select_option("terminal"), "terminal", None,
                   {"pc1": "policy-blocked", "pc2": "unknown"}, terminal_counts)
    change_filters(admin, expect, revision, lambda: status.select_option("policy-blocked"),
                   "terminal", "policy-blocked", {"pc1": "policy-blocked"}, terminal_counts)
    change_filters(admin, expect, revision, lambda: status.select_option("unknown"),
                   "terminal", "unknown", {"pc2": "unknown"}, terminal_counts)
    host_counts = {"not-applicable": 1, "unknown": 1}
    change_filters(admin, expect, revision, lambda: feature.select_option("core.host"), "core.host", None,
                   {"pc1": "not-applicable", "pc2": "unknown"}, host_counts)
    change_filters(admin, expect, revision, lambda: status.select_option("not-applicable"),
                   "core.host", "not-applicable", {"pc1": "not-applicable"}, host_counts)
    reset = admin.get_by_role("button", name="조건 초기화", exact=True)
    change_filters(admin, expect, revision, reset.click, None, None, all_devices, {})

    sign_in(viewer, origin, "u2")
    session = api(viewer, "/me")
    require(session["principal"]["role"] == "viewer"
            and {site["id"] for site in session["scope"]["sites"]} == {"s1"}, "Unexpected viewer scope")
    revision = session["scopeRevision"]
    require(api(viewer, "/clients/pc2", expected=404, revision=revision) == {"code": "not-found"},
            "Viewer can access out-of-scope device")
    feature = viewer.get_by_test_id("feature-filter")
    status = viewer.get_by_test_id("feature-status-filter")
    viewer_counts = {"policy-blocked": 1}
    change_filters(viewer, expect, revision, lambda: feature.select_option("terminal"), "terminal", None,
                   {"pc1": "policy-blocked"}, viewer_counts)
    expect(viewer.get_by_test_id("select-results")).to_have_count(0)
    change_filters(viewer, expect, revision, lambda: status.select_option("unknown"),
                   "terminal", "unknown", {}, viewer_counts)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True, help="Fresh synthetic fixture server.json")
    parser.add_argument("--chrome", action="store_true", help="Use installed Chrome")
    args = parser.parse_args()

    from playwright.sync_api import expect, sync_playwright

    path = args.config.resolve(strict=True)
    config = json.loads(path.read_text(encoding="utf-8"))
    provider = json.loads(path.with_name("provider.json").read_text(encoding="utf-8"))
    reporter = json.loads(path.with_name("report.json").read_text(encoding="utf-8"))
    pins = ",".join(spki_pin(cert) for cert in (config["tls"]["cert"], provider["cert"]))
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(
            channel="chrome" if args.chrome else "chromium",
            args=[f"--ignore-certificate-errors-spki-list={pins}"],
        )
        try:
            viewport = {"width": 390, "height": 844}
            admin = browser.new_page(viewport=viewport)
            viewer = browser.new_page(viewport=viewport)
            check_filters(admin, viewer, config, reporter, expect)
        finally:
            browser.close()
    print("PASS PRD-18 mTLS feature filters, counts, reset, OIDC viewer scope and 390px layout")


if __name__ == "__main__":
    main()
