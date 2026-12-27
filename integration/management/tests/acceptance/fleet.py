#!/usr/bin/env python3
"""실제 HTTPS 조직 콘솔의 분류, 범위, 충돌 수용 검사."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess

from check import API, api, require, sign_in, spki_pin


def prepare(config_path):
    """기본 pc1·pc2 환경에서 별도의 세 기기 설정과 새 DB를 지정한다."""
    config = json.loads(config_path.read_text(encoding="utf-8"))
    require({device["id"] for device in config["devices"]} == {"pc1", "pc2"},
            "setup.py로 만든 기본 시험 설정이 필요합니다.")
    directory = config_path.parent
    der = subprocess.check_output(
        ["openssl", "x509", "-in", str(directory / "other.pem"), "-outform", "DER"],
        timeout=10,
    )
    config["devices"].append(dict(
        id="pc3", name="Office-Three", site="s1", generation=1,
        fingerprint=hashlib.sha256(der).hexdigest(),
    ))
    database = directory / "fleet-assignments.sqlite"
    require(not os.path.lexists(database), "분류 시험에 사용할 새 DB 경로가 필요합니다.")
    config["db"] = str(database)
    output = directory / "server-fleet.json"
    fd = os.open(output, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as file:
        json.dump(config, file)
    print(output)


def post(page, revision, targets, changes, expected):
    status, body = page.evaluate(
        """async ([url, revision, targets, changes]) => {
            const response = await fetch(url, {
                method: "POST", cache: "no-store",
                headers: {"Content-Type": "application/json", "X-Rete-Scope-Revision": revision},
                body: JSON.stringify({targets, changes}),
            });
            return [response.status, await response.json()];
        }""",
        [API + "/assignments", revision, targets, changes],
    )
    require(status == expected, f"분류 쓰기 HTTP {status} (기대값 {expected})")
    return body


def detail(page, revision, device_id):
    return api(page, f"/clients/{device_id}", revision=revision)["device"]


def target(row):
    return {"id": row["id"], "editVersion": row["editVersion"]}


def check_fleet(admin, second, viewer, origin, expect):
    sign_in(admin, origin, "u1")
    sign_in(second, origin, "u1")
    sign_in(viewer, origin, "u2")
    revision = api(admin, "/me")["scopeRevision"]
    second_revision = api(second, "/me")["scopeRevision"]
    viewer_revision = api(viewer, "/me")["scopeRevision"]

    def row(device_id):
        return admin.get_by_test_id("device-row").filter(has_text=device_id)

    def edit_pc1():
        row("pc1").get_by_test_id("open-device").click()
        admin.get_by_test_id("edit-device").click()

    def refresh_editor(pattern, button):
        def check_pending(route):
            try:
                expect(button).to_be_disabled()
            finally:
                route.continue_()

        admin.route(pattern, check_pending, times=1)
        with admin.expect_response(pattern):
            admin.get_by_test_id("refresh").click()
        expect(button).to_be_enabled()

    rows = admin.get_by_test_id("device-row")
    expect(rows).to_have_count(3)
    edit_pc1()
    admin.get_by_test_id("edit-alias").fill("본사 업무 PC")
    refresh_editor("**/api/management/clients/pc1", admin.get_by_test_id("review-changes"))
    expect(admin.get_by_test_id("edit-alias")).to_have_value("본사 업무 PC")
    admin.get_by_test_id("review-changes").click()
    admin.get_by_test_id("cancel-changes").click()
    require(detail(admin, revision, "pc1")["alias"] is None, "취소한 별칭이 저장됨")
    admin.get_by_test_id("edit-device").click()
    admin.get_by_test_id("edit-alias").fill("본사 업무 PC")
    admin.get_by_test_id("review-changes").click()
    admin.get_by_test_id("confirm-changes").click()
    expect(admin.get_by_test_id("detail").get_by_text("별칭 · 본사 업무 PC")).to_be_visible()
    admin.get_by_test_id("close-detail").click()

    row("pc1").get_by_role("checkbox").check()
    row("pc2").get_by_role("checkbox").check()
    expect(admin.get_by_test_id("bulk-edit")).to_be_disabled()
    row("pc2").get_by_role("checkbox").uncheck()
    row("pc3").get_by_role("checkbox").check()
    admin.get_by_test_id("bulk-edit").click()
    admin.get_by_role("checkbox", name="그룹 변경").check()
    admin.get_by_test_id("edit-group").fill("운영 장비")
    admin.get_by_role("checkbox", name="담당자 변경").check()
    admin.get_by_test_id("edit-owner").fill("서울 운영팀")
    admin.get_by_test_id("review-changes").click()
    confirm = admin.get_by_test_id("confirm-changes")
    refresh_editor("**/api/management/clients?*", confirm)
    expect(admin.get_by_text("Office-One (pc1)", exact=True)).to_be_visible()
    expect(admin.get_by_text("Office-Three (pc3)", exact=True)).to_be_visible()
    confirm.click()
    expect(admin.get_by_text("2대의 분류를 저장했습니다.")).to_be_visible()
    filters = admin.get_by_role("combobox", name="그룹", exact=True)
    filters.select_option(label="운영 장비")
    expect(rows).to_have_count(2)
    search = admin.get_by_test_id("search")
    search.fill("본사 업무")
    expect(rows).to_have_count(1)
    expect(row("pc1")).to_be_visible()
    row("pc1").get_by_test_id("open-device").click()
    panel = admin.get_by_test_id("detail")
    expect(panel.get_by_text("서울 운영팀", exact=True)).to_be_visible()
    expect(panel.get_by_role("heading", name="분류 변경 이력")).to_be_visible()
    expect(panel.get_by_text("m1 · 그룹, 담당자 변경", exact=True)).to_be_visible()

    pc1 = detail(admin, revision, "pc1")
    pc3 = detail(admin, revision, "pc3")
    pc2 = detail(admin, revision, "pc2")
    require(post(admin, revision, [target(pc1), target(pc2)], {"group": "혼합"}, 400)
            == {"code": "invalid-assignment"}, "혼합 사업장 쓰기가 차단되지 않음")
    require(post(admin, revision, [target(pc2)], {"group": "운영 장비"}, 200)
            == {"updated": 1}, "동명 그룹 지정 실패")
    viewer_rows = api(viewer, "/clients", revision=viewer_revision)["items"]
    require({item["id"] for item in viewer_rows} == {"pc1", "pc3"}, "조회자 목록 범위 오류")
    groups = api(viewer, "/me")["scope"]["groups"]
    require(len(groups) == 1 and groups[0]["id"] == pc1["group"]["id"], "조회자 그룹 범위 오류")
    require(api(viewer, "/clients/pc2", 404, viewer_revision) == {"code": "not-found"},
            "범위 밖 상세 노출")
    require(post(viewer, viewer_revision, [target(pc1)], {"owner": "변경"}, 403)
            == {"code": "forbidden"}, "조회자 쓰기가 차단되지 않음")
    viewer.get_by_test_id("device-row").filter(has_text="pc1").get_by_test_id("open-device").click()
    expect(viewer.get_by_test_id("detail").get_by_role("heading", name="Office-One")).to_be_visible()
    expect(viewer.get_by_test_id("edit-device")).to_have_count(0)
    require(detail(viewer, viewer_revision, "pc1")["history"]["reason"] == "forbidden",
            "조회자에게 변경 이력 노출")

    admin.get_by_test_id("close-detail").click()
    admin.get_by_role("button", name="조건 초기화", exact=True).click()
    expect(rows).to_have_count(3)
    row("pc1").get_by_role("checkbox").check()
    row("pc3").get_by_role("checkbox").check()
    admin.get_by_test_id("bulk-edit").click()
    admin.get_by_role("checkbox", name="담당자 변경").check()
    admin.get_by_test_id("edit-owner").fill("충돌")
    admin.get_by_test_id("review-changes").click()
    expect(confirm).to_be_visible()

    current = detail(second, second_revision, "pc3")
    require(post(second, second_revision, [target(current)], {"owner": "다른 관리자"}, 200)
            == {"updated": 1}, "독립 관리자 세션 쓰기 실패")
    confirm.click()
    expect(admin.get_by_text("다른 변경이 먼저 저장되었습니다.", exact=False)).to_be_visible()
    admin.get_by_role("button", name="다시 조회", exact=True).click()
    expect(row("pc3").get_by_text("다른 관리자", exact=True)).to_be_visible()
    require(post(admin, revision, [target(pc1), target(pc3)], {"owner": "충돌"}, 409)
            == {"code": "stale-assignment"}, "오래된 일괄 쓰기가 차단되지 않음")
    after = detail(admin, revision, "pc1")
    for key in ("alias", "group", "owner", "editVersion"):
        require(after[key] == pc1[key], f"일괄 충돌로 pc1의 {key} 변경")
    require(after["history"]["value"] == pc1["history"]["value"], "일괄 충돌로 pc1 이력 변경")
    edit_pc1()
    admin.get_by_test_id("edit-owner").fill("만료된 세션")
    admin.get_by_test_id("review-changes").click()
    admin.context.clear_cookies()
    with admin.expect_response(origin + API + "/assignments") as saved:
        confirm.click()
    require(saved.value.status == 401, "세션 만료 후 분류 쓰기가 401을 반환하지 않음")
    expect(admin.get_by_test_id("sign-in")).to_be_visible()
    expect(rows).to_have_count(0)
    expect(panel).to_have_count(0)
    expect(confirm).to_have_count(0)
    print("PASS 실환경 단일·일괄 분류, 검색·필터·이력, 조회자 범위와 충돌 원자성")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--prepare", action="store_true", help="기본 설정에서 분류 시험 설정 생성")
    parser.add_argument("--chrome", action="store_true", help="설치된 Chrome 사용")
    args = parser.parse_args()
    config_path = args.config.resolve(strict=True)
    if args.prepare:
        prepare(config_path)
        return

    from playwright.sync_api import expect, sync_playwright

    config = json.loads(config_path.read_text(encoding="utf-8"))
    provider = json.loads(config_path.with_name("provider.json").read_text(encoding="utf-8"))
    pins = ",".join(spki_pin(cert) for cert in (config["tls"]["cert"], provider["cert"]))
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(
            channel="chrome" if args.chrome else "chromium",
            args=[f"--ignore-certificate-errors-spki-list={pins}"],
        )
        try:
            pages = [browser.new_context().new_page() for _ in range(3)]
            check_fleet(*pages, config["origin"], expect)
        finally:
            browser.close()


if __name__ == "__main__":
    main()
