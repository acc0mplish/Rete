#!/usr/bin/env python3
"""Check PRD-12 against a fresh HTTPS management fixture."""

import argparse
from datetime import datetime
import json
import os
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from check import API, DEVICES, api, require, sign_in, spki_pin
from reports import send_report


TARGETS = {"linux": "2.0.0", "windows": "3.0.0"}
LONG_VERSION = "1.9.0+".ljust(128, "v")


def prepare(path):
    config = json.loads(path.read_text(encoding="utf-8"))
    require(
        path.name == "server.json" and {device["id"] for device in config["devices"]} == set(DEVICES)
        and not os.path.lexists(config["db"]),
        "A fresh setup.py server.json is required",
    )
    database = path.with_name("fleet-versions.sqlite")
    require(not os.path.lexists(database), "Version test DB already exists")
    config.update(
        db=str(database),
        versionTargets=TARGETS,
        collectionOutages=[{"site": "s1", "lastConfirmedAt": None}],
        plannedAssets=[{"id": "planned", "name": "Office-Planned", "site": "s1"}],
    )
    output = path.with_name("server-versions.json")
    descriptor = os.open(output, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    with os.fdopen(descriptor, "w", encoding="utf-8") as stream:
        json.dump(config, stream, ensure_ascii=False, indent=2)
        stream.write("\n")
    print(output)


def scope(page, origin, subject, role, sites):
    sign_in(page, origin, subject)
    session = api(page, "/me")
    require(session["principal"]["role"] == role
            and {site["id"] for site in session["scope"]["sites"]} == sites,
            f"{subject} role or site scope mismatch")
    return session["scopeRevision"]


def check_filter(page, value, expect, expected_ids):
    def request_matches(response):
        url = urlsplit(response.url)
        return (response.request.method == "GET" and url.path == API + "/clients"
                and parse_qs(url.query, keep_blank_values=True).get("versionState") == [value])

    with page.expect_response(request_matches) as pending:
        page.get_by_test_id("version-state-filter").select_option(value)
    response = pending.value
    require(response.status == 200, f"UI versionState={value} returned HTTP {response.status}")
    result = response.json()
    require({row["id"] for row in result["items"]} == expected_ids
            and result["total"] == len(expected_ids) and result["planned"] == 0
            and all(row["versionTarget"]["state"] == value for row in result["items"]),
            f"UI versionState={value} response mismatch")
    expect(page.get_by_test_id("device-row")).to_have_count(len(expected_ids))


def check_mobile_row(page, expect):
    row = page.get_by_test_id("device-row").filter(has_text=DEVICES["pc1"])
    expect(row.get_by_test_id("version-target").filter(visible=True)).to_contain_text("목표 미달")
    version = row.get_by_text(LONG_VERSION, exact=False).filter(visible=True)
    expect(version).to_have_count(1)
    expect(version).to_be_visible()
    version.scroll_into_view_if_needed()
    fits = version.evaluate("""element => {
        const root = document.documentElement;
        const range = document.createRange();
        range.selectNodeContents(element);
        const rects = Array.from(range.getClientRects()).filter(rect => rect.width > 0);
        return innerWidth === 390 && root.scrollWidth <= root.clientWidth
            && rects.length > 0 && rects.every(rect => rect.left >= -1 && rect.right <= root.clientWidth + 1);
    }""")
    require(fits, "390px row overflows or hides the long reported version")
    return row


def check_versions(admin, viewer, config, reporter, directory, expect):
    origin = config["origin"]
    revision = scope(admin, origin, "u1", "admin", {"s1", "s2"})
    initial = api(admin, "/clients", revision=revision)
    require(initial["versionCounts"] == {"below": 0, "met": 0, "unknown": 2, "unconfigured": 0}
            and initial["planned"] == 1, "Initial version counts mismatch")
    check_filter(admin, "unknown", expect, {"pc1", "pc2"})

    send_report(reporter, {"sequence": 1, "os": "linux", "version": LONG_VERSION})
    send_report({
        **reporter, "id": "pc2", "cert": str(directory / "pc2.pem"), "key": str(directory / "pc2.key"),
    }, {"sequence": 1, "os": "windows", "version": "3.0.0+build"})

    check_filter(admin, "below", expect, {"pc1"})
    expect(admin.get_by_test_id("device-row").get_by_test_id("version-target").filter(visible=True)).to_contain_text("목표 미달")
    detail = api(admin, "/clients/pc1", revision=revision)["device"]
    require(detail["versionTarget"] == {"target": "2.0.0", "state": "below"}
            and detail["version"] == LONG_VERSION and detail["reportState"] == "pending"
            and detail["lastReportAt"], "Latest version must survive pending report state")
    received = datetime.fromisoformat(detail["lastReportAt"].replace("Z", "+00:00"))
    require(received.tzinfo is not None, "Receipt time lacks timezone")
    met = api(admin, "/clients/pc2", revision=revision)["device"]
    require(met["versionTarget"] == {"target": "3.0.0", "state": "met"},
            "Windows target or build metadata comparison mismatch")
    for query in ("versionState=bogus", "versionState=below&versionState=met"):
        require(api(admin, "/clients?" + query, 400, revision) == {"code": "invalid-query"},
                "Invalid versionState query was accepted")

    revision = scope(viewer, origin, "u2", "viewer", {"s1"})
    scoped = api(viewer, "/clients", revision=revision)
    require(scoped["versionCounts"] == {"below": 1, "met": 0, "unknown": 0, "unconfigured": 0}
            and [row["id"] for row in scoped["items"]] == ["pc1"], "Viewer counts leaked another site")
    require(api(viewer, "/clients/pc2", 404, revision) == {"code": "not-found"},
            "Viewer can access a device outside its scope")
    check_filter(viewer, "met", expect, set())
    check_filter(viewer, "below", expect, {"pc1"})
    row = check_mobile_row(viewer, expect)
    row.get_by_test_id("open-device").click()
    panel = viewer.get_by_test_id("detail")
    target = panel.get_by_test_id("detail-version-target")
    expect(target).to_be_visible()
    expect(target).to_contain_text("목표 미달")
    expect(target).to_contain_text("2.0.0")
    expect(target.get_by_text(LONG_VERSION, exact=True)).to_be_visible()
    expect(target.locator("time")).to_have_attribute("datetime", detail["lastReportAt"])
    expect(target.get_by_text("실제 설치 버전은 기기에서 직접 확인하세요.", exact=False)).to_be_visible()
    require(viewer.evaluate("document.documentElement.scrollWidth <= 390"), "390px detail overflows")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--prepare", action="store_true")
    mode.add_argument("--chrome", action="store_true", help="Use installed Chrome")
    args = parser.parse_args()

    try:
        path = args.config.resolve(strict=True)
        if args.prepare:
            prepare(path)
            return 0

        from playwright.sync_api import expect, sync_playwright

        require(path.name == "server-versions.json", "Use the prepared server-versions.json")
        config = json.loads(path.read_text(encoding="utf-8"))
        reporter = json.loads(path.with_name("report.json").read_text(encoding="utf-8"))
        pins = ",".join(spki_pin(cert) for cert in (config["tls"]["cert"], path.with_name("provider.pem")))
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(
                channel="chrome" if args.chrome else "chromium",
                args=[f"--ignore-certificate-errors-spki-list={pins}"],
            )
            try:
                admin = browser.new_page()
                viewer = browser.new_page(viewport={"width": 390, "height": 844})
                check_versions(admin, viewer, config, reporter, path.parent, expect)
            finally:
                browser.close()
    except Exception as error:
        print(f"FAIL {error}")
        return 1

    print("PASS PRD-12 mTLS reports, OIDC scope, version filter and 390px inventory")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
