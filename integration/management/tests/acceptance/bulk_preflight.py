#!/usr/bin/env python3
"""Verify PRD-38 against a fresh, running setup.py HTTPS/OIDC fixture."""

import argparse
from datetime import datetime
import json
from pathlib import Path
import re

from check import API, DEVICES, api, inventory, require, sign_in, spki_pin
from fleet import detail, target
from organization import SITES, expect_rows
from preflight import PLATFORMS
from reports import OS_LABELS, send_report


PREVIEW = API + "/preflight-preview"
ORIGIN = "https://console.localhost:9443"
ISSUER = "https://localhost:9445"
REPORT_ENDPOINT = "https://127.0.0.1:9444/api/management/reports"
ISO_MILLISECONDS = r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z"
WINDOWS = {**PLATFORMS[0][1], "space": "insufficient"}
MACOS = {**PLATFORMS[1][1], "space": "enough"}
LINUX = PLATFORMS[2][1]


def load_fixture(path):
    path = path.resolve(strict=True)
    config, provider, reporter = (
        json.loads(path.with_name(name).read_text(encoding="utf-8"))
        for name in ("server.json", "provider.json", "report.json")
    )
    devices = {device["id"]: device for device in config["devices"]}
    require(
        path.name == "server.json"
        and config["origin"] == ORIGIN
        and config["oidc"]["issuer"] == provider["issuer"] == ISSUER
        and config["oidc"]["clientId"] == provider["clientId"] == "test-console"
        and config["organization"]["label"] == "Rete 검증 조직"
        and config["reportPort"] == 9444
        and reporter["endpoint"] == REPORT_ENDPOINT
        and reporter["id"] == "pc1"
        and set(devices) == set(DEVICES)
        and all(
            devices[id]["name"] == DEVICES[id]
            and devices[id]["site"] == SITES[id]
            and devices[id]["generation"] == 1
            for id in DEVICES
        )
        and reporter["generation"] == 1,
        "Fresh setup.py fixture required",
    )

    def fixture_file(name):
        file = path.with_name(name)
        require(file.is_file() and file.resolve() == file, f"Missing local fixture file: {name}")
        return str(file)

    certificates = [fixture_file("server.pem"), fixture_file("provider.pem")]
    require([config["tls"]["cert"], provider["cert"]] == certificates,
            "Unexpected fixture TLS certificates")
    reporters = {
        id: {
            "endpoint": REPORT_ENDPOINT, "id": id, "generation": devices[id]["generation"],
            "ca": fixture_file("ca.pem"), "cert": fixture_file(f"{id}.pem"),
            "key": fixture_file(f"{id}.key"),
        }
        for id in DEVICES
    }
    require(all(reporter.get(key) == value for key, value in reporters["pc1"].items()),
            "Unexpected fixture report configuration")
    return certificates, reporters


def timestamp(value):
    require(isinstance(value, str) and re.fullmatch(ISO_MILLISECONDS, value),
            "Expected UTC timestamp with milliseconds")
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def run_preview(page, revision, snapshots, expected, reporters, expect):
    def is_preview(response):
        return response.url == ORIGIN + PREVIEW and response.request.method == "POST"

    run = page.get_by_test_id("bulk-preflight-run")
    expect(run).to_be_enabled()
    with page.expect_response(is_preview) as pending:
        run.click()
    response = pending.value
    require(response.status == 200, f"Bulk preflight HTTP {response.status}")
    targets = response.request.post_data_json
    require(isinstance(targets, dict) and set(targets) == {"targets"}
            and isinstance(targets["targets"], list) and len(targets["targets"]) == 2,
            "Expected a bulk request for both sites")
    ids = [item["id"] for item in targets["targets"]]
    require(set(ids) == set(DEVICES)
            and targets["targets"] == [target(snapshots[id]) for id in ids],
            "Bulk preview used the wrong selection or edit versions")

    result = response.json()
    require(set(result) == {"scopeRevision", "asOf", "items"}
            and result["scopeRevision"] == revision, "Unexpected bulk preview envelope")
    as_of = timestamp(result["asOf"])
    items = []
    for id in ids:
        os_name, status, evidence = expected[id]
        device = snapshots[id]
        if evidence is not None:
            received_at = device["lastReportAt"]
            require(0 <= (as_of - timestamp(received_at)).total_seconds() <= 180,
                    f"{id} preview evidence outside the freshness window")
            evidence = {**evidence, "receivedAt": received_at}
            require(device.get("preflight") == evidence, f"{id} detail evidence differs")
        else:
            require(device.get("preflight") is None, f"{id} detail retained old evidence")
        items.append({"id": id, "generation": reporters[id]["generation"], "os": os_name,
                      "status": status, "preflight": evidence})
    require(result["items"] == items, "Bulk preview rows differ from current report evidence")
    expect(page.get_by_test_id("bulk-preflight-row")).to_have_count(2)
    expect(page.get_by_test_id("bulk-preflight-summary").locator(
        f'time[datetime="{result["asOf"]}"]'
    )).to_be_visible()
    return result


