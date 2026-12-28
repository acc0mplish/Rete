#!/usr/bin/env python3
"""Verify PRD-24 on a fresh running setup.py HTTPS/OIDC fixture."""

import argparse
import json
from pathlib import Path

from check import API, DEVICES, api, require, sign_in, spki_pin
from fleet import detail, post, target
from organization import SITES, expect_rows


GROUP = "PRD-24 shared group"
PREVIEW = API + "/policy-preview"


def select_devices(page, expect, device_ids):
    expect_rows(page, expect, device_ids)
    for device_id in device_ids:
        page.get_by_test_id("device-row").filter(has_text=DEVICES[device_id]).get_by_role("checkbox").check()


def check_results(results, expect, items, group_labels):
    expect(results).to_contain_text("정책 초안은 저장·발행되지 않습니다.")
    expect(results.get_by_role("status")).to_have_text(
        "전체 2대 · 거부 1대 · 승인 필요 0대 · 허용 1대 · 충돌 1대"
    )
    rows = results.get_by_test_id("policy-row")
    expect(rows).to_have_count(2)
    for index, item in enumerate(items):
        device_id = item["id"]
        row = rows.nth(index)
        group_match = device_id == "pc1"
        fields = {
            "기기 ID": device_id,
            "등록 세대": str(item["generation"]),
            "그룹": group_labels[device_id],
            "조직 규칙": "허용",
            "그룹 규칙": "거부" if group_match else "없음",
            "기기 규칙": "승인 필요" if group_match else "없음",
            "충돌": "있음" if group_match else "없음",
            "로컬 정책": "미확인",
            "실제 적용": "미확인",
        }
        for label, value in fields.items():
            field = row.locator("dt").and_(row.get_by_text(label, exact=True))
            expect(field.locator("xpath=following-sibling::dd[1]")).to_have_text(value)
        expect(row.get_by_test_id("policy-proposed")).to_have_text("거부" if group_match else "허용")
        expect(row.get_by_test_id("policy-sources")).to_have_text("그룹" if group_match else "조직")

    require(results.evaluate("""element => {
        const root = document.documentElement;
        const bounds = element.getBoundingClientRect();
        return innerWidth === 390 && root.scrollWidth <= root.clientWidth
            && bounds.left >= -1 && bounds.right <= root.clientWidth + 1
            && [element, ...element.querySelectorAll('[data-testid="policy-row"]')]
                .every(node => node.scrollWidth <= node.clientWidth + 1);
    }"""), "정책 미리보기 결과가 390px에서 가로로 넘칩니다.")


