#!/usr/bin/env python3
"""Check PRD-21 and PRD-59 against a fresh setup.py fixture with HTTPS and OIDC running."""

import argparse
import json
from pathlib import Path

from check import DEVICES, api, require, sign_in, spki_pin
from fleet import detail
from reports import OS_LABELS, check_history, send_report


PLATFORMS = (
    (
        "windows",
        {"arch": "x64", "requiredMiB": 512, "space": "enough", "install": "user",
         "service": "not-applicable", "tray": "stopped", "session": "signed-out"},
        {"space": "충족", "install": "사용자 설치", "service": "해당 없음",
         "tray": "중지됨", "session": "로그인한 사용자 없음"},
        {"service": "stopped"},
    ),
    (
        "macos",
        {"arch": "arm64", "requiredMiB": 1024, "space": "insufficient",
         "screen": "denied", "input": "restart-required"},
        {"space": "부족", "screen": "허용 안 됨", "input": "재실행 필요"},
        {"session": "wayland"},
    ),
    (
        "linux",
        {"arch": "other", "requiredMiB": 256, "space": "unknown", "session": "wayland",
         "capture": "approval-required", "input": "blocked"},
        {"space": "미확인", "session": "Wayland", "capture": "포털 승인 대기",
         "input": "차단됨"},
        {"session": "x11"},
    ),
)


def open_checks(page, expect):
    panel = page.get_by_test_id("detail")
    if panel.is_visible():
        page.get_by_test_id("close-detail").click()
        expect(panel).to_have_count(0)
    page.reload()
    row = page.get_by_test_id("device-row").filter(has_text=DEVICES["pc1"])
    row.get_by_test_id("open-device").click()
    expect(panel).to_be_visible()
    expect(panel.locator('dt:text-is("설치본 ID") + dd')).to_have_text("pc1")
    return panel.get_by_test_id("platform-checks")


def check_screen(page, os_name, evidence, labels, received_at, expect):
    section = open_checks(page, expect)
    expect(section.get_by_role("heading", name="설치 전 점검", exact=True)).to_be_visible()
    expect(section.get_by_text("실제 접속 가능 여부는 별도로 확인하세요.")).to_be_visible()
    expect(section.get_by_text(OS_LABELS[os_name], exact=True)).to_be_visible()
    arch = "기타" if evidence["arch"] == "other" else evidence["arch"]
    expect(section.get_by_text(arch, exact=True)).to_be_visible()
    expect(section.locator("time")).to_have_attribute("datetime", received_at)
    for field, label in labels.items():
        check = section.get_by_test_id(f"preflight-{field}")
        expect(check).to_be_visible()
        expect(check).to_contain_text(label)
    expect(section.get_by_test_id("preflight-space")).to_contain_text(
        f'요구 공간 {evidence["requiredMiB"]} MiB'
    )
    expect(section.get_by_role("button")).to_have_count(0)
    section.scroll_into_view_if_needed()
    fits = section.evaluate("""element => {
        const root = document.documentElement;
        const bounds = element.getBoundingClientRect();
        return window.innerWidth === 390 && root.scrollWidth <= root.clientWidth
            && bounds.left >= -1 && bounds.right <= root.clientWidth + 1
            && element.scrollWidth <= element.clientWidth + 1;
    }""")
    require(fits, f"{os_name}: platform checks overflow at 390px")


