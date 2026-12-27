#!/usr/bin/env python3
"""로컬 관리 콘솔 HTTPS 수용 검사."""

import argparse
import base64
import hashlib
import json
from pathlib import Path
import subprocess
import tempfile


ROOT = Path(__file__).resolve().parents[4]
API = "/api/management"
DEVICES = {"pc1": "Office-One", "pc2": "Office-Two"}


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def spki_pin(cert):
    public_key = subprocess.check_output(
        ["openssl", "x509", "-in", cert, "-pubkey", "-noout"], timeout=10
    )
    der = subprocess.check_output(
        ["openssl", "pkey", "-pubin", "-outform", "DER"], input=public_key, timeout=10
    )
    return base64.b64encode(hashlib.sha256(der).digest()).decode("ascii")


def api(page, path, expected=200, revision=None):
    status, body = page.evaluate(
        """async ([url, revision]) => {
            const headers = revision === null ? {} : {"X-Rete-Scope-Revision": revision};
            const response = await fetch(url, {headers, cache: "no-store"});
            return [response.status, await response.json()];
        }""",
        [API + path, revision],
    )
    require(status == expected, f"{path} HTTP {status} (기대값 {expected})")
    return body


def wait_for_console(page, origin):
    page.wait_for_url(lambda url: url in (origin + "/", origin + "/#/manage/clients"))


def sign_in(page, origin, subject):
    page.goto(origin)
    api(page, "/me", 401)
    page.get_by_test_id("sign-in").click()
    callback = origin + "/auth/callback?"
    with page.expect_response(lambda response: response.url.startswith(callback)) as result:
        page.locator(f'button[data-subject="{subject}"]').click()
    status = result.value.status
    if subject == "outsider":
        require(status == 403, f"{subject} 콜백 HTTP {status} (기대값 403)")
    else:
        require(status in {302, 303}, f"{subject} 콜백 HTTP {status} (리디렉션 필요)")
        wait_for_console(page, origin)


def inventory(page, revision, ids):
    listing = api(page, "/clients", revision=revision)
    rows = {item["id"]: item for item in listing["items"]}
    require(
        listing["scopeRevision"] == revision
        and listing["total"] == len(ids)
        and len(listing["items"]) == len(ids)
        and {key: row["name"] for key, row in rows.items()} == {key: DEVICES[key] for key in ids},
        "목록의 기기 또는 권한 범위 불일치",
    )
    return rows


def unreported(row):
    require(
        row["lastReportAt"] is None
        and row["os"] == "unknown"
        and row["reportState"] == "never-reported",
        f'{row["id"]} 최초 미보고 상태 불일치',
    )


def report(config, *flags):
    result = subprocess.run(
        ["node", str(ROOT / "integration/management/report.mjs"), str(config), *flags, "--once"],
        cwd=ROOT,
        capture_output=True,
        timeout=30,
    )
    require(result.returncode == 0, f"pc1 보고 종료 코드 {result.returncode} ({' '.join(flags) or '--once'})")


