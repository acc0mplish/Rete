#!/usr/bin/env python3
"""Check PRD-206 against a fresh setup.py fixture and three macOS builds."""

import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import stat
import subprocess
import tempfile

from check import DEVICES, ROOT, api, inventory, report, require, sign_in, unreported
from features import STATUS_LABELS, check_projection, check_screen
from fleet import detail

ROLES = {
    "full": ("호스트 · 제어기", "호스트 · 제어기", "호스트"),
    "controller": ("제어기", "제어기", "기준 미포함"),
    "agent": ("에이전트", "기준 미포함", "에이전트"),
}


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def fixture_inputs(path):
    directory = path.parent.resolve(strict=True)
    info = directory.stat()
    require(path.name == "server.json" and info.st_uid == os.getuid()
            and stat.S_IMODE(info.st_mode) == 0o700, "Expected private setup.py fixture")
    for name in ("server.json", "provider.json", "report.json", "server.pem",
                 "provider.pem", "ca.pem", "pc1.pem", "pc1.key"):
        entry = (directory / name).lstat()
        require(stat.S_ISREG(entry.st_mode) and entry.st_uid == os.getuid()
                and not entry.st_mode & 0o077, "Expected private fixture files")

    config = read_json(directory / "server.json")
    provider = read_json(directory / "provider.json")
    reporter = read_json(directory / "report.json")
    require(config["origin"] == "https://console.localhost:9443"
            and config["oidc"]["issuer"] == provider["issuer"] == "https://localhost:9445"
            and provider["redirectUri"] == config["origin"] + "/auth/callback"
            and config["tls"]["cert"] == str(directory / "server.pem")
            and provider["cert"] == str(directory / "provider.pem")
            and reporter["endpoint"] == "https://127.0.0.1:9444/api/management/reports"
            and reporter["id"] == "pc1" and reporter["generation"] == 1
            and all(reporter[key] == str(directory / name)
                    for key, name in (("ca", "ca.pem"), ("cert", "pc1.pem"), ("key", "pc1.key"))),
            "Expected local setup.py configuration")
    fields = ("endpoint", "id", "generation", "ca", "cert", "key")
    return config["origin"], {key: reporter[key] for key in fields}, directory


def pin(cert):
    public_key = subprocess.check_output(
        ["openssl", "x509", "-in", str(cert), "-pubkey", "-noout"],
        stderr=subprocess.DEVNULL, timeout=10,
    )
    der = subprocess.check_output(
        ["openssl", "pkey", "-pubin", "-outform", "DER"], input=public_key,
        stderr=subprocess.DEVNULL, timeout=10,
    )
    return base64.b64encode(hashlib.sha256(der).digest()).decode("ascii")


def open_detail(page, expect):
    page.reload()
    row = page.get_by_test_id("device-row").filter(has_text=DEVICES["pc1"])
    row.get_by_test_id("open-device").click()
    panel = page.get_by_test_id("detail")
    expect(panel.get_by_role("heading", name=DEVICES["pc1"], exact=True)).to_be_visible()
    return panel


def check_frontend(page, device, profile, expect):
    expected = {
        "profile": profile, "terminal": True, "clipboard": profile != "agent",
        "receivedAt": device["lastReportAt"],
    }
    require(device.get("frontendBuild") == expected and "desktopBuild" not in device,
            "Unexpected frontend build projection")
    panel = open_detail(page, expect)
    build = panel.get_by_test_id("frontend-build")
    expect(build.locator('dt:text-is("빌드 프로필") + dd')).to_have_text(profile)
    for field in ("terminal", "clipboard"):
        expect(build.get_by_test_id(f"build-{field}")).to_have_text(
            "포함" if expected[field] else "미포함"
        )
    expect(build.locator("time")).to_have_attribute("datetime", expected["receivedAt"])
    panel.get_by_test_id("close-detail").click()


def check_desktop(page, device, desktop, previous, modules, expect):
    require(device.get("desktopBuild") == {**desktop, "receivedAt": device["lastReportAt"]}
            and "frontendBuild" not in device, "Unexpected desktop build projection")
    check_projection(device, None)
    history = device["featureHistory"]
    require(history[:2] == [
        {"sequence": previous, "modules": modules},
        {"sequence": previous - 1, "modules": {**modules, "terminal": "permission-required"}},
    ], "Previous feature evidence was lost or attributed to the desktop report")

    profile = desktop["profile"]
    panel = open_detail(page, expect)
    comparison = panel.get_by_test_id("build-comparison")
    expect(comparison).to_be_visible()
    expect(panel.get_by_test_id("frontend-build")).to_have_count(0)
    expect(panel.locator("[data-testid='build-comparison'][data-reason]")).to_have_count(0)
    expect(comparison.locator('dt:text-is("M2 기준 셀") + dd')).to_have_text(f"{profile}-macos")
    expect(comparison.locator('dt:text-is("직전 보고 순번") + dd')).to_have_text(str(previous))
    rows = comparison.get_by_test_id("build-comparison-row")
    expect(rows).to_have_count(3)
    for (module, status), roles in zip(modules.items(), ROLES[profile]):
        row = rows.and_(page.locator(f'[data-feature="{module}"]'))
        expect(row.locator('dt:text-is("기준 역할") + dd')).to_have_text(roles)
        expect(row.locator('dt:text-is("직전 보고 상태") + dd')).to_have_text(STATUS_LABELS[status])
    expect(comparison.locator('[data-mismatch="true"]')).to_have_count(0)
    require(page.evaluate("window.innerWidth === 390 && "
                          "document.documentElement.scrollWidth <= window.innerWidth"),
            "Detail overflows the 390px viewport")
    panel.get_by_test_id("close-detail").click()


