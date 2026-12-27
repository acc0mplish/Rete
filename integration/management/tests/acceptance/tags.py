#!/usr/bin/env python3
"""실제 HTTPS·OIDC 조직 콘솔의 태그 편집과 복구 수용 검사."""

import argparse
import json
from pathlib import Path
import re

from check import API, api, require, sign_in, spki_pin
from fleet import detail, post, target


def device_row(page, device_id):
    button = page.get_by_role("button", name=re.compile(rf"\({device_id}\) 상세 열기$"))
    return page.get_by_test_id("device-row").filter(has=button)


def check_tags(admin, second, viewer, origin, expect):
    for page, subject in ((admin, "u1"), (second, "u1"), (viewer, "u2")):
        sign_in(page, origin, subject)
    revision = api(admin, "/me")["scopeRevision"]
    second_revision = api(second, "/me")["scopeRevision"]
    viewer_revision = api(viewer, "/me")["scopeRevision"]
    assignment_url = origin + API + "/assignments"
    rows = admin.get_by_test_id("device-row")
    panel = admin.get_by_test_id("detail")
    tags = admin.get_by_test_id("edit-tags")
    review = admin.get_by_test_id("review-changes")
    confirm = admin.get_by_test_id("confirm-changes")
    reload_button = admin.get_by_role("button", name="다시 조회", exact=True)

    def open_editor():
        device_row(admin, "pc1").get_by_test_id("open-device").click()
        panel.get_by_test_id("edit-device").click()

    def open_bulk_editor():
        for device_id in ("pc1", "pc3"):
            device_row(admin, device_id).get_by_role("checkbox").check()
        admin.get_by_test_id("bulk-edit").click()
        expect(tags).to_be_disabled()
        admin.get_by_role("checkbox", name="태그 변경", exact=True).check()
        expect(tags).to_be_enabled()

    def save_status(status):
        with admin.expect_response(lambda response: (
            response.url == assignment_url and response.request.method == "POST"
        )) as saved:
            confirm.click()
        response = saved.value
        require(response.status == status, f"태그 쓰기 HTTP {response.status} (기대값 {status})")
        return response

    def snapshot(device_id, expected_tags):
        device = detail(second, second_revision, device_id)
        require(device["tags"] == expected_tags, f"{device_id} 저장 태그 불일치")
        return device["editVersion"], device["history"]["value"]

    def preview(device_id, *values):
        entry = admin.locator("li").filter(has=admin.get_by_text(
            {"pc1": "Office-One (pc1)", "pc3": "Office-Three (pc3)"}[device_id], exact=True
        ))
        expect(entry).to_contain_text(re.compile(".*".join(map(re.escape, values)), re.DOTALL))

    expect(rows).to_have_count(3)
    open_editor()
    for invalid in (",운영", "운영,,점검", "운영,"):
        tags.fill(invalid)
        expect(review).to_be_disabled()
        expect(panel.get_by_role("alert")).to_be_visible()
    tags.fill("  Cafe\u0301-운영 , 점검  ")
    review.click()
    preview("pc1", "태그 전체 교체", "미지정", "Café-운영", "점검")
    require(save_status(200).json() == {"updated": 1}, "단일 태그 교체 건수 불일치")
    expect(panel.get_by_test_id("device-tags")).to_contain_text("Café-운영")
    snapshot("pc1", ["Café-운영", "점검"])
    admin.get_by_test_id("close-detail").click()

    search = admin.get_by_test_id("search")
    search.fill("fé-운")
    expect(rows).to_have_count(1)
    expect(device_row(admin, "pc1").get_by_test_id("device-tags")).to_contain_text("점검")
    search.fill("")
    expect(rows).to_have_count(3)

    open_bulk_editor()
    tags.fill("공용-단말, 야간")
    review.click()
    preview("pc1", "태그 전체 교체", "Café-운영", "점검", "공용-단말", "야간")
    preview("pc3", "태그 전체 교체", "미지정", "공용-단말", "야간")
    require(save_status(200).json() == {"updated": 2}, "일괄 태그 교체 건수 불일치")
    expect(admin.get_by_text("2대의 분류를 저장했습니다.", exact=True)).to_be_visible()
    shared = ["공용-단말", "야간"]
    for device_id in ("pc1", "pc3"):
        expect(device_row(admin, device_id).get_by_test_id("device-tags")).to_contain_text("공용-단말")
        snapshot(device_id, shared)

    viewer.get_by_test_id("search").fill("용-단")
    viewer_rows = viewer.get_by_test_id("device-row")
    expect(viewer_rows).to_have_count(2)
    expect(device_row(viewer, "pc3").get_by_test_id("device-tags")).to_contain_text("공용-단말")
    device_row(viewer, "pc1").get_by_test_id("open-device").click()
    expect(viewer.get_by_test_id("detail").get_by_test_id("device-tags")).to_contain_text("야간")
    expect(viewer.get_by_test_id("edit-device")).to_have_count(0)
    current = detail(second, second_revision, "pc1")
    require(post(viewer, viewer_revision, [target(current)], {"tags": ["거부"]}, 403)
            == {"code": "forbidden"}, "조회자 태그 쓰기가 차단되지 않음")
    require(snapshot("pc1", shared) == (current["editVersion"], current["history"]["value"]),
            "조회자 쓰기 거부 후 버전 또는 이력 변경")

    open_bulk_editor()
    tags.fill("충돌 후보")
    review.click()
    untouched = snapshot("pc1", shared)
    competing = ["다른 관리자 태그"]
    current = detail(second, second_revision, "pc3")
    require(post(second, second_revision, [target(current)], {"tags": competing}, 200)
            == {"updated": 1}, "독립 관리자 세션 쓰기 실패")
    changed = snapshot("pc3", competing)
    admin.evaluate("""assignmentUrl => {
        const nativeFetch = window.fetch;
        const observed = window.__tagConflict = {nativeFetch};
        window.fetch = async (input, init) => {
            const method = init?.method ?? input.method ?? "GET";
            const response = await nativeFetch(input, init);
            if (response.url === assignmentUrl && method.toUpperCase() === "POST"
                    && response.status === 409) {
                window.fetch = nativeFetch;
                observed.body = await response.clone().json();
            }
            return response;
        };
    }""", assignment_url)
    try:
        save_status(409)
        admin.wait_for_function("() => 'body' in window.__tagConflict")
        conflict = admin.evaluate("() => window.__tagConflict.body")
        require(conflict == {"code": "stale-assignment"}, "일괄 충돌 코드 불일치")
    finally:
        admin.evaluate("""() => {
            window.fetch = window.__tagConflict.nativeFetch;
            delete window.__tagConflict;
        }""")
    expect(admin.get_by_role("alert")).to_contain_text("다른 변경이 먼저 저장되었습니다.")
    require(snapshot("pc1", shared) == untouched, "일괄 충돌로 pc1 버전 또는 이력 변경")
    require(snapshot("pc3", competing) == changed, "일괄 충돌로 pc3 버전 또는 이력 변경")
    reload_button.click()
    expect(device_row(admin, "pc1").get_by_test_id("device-tags")).to_contain_text("공용-단말")
    expect(device_row(admin, "pc3").get_by_test_id("device-tags")).to_contain_text(competing[0])

    open_editor()
    tags.fill("   ")
    review.click()
    preview("pc1", "태그 전체 해제", "공용-단말", "야간", "미지정")
    admin.evaluate("""assignmentUrl => {
        const nativeFetch = window.fetch;
        const observed = {calls: 0};
        window.__tagDrop = {nativeFetch, observed};
        window.fetch = async (input, init) => {
            const request = input instanceof Request ? input : null;
            const url = request?.url ?? new URL(input, document.baseURI).href;
            const method = init?.method ?? request?.method ?? "GET";
            if (url !== assignmentUrl || method.toUpperCase() !== "POST") {
                return nativeFetch(input, init);
            }
            const call = ++observed.calls;
            const response = await nativeFetch(input, init);
            if (call === 1) {
                observed.status = response.status;
                observed.body = await response.clone().json();
                throw new TypeError("Failed to fetch");
            }
            return response;
        };
    }""", assignment_url)
    try:
        confirm.click()
        expect(panel.get_by_role("alert")).to_contain_text("저장 결과를 확인하지 못했습니다.")
        committed = snapshot("pc1", [])
        require(committed[0] != untouched[0], "응답 유실 전 태그 해제 버전이 갱신되지 않음")
        require(len(committed[1]) == len(untouched[1]) + 1 and committed[1][1:] == untouched[1],
                "태그 해제 이력이 정확히 한 건 추가되지 않음")
        require(committed[1][0]["summary"] == "m1 · 태그 변경", "태그 해제 이력 요약 불일치")
        reload_button.click()
        expect(panel.get_by_test_id("device-tags")).to_contain_text("미지정")
        require(snapshot("pc1", []) == committed, "응답 유실 후 재조회로 버전 또는 이력 변경")
        observed = admin.evaluate("() => window.__tagDrop.observed")
        require(observed == {"calls": 1, "status": 200, "body": {"updated": 1}},
                f"응답 유실 중 태그 POST 결과 또는 횟수 불일치 {observed}")
    finally:
        admin.evaluate("""() => {
            window.fetch = window.__tagDrop.nativeFetch;
            delete window.__tagDrop;
        }""")

    admin.get_by_test_id("close-detail").click()
    search.fill("용-단")
    expect(admin.get_by_text("조건에 맞는 클라이언트가 없습니다", exact=True)).to_be_visible()
    expect(rows).to_have_count(0)
    search.fill("")
    expect(rows).to_have_count(3)
    open_editor()
    tags.fill("만료된 세션")
    review.click()
    admin.context.clear_cookies()
    save_status(401)
    expect(admin.get_by_test_id("sign-in")).to_be_visible()
    for locator in (rows, panel, tags, confirm, admin.get_by_test_id("device-tags")):
        expect(locator).to_have_count(0)
    require(snapshot("pc1", []) == committed, "세션 만료 후 태그 또는 이력 변경")
    print("PASS 실제 OIDC 태그 교체·해제·검색, 조회자 쓰기 거부 및 409·응답 유실·401 복구")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--chrome", action="store_true", help="설치된 Chrome 사용")
    args = parser.parse_args()

    from playwright.sync_api import expect, sync_playwright

    config_path = args.config.resolve(strict=True)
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
            check_tags(*pages, config["origin"], expect)
        finally:
            browser.close()


if __name__ == "__main__":
    main()
