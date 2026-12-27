#!/usr/bin/env python3
"""Check PRD-19 with a fresh setup.py fixture and running HTTPS/OIDC."""

import argparse
import json
from pathlib import Path
import tempfile

from check import DEVICES, api, report, require, sign_in, spki_pin
from fleet import detail
from reports import send_report


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def expected_build(path):
    manifest = read_json(path)
    expected = {"profile": manifest["profile"]}
    for field, module in (("terminal", "terminal"), ("clipboard", "clipboard.text-image")):
        boundaries = [row for row in manifest["boundaries"] if row["module"] == module]
        require(len(boundaries) == 1 and type(boundaries[0].get("present")) is bool,
                f"{path}: expected one boolean boundary for {module}")
        expected[field] = boundaries[0]["present"]
    return expected


def check_detail(page, revision, reporter, expected, expect, *, admin):
    device_id = reporter["id"]
    device = detail(page, revision, device_id)
    if expected is None:
        require("frontendBuild" not in device, "Legacy report retained frontendBuild")
    else:
        received_at = device["lastReportAt"]
        require(received_at and device.get("frontendBuild") == {**expected, "receivedAt": received_at},
                f"Unexpected frontendBuild for {expected}")
    if admin:
        enrollment = device["enrollment"]
        require(enrollment["generation"] == reporter["generation"], "Wrong enrollment generation")
        event, = enrollment["events"]
        require(event["kind"] == "registered" and event["generation"] == reporter["generation"]
                and event["siteId"] == "s1" and event["recordedAt"], "Wrong initial enrollment event")
    else:
        require("enrollment" not in device, "Viewer API exposed enrollment history")

    page.reload()
    row = page.get_by_test_id("device-row").filter(has_text=DEVICES[device_id])
    row.get_by_test_id("open-device").click()
    panel = page.get_by_test_id("detail")
    expect(panel.get_by_role("heading", name=DEVICES[device_id], exact=True)).to_be_visible()
    build = panel.get_by_test_id("frontend-build")
    if expected is None:
        expect(build).to_have_count(0)
    else:
        expect(build).to_be_visible()
        expect(build.locator('dt:text-is("빌드 프로필") + dd')).to_have_text(expected["profile"])
        for field in ("terminal", "clipboard"):
            expect(build.get_by_test_id(f"build-{field}")).to_have_text(
                "포함" if expected[field] else "미포함"
            )
        expect(build.locator("time")).to_have_attribute("datetime", received_at)
        expect(build.get_by_text(
            "빌드 정보로 실제 권한이나 실행 가능 여부를 확인할 수 없습니다.", exact=True
        )).to_be_visible()
    history = panel.get_by_test_id("enrollment-history")
    if admin:
        expect(history.get_by_text("최초 등록", exact=True)).to_be_visible()
        expect(history.locator('dt:text-is("현재 등록 세대") + dd')).to_have_text(
            str(enrollment["generation"])
        )
        expect(history.locator('dt:text-is("사업장 ID") + dd')).to_have_text(event["siteId"])
        expect(history.locator('dt:text-is("등록 세대") + dd')).to_have_text(str(event["generation"]))
        expect(history.locator("time")).to_have_attribute("datetime", event["recordedAt"])
    else:
        expect(history).to_have_count(0)
    require(page.evaluate("window.innerWidth === 390 && "
                          "document.documentElement.scrollWidth <= window.innerWidth"),
            "Detail overflows the 390px viewport")
    page.get_by_test_id("close-detail").click()


def check_build_evidence(admin, viewer, origin, reporter, manifests, scratch, expect):
    sign_in(admin, origin, "u1")
    sign_in(viewer, origin, "u2")
    admin_session = api(admin, "/me")
    viewer_session = api(viewer, "/me")
    require(admin_session["principal"]["role"] == "admin", "u1 must be admin")
    require(viewer_session["principal"]["role"] == "viewer", "u2 must be viewer")
    admin_revision = admin_session["scopeRevision"]
    viewer_revision = viewer_session["scopeRevision"]
    device = detail(admin, admin_revision, reporter["id"])
    require(device["lastReportAt"] is None and "frontendBuild" not in device,
            "Fixture must start without a report")

    report_config = scratch / "report.json"
    for sequence, (manifest, expected) in enumerate(manifests, start=1):
        report_config.write_text(json.dumps({
            **reporter, "state": str(scratch / "seq.json"), "frontendManifest": str(manifest),
        }), encoding="utf-8")
        report(report_config, *(("--init",) if sequence == 1 else ()))
        check_detail(admin, admin_revision, reporter, expected, expect, admin=True)
        check_detail(viewer, viewer_revision, reporter, expected, expect, admin=False)

    send_report(reporter, {"sequence": len(manifests) + 1, "os": "linux", "version": "1.0.0"})
    check_detail(admin, admin_revision, reporter, None, expect, admin=True)
    check_detail(viewer, viewer_revision, reporter, None, expect, admin=False)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True, help="Fresh fixture server.json")
    parser.add_argument("--chrome", action="store_true", help="Use installed Chrome")
    parser.add_argument("--manifest", type=Path, action="append", required=True,
                        help="Absolute path to module-chunks.json (repeat for each build)")
    args = parser.parse_args()
    if any(not path.is_absolute() for path in args.manifest):
        parser.error("--manifest requires an absolute path")

    from playwright.sync_api import expect, sync_playwright

    manifests = [(path, expected_build(path)) for path in args.manifest]
    path = args.config.resolve(strict=True)
    config = read_json(path)
    provider = read_json(path.with_name("provider.json"))
    reporter = read_json(path.with_name("report.json"))
    pins = ",".join(spki_pin(cert) for cert in (config["tls"]["cert"], provider["cert"]))
    with tempfile.TemporaryDirectory(prefix="build-evidence-", dir=path.parent) as scratch:
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(
                channel="chrome" if args.chrome else "chromium",
                args=[f"--ignore-certificate-errors-spki-list={pins}"],
            )
            try:
                viewport = {"width": 390, "height": 844}
                admin = browser.new_page(viewport=viewport)
                viewer = browser.new_page(viewport=viewport)
                check_build_evidence(admin, viewer, config["origin"], reporter, manifests,
                                     Path(scratch), expect)
            finally:
                browser.close()
    print(f"PASS PRD-19 build evidence for {len(manifests)} manifest(s), enrollment and legacy report")


if __name__ == "__main__":
    main()