def submit(page, revision, reporter, scratch, version, history, **evidence):
    sequence = len(history) + 1
    config = scratch / "report.json"
    with open(config, "w", encoding="utf-8",
              opener=lambda path, flags: os.open(path, flags, 0o600)) as output:
        json.dump({**reporter, "state": str(scratch / "seq.json"), **evidence}, output)
    report(config, *(("--init",) if sequence == 1 else ()))
    device = detail(page, revision, reporter["id"])
    received = device["lastReportAt"]
    require(received and (not history or received >= history[0]["receivedAt"]),
            "Report receipt time missing or reversed")
    history.insert(0, {"sequence": sequence, "receivedAt": received, "os": "macos", "version": version})
    require(device["recentReports"] == history and device["os"] == "macos"
            and device["version"] == version, "Unexpected report sequence or metadata")
    return device


def check_reports(page, revision, reporter, scratch, root, version, stage, expect):
    history = []
    for profile in ROLES:
        artifacts = root / profile
        stage[0] = f"{profile} frontend report"
        device = submit(page, revision, reporter, scratch, version, history,
                        frontendManifest=str(artifacts / "ui/module-chunks.json"))
        check_frontend(page, device, profile, expect)

        for terminal in ("permission-required", "available"):
            stage[0] = f"{profile} feature report ({terminal})"
            modules = {
                "terminal": terminal,
                "clipboard.text-image": "not-included" if profile == "agent" else "available",
                "core.host": "not-applicable" if profile == "controller" else "available",
            }
            features = {"profile": profile, "modules": modules}
            device = submit(page, revision, reporter, scratch, version, history, features=features)
            require("frontendBuild" not in device and "desktopBuild" not in device,
                    "Feature report retained build evidence as current")
            check_projection(device, features)
            check_screen(page, device, expect)

        stage[0] = f"{profile} desktop report and comparison"
        manifest = artifacts / "desktop-build.json"
        desktop = read_json(manifest)
        device = submit(page, revision, reporter, scratch, version, history, desktopManifest=str(manifest))
        check_desktop(page, device, desktop, len(history) - 1, modules, expect)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True, help="Absolute fresh fixture server.json")
    parser.add_argument("--profiles", type=Path, required=True, help="Absolute macOS build root")
    parser.add_argument("--chrome", action="store_true", help="Use installed Chrome")
    args = parser.parse_args()
    if not args.config.is_absolute() or not args.profiles.is_absolute():
        parser.error("--config and --profiles require absolute paths")

    stage = ["artifact validation"]
    try:
        from profile_artifacts import check_artifacts

        version = read_json(ROOT / "client/package.json")["version"]
        root = args.profiles.resolve(strict=True)
        check_artifacts(root, version)

        stage[0] = "fixture setup"
        from playwright.sync_api import expect, sync_playwright

        origin, reporter, fixture = fixture_inputs(args.config)
        pins = ",".join(pin(fixture / name) for name in ("server.pem", "provider.pem"))
        with tempfile.TemporaryDirectory(prefix="profile-reports-", dir=fixture) as scratch:
            with sync_playwright() as playwright:
                browser = playwright.chromium.launch(
                    channel="chrome" if args.chrome else "chromium",
                    args=[f"--ignore-certificate-errors-spki-list={pins}"],
                )
                try:
                    stage[0] = "administrator login and initial unreported state"
                    page = browser.new_page(viewport={"width": 390, "height": 844})
                    sign_in(page, origin, "u1")
                    session = api(page, "/me")
                    require(session["principal"]["role"] == "admin", "Expected administrator")
                    revision = session["scopeRevision"]
                    for row in inventory(page, revision, DEVICES).values():
                        unreported(row)
                    initial = detail(page, revision, reporter["id"])
                    unreported(initial)
                    require(initial["recentReports"] == [] and "frontendBuild" not in initial
                            and "desktopBuild" not in initial, "Fixture already has report evidence")
                    check_screen(page, initial, expect)
                    check_reports(page, revision, reporter, Path(scratch), root, version, stage, expect)
                finally:
                    browser.close()
    except (Exception, KeyboardInterrupt):
        # Browser and subprocess errors can contain fixture paths or configuration.
        parser.exit(1, f"FAIL PRD-206: {stage[0]}\n")
    print("PASS PRD-206: three macOS build profiles, synthetic reports and administrator comparisons")


if __name__ == "__main__":
    main()
