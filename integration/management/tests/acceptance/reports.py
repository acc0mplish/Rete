#!/usr/bin/env python3
"""Check PRD-11 against a fresh setup.py fixture with HTTPS and OIDC running."""

import argparse
from datetime import datetime
from http.client import HTTPSConnection
import json
from pathlib import Path
import ssl
from urllib.parse import urlsplit

from check import DEVICES, api, require, sign_in, spki_pin
from fleet import detail


LONG_VERSION = "1.0.1+".ljust(128, "v")
REPORTS = [
    {"sequence": 1, "os": "linux", "version": LONG_VERSION},
    {"sequence": 2, "os": "macos", "version": "1.0.2"},
    {"sequence": 3, "os": "windows", "version": "1.0.3"},
    {"sequence": 4, "os": "linux", "version": "1.0.4"},
]
OS_LABELS = {"linux": "Linux", "macos": "macOS", "windows": "Windows"}


def send_report(config, report, *, status=200, result=None):
    endpoint = urlsplit(config["endpoint"])
    context = ssl.create_default_context(cafile=config["ca"])
    context.load_cert_chain(config["cert"], config["key"])
    body = {"id": config["id"], "generation": config["generation"], **report}
    connection = HTTPSConnection(endpoint.hostname, endpoint.port, context=context, timeout=10)
    try:
        connection.request("POST", endpoint.path, json.dumps(body), {"Content-Type": "application/json"})
        with connection.getresponse() as response:
            require(response.status == status, f'Report {body["id"]}/{body["sequence"]}: '
                    f'HTTP {response.status}, expected {status}')
            expected = {"accepted": True} if result is None else result
            require(json.load(response) == expected, f'Unexpected report response for {body["id"]}')
    finally:
        connection.close()


def check_history(device, reports):
    history = device["recentReports"]
    require(len(history) == len(reports), f'{device["id"]}: unexpected report count')
    for entry, report in zip(history, reversed(reports)):
        require(set(entry) == {*report, "receivedAt"}
                and all(entry[key] == value for key, value in report.items()),
                f'{device["id"]}: unexpected report entry {entry}')
        received = datetime.fromisoformat(entry["receivedAt"].replace("Z", "+00:00"))
        require(received.tzinfo is not None, "Report timestamp lacks timezone")
    require(history[0]["receivedAt"] == device["lastReportAt"], "Latest report timestamp differs")
    return history


def open_reports(page, device_id, expect):
    row = page.get_by_test_id("device-row").filter(has_text=DEVICES[device_id])
    row.get_by_test_id("open-device").click()
    section = page.get_by_test_id("detail").get_by_test_id("recent-reports")
    expect(section.get_by_role("heading", name="최근 상태 보고", exact=True)).to_be_visible()
    return section


def check_entries(section, history, expect, *, folded=False):
    visible = history[:3] if folded else history
    entries = section.get_by_test_id("report-entry").filter(visible=True)
    expect(entries).to_have_count(len(visible))
    for index, report in enumerate(visible):
        entry = entries.nth(index)
        expect(entry).to_contain_text(report["version"])
        expect(entry).to_contain_text(OS_LABELS[report["os"]])
        current = entry.locator('dt:text-is("서버 수신 시각") + dd time')
        expect(current).to_have_attribute("datetime", report["receivedAt"])
        previous = entry.locator('dt:text-is("이전 보고 수신 시각") + dd')
        if index + 1 < len(history):
            expect(previous.locator("time")).to_have_attribute("datetime", history[index + 1]["receivedAt"])
        else:
            expect(previous).to_have_text("기록 없음")


