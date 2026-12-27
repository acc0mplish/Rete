#!/usr/bin/env python3
"""Check PRD-17 with a fresh synthetic setup.py fixture and running HTTPS/OIDC."""

import argparse
import json
from pathlib import Path

from check import DEVICES, api, inventory, require, sign_in, spki_pin, unreported
from fleet import detail
from reports import send_report


FIRST_FEATURES = {
    "profile": "controller",
    "modules": {
        "terminal": "policy-blocked",
        "clipboard.text-image": "permission-required",
        "core.host": "not-applicable",
    },
}
NEXT_FEATURES = {
    "profile": "full",
    "modules": {"terminal": "available", "core.host": "not-included"},
}
FEATURE_LABELS = {
    "terminal": "터미널",
    "clipboard.text-image": "텍스트·이미지 클립보드",
    "core.host": "호스트 기능",
}
STATUS_LABELS = {
    "available": "사용 가능으로 보고됨",
    "not-included": "빌드 미포함",
    "policy-blocked": "정책 차단",
    "permission-required": "현장 권한 필요",
    "not-applicable": "해당 없음",
}
MISSING_PROFILE = {"kind": "missing", "reason": "not-collected", "observedAt": None}


def check_projection(device, features):
    received_at = device["lastReportAt"]
    require(received_at, f'{device["id"]}: missing report timestamp')
    profile = MISSING_PROFILE
    capabilities = []
    if features is not None:
        profile = {"kind": "observed", "value": features["profile"], "observedAt": received_at}
        for feature_id, label in FEATURE_LABELS.items():
            if feature_id in features["modules"]:
                status = features["modules"][feature_id]
                capabilities.append({
                    "id": feature_id,
                    "label": label,
                    "available": {
                        "kind": "observed", "value": status == "available", "observedAt": received_at,
                    },
                    "reportedStatus": status,
                })
    require(device["profile"] == profile, f'{device["id"]}: unexpected profile')
    require(device["capabilities"] == capabilities, f'{device["id"]}: unexpected capabilities')


def check_screen(page, device, expect):
    page.reload()
    row = page.get_by_test_id("device-row").filter(has_text=DEVICES[device["id"]])
    row.get_by_test_id("open-device").click()
    panel = page.get_by_test_id("detail")
    expect(panel.get_by_role("heading", name=DEVICES[device["id"]], exact=True)).to_be_visible()
    profile = panel.locator('dt:text-is("프로필") + dd')
    section = panel.get_by_test_id("reported-features")
    expect(section.get_by_role("heading", name="보고된 기능 상태", exact=True)).to_be_visible()
    expect(section.locator("[data-feature-id]")).to_have_count(len(device["capabilities"]))
    guidance = section.get_by_text("보고된 기능 상태는 기능 실행 승인과 무관합니다.", exact=True)

    if device["capabilities"]:
        expect(profile).to_contain_text(device["profile"]["value"])
        expect(profile.locator("time")).to_have_attribute("datetime", device["lastReportAt"])
        expect(guidance).to_be_visible()
        for capability in device["capabilities"]:
            item = section.locator(f'[data-feature-id="{capability["id"]}"]')
            expect(item.locator("dt")).to_have_text(capability["label"])
            status_label = STATUS_LABELS[capability["reportedStatus"]]
            expect(item.locator("dd")).to_contain_text(status_label)
            expect(item.locator("time")).to_have_attribute("datetime", device["lastReportAt"])
    else:
        expect(profile).to_have_text("미수집")
        expect(profile.locator("time")).to_have_count(0)
        expect(section.get_by_text("보고된 기능 없음", exact=True)).to_be_visible()
        expect(guidance).to_have_count(0)
    page.get_by_test_id("close-detail").click()
    expect(panel).to_have_count(0)


def check_features(admin, viewer, config, reporter, fixture, expect):
    sign_in(admin, config["origin"], "u1")
    admin_revision = api(admin, "/me")["scopeRevision"]
    for row in inventory(admin, admin_revision, DEVICES).values():
        unreported(row)

    sign_in(viewer, config["origin"], "u2")
    viewer_session = api(viewer, "/me")
    require(viewer_session["principal"]["role"] == "viewer", "u2 must be viewer")
    revision = viewer_session["scopeRevision"]
    require(viewer.evaluate("window.innerWidth") == 390, "Expected a 390px viewport")

    first = {"sequence": 1, "os": "linux", "version": "1.0.1", "features": FIRST_FEATURES}
    second = {"sequence": 2, "os": "linux", "version": "1.0.2", "features": NEXT_FEATURES}
    send_report(reporter, first)
    device = detail(viewer, revision, "pc1")
    check_projection(device, FIRST_FEATURES)
    check_screen(viewer, device, expect)

    send_report(reporter, second)
    before = detail(viewer, revision, "pc1")
    check_projection(before, NEXT_FEATURES)
    check_screen(viewer, before, expect)

    invalid = {**first, "sequence": 3, "features": {"profile": "controller", "modules": {"core.host": "available"}}}
    for report, status, code in ((invalid, 400, "invalid-report"), (first, 409, "invalid-sequence")):
        send_report(reporter, report, status=status, result={"code": code})
        after = detail(viewer, revision, "pc1")
        for field in ("profile", "capabilities", "recentReports", "lastReportAt", "os", "version"):
            require(after[field] == before[field], f"HTTP {status} changed {field}")
        check_screen(viewer, after, expect)

    send_report(reporter, {"sequence": 3, "os": "linux", "version": "1.0.3"})
    device = detail(viewer, revision, "pc1")
    require(device["version"] == "1.0.3", "Legacy report did not update device")
    check_projection(device, None)
    check_screen(viewer, device, expect)

    other = next(device for device in config["devices"] if device["id"] == "pc2")
    other_reporter = {
        **reporter, "id": other["id"], "generation": other["generation"],
        "cert": str(fixture / "pc2.pem"), "key": str(fixture / "pc2.key"),
    }
    send_report(other_reporter, first)
    check_projection(detail(admin, admin_revision, "pc2"), FIRST_FEATURES)
    hidden = api(viewer, "/clients/pc2", expected=404, revision=revision)
    unknown = api(viewer, "/clients/unknown-device", expected=404, revision=revision)
    require(hidden == unknown == {"code": "not-found"}, "Out-of-scope detail response differs")
    viewer.reload()
    rows = viewer.get_by_test_id("device-row")
    expect(rows.filter(has_text=DEVICES["pc1"])).to_be_visible()
    expect(rows.filter(has_text=DEVICES["pc2"])).to_have_count(0)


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
            admin = browser.new_page()
            viewer = browser.new_page(viewport={"width": 390, "height": 844})
            check_features(admin, viewer, config, reporter, path.parent, expect)
        finally:
            browser.close()
    print("PASS PRD-17 mTLS feature reports, rejection preservation, legacy clearing and 390px OIDC scope")


if __name__ == "__main__":
    main()