def check_preflight(admin, viewer, config, reporter, fixture, expect):
    sign_in(admin, config["origin"], "u1")
    sign_in(viewer, config["origin"], "u2")
    admin_session = api(admin, "/me")
    viewer_session = api(viewer, "/me")
    require(admin_session["principal"]["role"] == "admin", "u1 must be admin")
    require(viewer_session["principal"]["role"] == "viewer", "u2 must be viewer")
    admin_revision = admin_session["scopeRevision"]
    viewer_revision = viewer_session["scopeRevision"]
    for device_id in DEVICES:
        device = detail(admin, admin_revision, device_id)
        require(device["recentReports"] == [] and "preflight" not in device,
                f"{device_id} fixture must start without reports")
    expect(open_checks(viewer, expect)).to_have_count(0)

    accepted = []
    for sequence, (os_name, evidence, labels, invalid_fields) in enumerate(PLATFORMS, 1):
        report = {"sequence": sequence, "os": os_name, "version": f"1.0.{sequence}"}
        send_report(reporter, {**report, "preflight": evidence})
        accepted.append(report)
        before = detail(admin, admin_revision, "pc1")
        check_history(before, accepted)
        expected = {**evidence, "receivedAt": before["lastReportAt"]}
        require(before.get("preflight") == expected, f"{os_name}: unexpected preflight detail")

        invalid = {**report, "sequence": sequence + 1,
                   "preflight": {**evidence, **invalid_fields}}
        send_report(reporter, invalid, status=400, result={"code": "invalid-report"})
        after_invalid = detail(admin, admin_revision, "pc1")
        duplicate = {**report, "preflight": {**evidence, "requiredMiB": 1}}
        send_report(reporter, duplicate, status=409, result={"code": "invalid-sequence"})
        after_duplicate = detail(admin, admin_revision, "pc1")
        for rejection, after in (("invalid combination", after_invalid), ("duplicate", after_duplicate)):
            for field in ("preflight", "recentReports", "lastReportAt", "os", "version"):
                require(after.get(field) == before[field], f"{os_name}: {rejection} changed {field}")
        require(detail(viewer, viewer_revision, "pc1").get("preflight") == expected,
                f"{os_name}: viewer did not receive in-scope preflight")
        check_screen(viewer, os_name, evidence, labels, expected["receivedAt"], expect)

    other = next(device for device in config["devices"] if device["id"] == "pc2")
    other_reporter = {**reporter, "id": "pc2", "generation": other["generation"],
                      "cert": str(fixture / "pc2.pem"), "key": str(fixture / "pc2.key")}
    other_report = {"sequence": 1, "os": "windows", "version": "2.0.1"}
    other_evidence = PLATFORMS[0][1]
    send_report(other_reporter, {**other_report, "preflight": other_evidence})
    other_detail = detail(admin, admin_revision, "pc2")
    require(other_detail.get("preflight") == {**other_evidence, "receivedAt": other_detail["lastReportAt"]},
            "Admin did not receive pc2 preflight")
    api(viewer, "/clients/pc2", expected=404, revision=viewer_revision)
    expect(viewer.get_by_test_id("device-row").filter(has_text=DEVICES["pc2"])).to_have_count(0)
    for page, revision in ((admin, admin_revision), (viewer, viewer_revision)):
        listing = api(page, "/clients", revision=revision)
        require(all("preflight" not in device for device in listing["items"]),
                "List response exposed preflight")

    legacy = {"sequence": len(accepted) + 1, "os": "linux", "version": "1.0.4"}
    send_report(reporter, legacy)
    for page, revision in ((admin, admin_revision), (viewer, viewer_revision)):
        device = detail(page, revision, "pc1")
        require("preflight" not in device, "Legacy report did not clear preflight")
        check_history(device, [*accepted, legacy])
    expect(open_checks(viewer, expect)).to_have_count(0)
    check_comparison(admin, viewer, reporter, legacy["sequence"] + 1, expect)


def check_comparison(admin, viewer, reporter, baseline, expect):
    os_name, evidence, _, _ = PLATFORMS[2]
    report = {"os": os_name, "version": "1.0.5", "preflight": evidence}
    send_report(reporter, {**report, "sequence": baseline})
    expect(open_checks(viewer, expect)).to_be_visible()
    for name in ("baseline", "recheck", "clear", "comparison", "change"):
        expect(viewer.get_by_test_id(f"preflight-{name}")).to_have_count(0)

    checks = open_checks(admin, expect)
    expect(checks).to_be_visible()
    start = admin.get_by_test_id("preflight-baseline")
    recheck = admin.get_by_test_id("preflight-recheck")
    clear = admin.get_by_test_id("preflight-clear")
    comparison = admin.get_by_test_id("preflight-comparison")
    changes = admin.get_by_test_id("preflight-change")

    def expect_controls(active):
        expect(start).to_have_count(0 if active else 1)
        for locator in (recheck, clear, comparison):
            expect(locator).to_have_count(1 if active else 0)

    expect_controls(False)
    start.click()
    expect(comparison).to_have_attribute("data-state", "waiting")
    # Keep the same detail mounted so duplicate sibling keys cannot hide behind a reload.
    for offset, state in enumerate(("waiting", "same", "changed")):
        sequence = baseline + offset
        if offset:
            current = evidence if state == "same" else {**evidence, "space": "enough"}
            send_report(reporter, {**report, "sequence": sequence, "preflight": current})
        with admin.expect_response("**/api/management/clients/pc1") as pending:
            recheck.click()
        response = pending.value
        require(response.request.method == "GET" and response.status == 200
                and response.json()["device"]["recentReports"][0]["sequence"] == sequence,
                f"{state}: recheck did not fetch report {sequence}")
        expect(recheck).to_be_enabled()
        expect_controls(True)
        expect(comparison).to_be_visible()
        expect(comparison).to_have_attribute("data-state", state)
        expect(comparison.locator("dd span")).to_have_text(
            [f"보고 순번 {baseline}", f"보고 순번 {sequence}"]
        )
        expect(changes).to_have_count(1 if state == "changed" else 0)

    expect(changes).to_have_attribute("data-field", "space")
    expect(changes.locator("dd")).to_have_text(["미확인", "충족"])
    expect(checks.get_by_test_id("preflight-space")).to_contain_text("충족")
    clear.click()
    expect_controls(False)
    expect(changes).to_have_count(0)
    expect(start).to_be_enabled()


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
            check_preflight(admin, viewer, config, reporter, path.parent, expect)
        finally:
            browser.close()
    print("PASS PRD-21 platform checks, mTLS rejection, legacy reports, OIDC scope and 390px layout, "
          "PRD-59 preflight comparison")


if __name__ == "__main__":
    main()