def row_for(page, id):
    return page.get_by_test_id("bulk-preflight-row").filter(
        has=page.get_by_text(id, exact=True)
    )


def open_row(row, expect):
    summary = row.get_by_test_id("bulk-preflight-details")
    expect(summary).to_be_visible()
    details = summary.locator("xpath=parent::details")
    if details.get_attribute("open") is None:
        summary.click()
    expect(details).to_have_js_property("open", True)
    return details


def check_layout(page, expect):
    rows = page.get_by_test_id("bulk-preflight-row")
    expect(rows).to_have_count(2)
    require(rows.first.evaluate("""element => {
        const root = document.documentElement;
        const rows = document.querySelectorAll('[data-testid="bulk-preflight-row"]');
        return innerWidth === 390 && root.scrollWidth <= root.clientWidth
            && [...rows].every(row => {
                const bounds = row.getBoundingClientRect();
                return bounds.left >= -1 && bounds.right <= root.clientWidth + 1
                    && row.scrollWidth <= row.clientWidth + 1;
            });
    }"""), "Bulk preflight overflows at 390px")


def check_viewer(viewer, session, in_scope_target, expect):
    revision = session["scopeRevision"]
    expect_rows(viewer, expect, ["pc1"])
    expect(viewer.get_by_test_id("bulk-preflight-run")).to_have_count(0)
    response = viewer.evaluate("""async ([url, revision, target]) => {
        const response = await fetch(url, {
            method: "POST",
            headers: {"Content-Type": "application/json", "X-Rete-Scope-Revision": revision},
            body: JSON.stringify({targets: [target]}),
        });
        return {status: response.status, body: await response.json()};
    }""", [PREVIEW, revision, in_scope_target])
    require(response == {"status": 403, "body": {"code": "forbidden"}},
            "Viewer bulk preflight was not forbidden")