def check_preview(admin, second, viewer, origin, expect):
    for page, subject in ((admin, "u1"), (second, "u1"), (viewer, "u2")):
        sign_in(page, origin, subject)
    second_session = api(second, "/me")
    require(second_session["principal"]["role"] == "admin", "u1 관리자 역할 불일치")
    revision = second_session["scopeRevision"]

    def snapshots():
        return {device_id: detail(second, revision, device_id) for device_id in SITES}

    def classification(devices):
        return {
            device_id: (target(row), row["site"], row["group"], row["tags"], row["history"]["value"])
            for device_id, row in devices.items()
        }

    for device_id, row in snapshots().items():
        require(post(second, revision, [target(row)], {"group": GROUP}, 200) == {"updated": 1},
                f"{device_id} 그룹 지정 실패")

    baseline = snapshots()
    groups = {device_id: row["group"]["id"] for device_id, row in baseline.items()}
    require(len(set(groups.values())) == 2, "동명 그룹 ID가 사업장 사이에서 중복됨")
    for device_id, row in baseline.items():
        require(row["site"]["id"] == SITES[device_id] and row["group"]["label"] == GROUP,
                f"{device_id} 사업장 또는 그룹 불일치")
    group_labels = {device_id: f'{row["site"]["label"]} / {GROUP}' for device_id, row in baseline.items()}

    admin.reload()
    select_devices(admin, expect, SITES)
    admin.get_by_test_id("policy-open").press("Enter")
    group_select = admin.get_by_test_id("policy-group")
    device_select = admin.get_by_test_id("policy-device")
    for device_id, group_id in groups.items():
        expect(group_select.locator(f'option[value="{group_id}"]')).to_have_text(group_labels[device_id])
        expect(device_select.locator(f'option[value="{device_id}"]')).to_have_text(
            f"{DEVICES[device_id]} ({device_id})"
        )
    admin.get_by_test_id("policy-organization").select_option("allow")
    group_select.select_option(groups["pc1"])
    admin.get_by_test_id("policy-group-action").select_option("deny")
    device_select.select_option("pc1")
    admin.get_by_test_id("policy-device-action").select_option("approval_required")
    submit = admin.get_by_test_id("policy-submit")
    results = admin.get_by_test_id("policy-results")
    preview_posts = []

    def is_preview(message):
        return message.url == origin + PREVIEW and message.method == "POST"

    def record_preview(request):
        if is_preview(request):
            preview_posts.append(request.post_data_json)

    admin.on("request", record_preview)

    def compare(status):
        with admin.expect_response(lambda response: is_preview(response.request)) as received:
            submit.click()
        response = received.value
        require(response.status == status, f"정책 미리보기 HTTP {response.status} (기대값 {status})")
        return response

    response = compare(200)
    draft = response.request.post_data_json
    ids = [item["id"] for item in draft["targets"]]
    require(len(ids) == 2 and set(ids) == set(SITES), "미리보기 요청 기기 불일치")
    require(draft == {
        "module": "terminal",
        "organization": "allow",
        "group": {"id": groups["pc1"], "action": "deny"},
        "device": {"id": "pc1", "action": "approval_required"},
        "targets": [target(baseline[device_id]) for device_id in ids],
    }, "미리보기 요청 초안 또는 선택 버전 불일치")
    items = []
    for device_id in ids:
        matches = device_id == "pc1"
        items.append({
            "id": device_id,
            "generation": baseline[device_id]["reportControl"]["generation"],
            "groupId": groups[device_id],
            "organization": "allow",
            "group": "deny" if matches else None,
            "device": "approval_required" if matches else None,
            "proposed": "deny" if matches else "allow",
            "conflict": matches,
            "local": "unknown",
            "effective": "unknown",
        })
    require(response.json() == {
        "scopeRevision": api(admin, "/me")["scopeRevision"],
        "module": "terminal",
        "items": items,
    }, "미리보기 응답 순서, 규칙 출처 또는 예상값 불일치")
    check_results(results, expect, items, group_labels)
    require(classification(snapshots()) == classification(baseline), "미리보기 성공 후 분류·버전·이력 변경")

    admin.get_by_test_id("policy-module").select_option("clipboard.text-image")
    expect(results).to_have_count(0)
    expect(submit).to_be_enabled()
    require(len(preview_posts) == 1, "초안 변경이 미리보기 요청을 자동 전송함")

    require(post(second, revision, [target(baseline["pc1"])], {"group": "PRD-24 moved"}, 200)
            == {"updated": 1}, "독립 관리자 세션의 분류 변경 실패")
    changed = snapshots()
    require(changed["pc1"]["editVersion"] != baseline["pc1"]["editVersion"]
            and changed["pc1"]["group"]["id"] != groups["pc1"], "충돌용 분류 변경 미반영")
    conflict = compare(409)
    require(conflict.request.post_data_json == {**draft, "module": "clipboard.text-image"},
            "409 요청이 기존 선택 버전과 그룹 예외를 유지하지 않음")
    stale = "기기 정보가 변경되었습니다. 조회가 끝나면 기기를 다시 선택해 주세요."
    expect(admin.get_by_role("status").filter(has_text=stale)).to_be_visible()
    expect(results).to_have_count(0)
    expect(submit).to_have_count(0)
    expect(admin.get_by_test_id("policy-open")).to_have_count(0)
    expect_rows(admin, expect, SITES)
    rows = admin.get_by_test_id("device-row")
    moved = rows.filter(has_text=DEVICES["pc1"])
    expect(moved).to_contain_text("PRD-24 moved")
    expect(rows.get_by_role("checkbox", checked=True)).to_have_count(0)
    moved.get_by_role("checkbox").check()
    admin.get_by_test_id("policy-open").click()
    moved_id = changed["pc1"]["group"]["id"]
    expect(group_select.locator(f'option[value="{moved_id}"]')).to_have_text(
        f'{changed["pc1"]["site"]["label"]} / PRD-24 moved'
    )
    expect(group_select.locator(f'option[value="{groups["pc1"]}"]')).to_have_count(0)
    expect(results).to_have_count(0)
    require(len(preview_posts) == 2, "다시 선택이 오래된 초안을 재전송함")
    require(classification(snapshots()) == classification(changed), "409 후 분류·버전·이력 변경")

    viewer_session = api(viewer, "/me")
    require(viewer_session["principal"]["role"] == "viewer", "u2 조회자 역할 불일치")
    select_devices(viewer, expect, ["pc1"])
    expect(viewer.get_by_test_id("policy-open")).to_have_count(0)
    status = viewer.evaluate(
        """async ([url, revision, draft]) => {
            const response = await fetch(url, {
                method: "POST",
                headers: {"Content-Type": "application/json", "X-Rete-Scope-Revision": revision},
                body: JSON.stringify(draft),
            });
            return response.status;
        }""",
        [PREVIEW, viewer_session["scopeRevision"], {
            **draft, "group": None, "device": None, "targets": [target(changed["pc1"])],
        }],
    )
    require(status == 403, f"조회자 정책 미리보기 HTTP {status} (기대값 403)")
    require(classification(snapshots()) == classification(changed), "조회자 거부 후 분류·버전·이력 변경")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True, help="Fresh fixture server.json")
    parser.add_argument("--chrome", action="store_true", help="Use installed Chrome")
    args = parser.parse_args()

    from playwright.sync_api import expect, sync_playwright

    path = args.config.resolve(strict=True)
    config = json.loads(path.read_text(encoding="utf-8"))
    provider = json.loads(path.with_name("provider.json").read_text(encoding="utf-8"))
    pins = ",".join(spki_pin(cert) for cert in (config["tls"]["cert"], provider["cert"]))
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(
            channel="chrome" if args.chrome else "chromium",
            args=[f"--ignore-certificate-errors-spki-list={pins}"],
        )
        try:
            viewport = {"width": 390, "height": 844}
            check_preview(*(browser.new_page(viewport=viewport) for _ in range(3)), config["origin"], expect)
        finally:
            browser.close()
    print("PASS PRD-24 390px OIDC policy preview, same-name groups, draft reset, 409, viewer denial and no writes")


if __name__ == "__main__":
    main()