def check_mobile_overflow(page, section, expect):
    version = section.get_by_text(LONG_VERSION, exact=True)
    expect(version).to_be_visible()
    version.scroll_into_view_if_needed()
    dimensions = version.evaluate("""element => {
        const root = document.documentElement;
        const range = document.createRange();
        range.selectNodeContents(element);
        const entry = element.closest('[data-testid="report-entry"]');
        const bounds = entry.getBoundingClientRect();
        const textFits = Array.from(range.getClientRects()).every(rect =>
            rect.left >= Math.max(0, bounds.left) - 1
            && rect.right <= Math.min(root.clientWidth, bounds.right) + 1);
        return {viewport: window.innerWidth, textFits,
            documentFits: root.scrollWidth <= root.clientWidth};
    }""")
    require(dimensions == {"viewport": 390, "textFits": True, "documentFits": True},
            f"390px layout overflow: {dimensions}")


def check_reports(admin, viewer, config, reporter, fixture, expect):
    origin = config["origin"]
    sign_in(admin, origin, "u1")
    admin_session = api(admin, "/me")
    require(admin_session["principal"]["role"] == "admin", "u1 must be admin")
    admin_revision = admin_session["scopeRevision"]
    for device_id in DEVICES:
        require(detail(admin, admin_revision, device_id)["recentReports"] == [],
                f"{device_id} fixture must start with empty history")

    for report in REPORTS:
        send_report(reporter, report)
    before = detail(admin, admin_revision, "pc1")
    history = check_history(before, REPORTS)
    duplicate = {**REPORTS[-1], "os": "windows", "version": "1.0.5-rejected-duplicate"}
    send_report(reporter, duplicate, status=409, result={"code": "invalid-sequence"})
    after = detail(admin, admin_revision, "pc1")
    for field in ("recentReports", "lastReportAt", "os", "version"):
        require(after[field] == before[field], f"Duplicate report changed {field}")

    other_device = next(device for device in config["devices"] if device["id"] == "pc2")
    other_reporter = {**reporter, "id": "pc2", "generation": other_device["generation"],
                      "cert": str(fixture / "pc2.pem"), "key": str(fixture / "pc2.key")}
    other_report = {"sequence": 1, "os": "windows", "version": "2.0.1-other-site"}
    send_report(other_reporter, other_report)
    other_history = check_history(detail(admin, admin_revision, "pc2"), [other_report])
    listing = api(admin, "/clients", revision=admin_revision)
    require(all("recentReports" not in device for device in listing["items"]),
            "List response exposed report history")

    single = open_reports(admin, "pc2", expect)
    check_entries(single, other_history, expect)
    expect(single.get_by_text("최근 2회 수신 간격 정상")).to_have_count(0)
    admin.get_by_test_id("close-detail").click()

    section = open_reports(admin, "pc1", expect)
    expect(section.get_by_text("최근 2회 수신 간격 정상")).to_be_visible()
    toggle = section.get_by_test_id("toggle-reports")
    check_entries(section, history, expect, folded=True)
    toggle.click()
    check_entries(section, history, expect)
    toggle.click()
    check_entries(section, history, expect, folded=True)

    sign_in(viewer, origin, "u2")
    viewer_session = api(viewer, "/me")
    require(viewer_session["principal"]["role"] == "viewer", "u2 must be viewer")
    viewer_revision = viewer_session["scopeRevision"]
    require(detail(viewer, viewer_revision, "pc1")["recentReports"] == history,
            "Viewer did not receive the in-scope history")
    api(viewer, "/clients/pc2", expected=404, revision=viewer_revision)
    expect(viewer.get_by_test_id("device-row").filter(has_text=DEVICES["pc2"])).to_have_count(0)
    section = open_reports(viewer, "pc1", expect)
    expect(section.get_by_text("최근 2회 수신 간격 정상")).to_be_visible()
    check_entries(section, history, expect, folded=True)
    section.get_by_test_id("toggle-reports").click()
    check_entries(section, history, expect)
    check_mobile_overflow(viewer, section, expect)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True, help="Fresh fixture server.json")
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
            admin = browser.new_page()
            viewer = browser.new_page(viewport={"width": 390, "height": 844})
            check_reports(admin, viewer, config, reporter, path.parent, expect)
        finally:
            browser.close()
    print("PASS PRD-11 mTLS report history, duplicate rejection, OIDC scope and 390px layout")


if __name__ == "__main__":
    main()