def check(browser, origin, report_config, output, expect):
    admin = browser.pages[0]
    sign_in(admin, origin, "u1")
    session = api(admin, "/me")
    require(session["principal"]["role"] == "admin", "u1 관리자 역할 불일치")
    revision = session["scopeRevision"]
    rows = inventory(admin, revision, DEVICES)
    for row in rows.values():
        unreported(row)
    expect(admin.get_by_test_id("device-row")).to_have_count(2)
    for name in DEVICES.values():
        expect(admin.get_by_test_id("device-row").filter(has_text=name)).to_be_visible()
    admin.screenshot(path=output / "01-admin.png")
    print("PASS u1 로그인 및 두 사업장 목록", flush=True)

    report(report_config, "--init")
    first = inventory(admin, revision, DEVICES)["pc1"]
    require(first["lastReportAt"] and first["reportState"] == "normal", "pc1 최초 보고 미반영")
    report(report_config)
    rows = inventory(admin, revision, DEVICES)
    current = rows["pc1"]
    require(
        current["lastReportAt"]
        and current["lastReportAt"] > first["lastReportAt"]
        and current["reportState"] == "normal"
        and current["os"] in {"windows", "macos", "linux"},
        "pc1 재실행 보고 미반영",
    )
    unreported(rows["pc2"])
    admin.reload()
    admin.get_by_test_id("device-row").filter(has_text=DEVICES["pc1"]).get_by_test_id("open-device").click()
    detail = admin.get_by_test_id("detail")
    expect(detail.get_by_role("heading", name=DEVICES["pc1"])).to_be_visible()
    expect(detail.get_by_text("보고 정상", exact=True)).to_be_visible()
    admin.screenshot(path=output / "02-reported-detail.png")
    print("PASS pc1 최초·재실행 보고와 상세, pc2 미보고", flush=True)

    saved = [cookie for cookie in browser.cookies(origin) if cookie["name"].startswith("__Host-")]
    require(saved, "로그아웃 전 세션 쿠키 없음")
    admin.get_by_test_id("logout").click()
    expect(admin.get_by_test_id("sign-in")).to_be_visible()
    expect(admin.get_by_test_id("detail")).to_have_count(0)
    api(admin, "/me", 401)
    browser.add_cookies(saved)
    try:
        api(admin, "/me", 401)
        api(admin, "/clients", 401, revision)
    finally:
        browser.clear_cookies()
    admin.screenshot(path=output / "03-logout.png")
    print("PASS 로그아웃 및 기존 세션 쿠키 재사용 401", flush=True)

    sign_in(admin, origin, "u2")
    viewer = api(admin, "/me")
    require(viewer["principal"]["role"] == "viewer", "u2 조회자 역할 불일치")
    viewer_revision = viewer["scopeRevision"]
    api(admin, "/clients", 403, revision)
    inventory(admin, viewer_revision, {"pc1"})
    hidden = api(admin, "/clients/pc2", 404, viewer_revision)
    unknown = api(admin, "/clients/unknown-device", 404, viewer_revision)
    require(hidden == unknown == {"code": "not-found"}, "범위 밖 기기가 미등록 기기와 다르게 노출됨")
    expect(admin.get_by_test_id("device-row")).to_have_count(1)
    expect(admin.get_by_test_id("device-row").filter(has_text=DEVICES["pc1"])).to_be_visible()
    admin.screenshot(path=output / "04-viewer.png")
    print("PASS u2 사업장 범위 및 이전 권한 리비전 거부", flush=True)

    browser.clear_cookies()
    sign_in(admin, origin, "outsider")
    admin.screenshot(path=output / "05-outsider.png")
    admin.goto(origin)
    api(admin, "/me", 401)
    print("PASS 미소속 계정 차단", flush=True)

    sign_in(admin, origin, "u1")
    first_rows = admin.get_by_test_id("device-row")
    expect(first_rows).to_have_count(2)
    first_rows.filter(has_text=DEVICES["pc2"]).get_by_test_id("open-device").click()
    expect(detail.get_by_role("heading", name=DEVICES["pc2"])).to_be_visible()

    second = browser.new_page()
    second.goto(origin + "/auth/login")
    second.locator('button[data-subject="u2"]').click()
    wait_for_console(second, origin)
    second_rows = second.get_by_test_id("device-row")
    expect(second_rows).to_have_count(1)
    expect(second_rows.filter(has_text=DEVICES["pc1"])).to_be_visible()
    expect(first_rows).to_have_count(1)
    expect(first_rows.filter(has_text=DEVICES["pc1"])).to_be_visible()
    expect(detail).to_have_count(0)

    second.route("**/auth/logout", lambda route: route.abort(), times=1)
    second.get_by_test_id("logout").click()
    retry = second.get_by_test_id("retry")
    expect(retry).to_be_visible()
    retry.click()
    expect(admin.get_by_test_id("sign-in")).to_be_visible()
    expect(first_rows).to_have_count(0)
    print("PASS 두 탭의 계정 전환, 이전 상세 제거 및 로그아웃 동기화", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True, help="server.json 경로")
    parser.add_argument("--output", type=Path, required=True, help="스크린샷 저장 경로")
    parser.add_argument("--chrome", action="store_true", help="설치된 Chrome 사용")
    args = parser.parse_args()

    try:
        from playwright.sync_api import expect, sync_playwright

        config_path = args.config.resolve(strict=True)
        config = json.loads(config_path.read_text(encoding="utf-8"))
        provider = json.loads(config_path.with_name("provider.json").read_text(encoding="utf-8"))
        report_config = config_path.with_name("report.json").resolve(strict=True)
        pins = ",".join(spki_pin(cert) for cert in (config["tls"]["cert"], provider["cert"]))
        args.output.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix="rete-acceptance-") as profile, sync_playwright() as playwright:
            browser = playwright.chromium.launch_persistent_context(
                profile,
                channel="chrome" if args.chrome else "chromium",
                args=[f"--ignore-certificate-errors-spki-list={pins}"],
            )
            try:
                check(browser, config["origin"], report_config, args.output, expect)
            finally:
                browser.close()
    except Exception as error:
        print(f"FAIL {error}")
        return 1

    print(f"PASS 관리 콘솔 수용 검사 완료. 스크린샷 {args.output.resolve()}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