def check_bulk_preflight(admin, viewer, reporters, expect):
    for page, subject in ((admin, "u1"), (viewer, "u2")):
        sign_in(page, ORIGIN, subject)
    session = api(admin, "/me")
    viewer_session = api(viewer, "/me")
    require(session["principal"]["role"] == "admin" and session.get("bulkPreflightSupported") is True,
            "Admin bulk preflight capability missing")
    require(viewer_session["principal"]["role"] == "viewer"
            and "bulkPreflightSupported" not in viewer_session, "Unexpected viewer capability")
    revision = session["scopeRevision"]
    listing = inventory(admin, revision, DEVICES)
    for id, device in listing.items():
        require(device["site"]["id"] == SITES[id] and detail(admin, revision, id)["recentReports"] == [],
                f"{id} must start unreported at its fixture site")

    def snapshots():
        return {id: detail(admin, revision, id) for id in DEVICES}

    send_report(reporters["pc1"], {"sequence": 1, "os": "windows", "version": "1.0.1",
                                   "preflight": WINDOWS})
    send_report(reporters["pc2"], {"sequence": 1, "os": "macos", "version": "1.0.1",
                                   "preflight": MACOS})
    admin.reload()
    expect_rows(admin, expect, DEVICES)
    admin.get_by_test_id("select-results").click()
    statuses = {"pc1": ("windows", "insufficient", WINDOWS), "pc2": ("macos", "enough", MACOS)}
    initial = run_preview(admin, revision, snapshots(), statuses, reporters, expect)
    summary = admin.get_by_test_id("bulk-preflight-summary")
    expect(summary).to_contain_text(re.compile(r"전체\s*2\s*대"))
    expect(summary).to_contain_text(re.compile(r"공간 부족\s*1\s*대"))
    expect(summary).to_contain_text(re.compile(r"공간 충족\s*1\s*대"))

    filters = admin.get_by_test_id("bulk-preflight-filter")
    rows = admin.get_by_test_id("bulk-preflight-row")
    for id, (_, status, _) in statuses.items():
        filters.select_option(status)
        expect(rows).to_have_count(1)
        expect(row_for(admin, id)).to_be_visible()
    filters.select_option("all")
    expect(rows).to_have_count(2)
    for item in initial["items"]:
        row = row_for(admin, item["id"])
        expect(row).to_contain_text(OS_LABELS[item["os"]])
        expect(row.locator('dt:text-is("등록 세대") + dd')).to_have_text(str(item["generation"]))
        label = "공간 부족" if item["status"] == "insufficient" else "공간 충족"
        expect(row.locator('dt:text-is("상태") + dd')).to_have_text(label)
        checks = open_row(row, expect).get_by_test_id("platform-checks")
        expect(checks.locator("time")).to_have_attribute("datetime", item["preflight"]["receivedAt"])
        if item["id"] == "pc1":
            expect(checks.get_by_test_id("preflight-space")).to_contain_text("여유 공간을 확보")
        else:
            expect(checks.get_by_test_id("preflight-space")).to_contain_text("충족")
            expect(checks.get_by_test_id("preflight-screen")).to_contain_text("허용 안 됨")
    check_layout(admin, expect)

    send_report(reporters["pc1"], {"sequence": 2, "os": "linux", "version": "1.0.2",
                                   "preflight": LINUX})
    statuses["pc1"] = ("linux", "unknown", LINUX)
    refreshed = run_preview(admin, revision, snapshots(), statuses, reporters, expect)
    require(timestamp(refreshed["asOf"]) > timestamp(initial["asOf"]), "Requery did not advance asOf")
    filters.select_option("all")
    linux = open_row(row_for(admin, "pc1"), expect).get_by_test_id("platform-checks")
    expect(linux.get_by_test_id("preflight-session")).to_contain_text("Wayland")
    expect(linux.get_by_test_id("preflight-capture")).to_contain_text("포털 승인 대기")
    expect(linux.get_by_test_id("preflight-capture")).to_contain_text("승인 창을 확인")
    expect(linux.get_by_test_id("preflight-service")).to_have_count(0)

    send_report(reporters["pc1"], {"sequence": 3, "os": "linux", "version": "1.0.3"})
    statuses["pc1"] = ("linux", "missing", None)
    run_preview(admin, revision, snapshots(), statuses, reporters, expect)
    filters.select_option("missing")
    expect(rows).to_have_count(1)
    missing_row = row_for(admin, "pc1")
    expect(missing_row.locator('dt:text-is("상태") + dd')).to_have_text("점검 누락")
    missing = open_row(missing_row, expect)
    expect(missing.get_by_text("설치 전 점검을 수집하는지 확인", exact=False)).to_be_visible()
    expect(missing.get_by_test_id("platform-checks")).to_have_count(0)
    expect(missing.get_by_text("포털 승인 대기")).to_have_count(0)

    admin.get_by_test_id("clear-selection").click()
    expect(summary).to_have_count(0)
    expect(rows).to_have_count(0)
    expect(admin.get_by_test_id("bulk-preflight-run")).to_have_count(0)
    check_viewer(viewer, viewer_session, target(snapshots()["pc1"]), expect)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True, help="Fresh fixture server.json")
    parser.add_argument("--chrome", action="store_true", help="Use installed Chrome")
    args = parser.parse_args()

    from playwright.sync_api import expect, sync_playwright

    certificates, reporters = load_fixture(args.config)
    pins = ",".join(spki_pin(cert) for cert in certificates)
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(
            channel="chrome" if args.chrome else "chromium",
            args=[f"--ignore-certificate-errors-spki-list={pins}"],
        )
        try:
            viewport = {"width": 390, "height": 844}
            admin = browser.new_page(viewport=viewport)
            viewer = browser.new_page(viewport=viewport)
            check_bulk_preflight(admin, viewer, reporters, expect)
        finally:
            browser.close()
    print("PASS PRD-38 bulk preflight, OIDC/mTLS, 390px, report replacement and viewer denial")


if __name__ == "__main__":
    main()
