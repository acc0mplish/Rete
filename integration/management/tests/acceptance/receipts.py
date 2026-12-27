#!/usr/bin/env python3
"""실제 HTTPS·OIDC 조직 콘솔의 분류 결과와 응답 유실 복구 수용 검사."""

import argparse
from contextlib import contextmanager
from datetime import datetime
import hashlib
import json
from pathlib import Path
from uuid import UUID

from check import API, api, require, sign_in, spki_pin
from fleet import detail, post, target
from tags import device_row


TARGETS = ("pc1", "pc3")


def replay(page, revision, operation_id, payload, expected):
    status, body = page.evaluate(
        """async ([url, revision, operationId, body]) => {
            const response = await fetch(url, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "X-Rete-Scope-Revision": revision,
                    "X-Rete-Operation-Id": operationId,
                },
                body,
            });
            return [response.status, await response.json()];
        }""",
        [API + "/assignments", revision, operation_id, payload],
    )
    require(status == expected, f"분류 재전송 HTTP {status} (기대값 {expected})")
    return body


@contextmanager
def observe_save(page, origin, commit):
    page.evaluate(
        """([assignmentUrl, receiptPrefix, commit]) => {
            const nativeFetch = window.fetch;
            const state = {posts: [], reads: []};
            window.__receiptTest = {nativeFetch, state};
            window.fetch = async (input, init) => {
                const request = new Request(input, init);
                if (request.url === assignmentUrl && request.method === "POST") {
                    const entry = {
                        id: request.headers.get("X-Rete-Operation-Id"),
                        payload: await request.clone().text(),
                    };
                    state.posts.push(entry);
                    if (commit) {
                        const response = await nativeFetch(input, init);
                        entry.status = response.status;
                        entry.body = await response.clone().json();
                    }
                    throw new TypeError("Failed to fetch");
                }
                const response = await nativeFetch(input, init);
                if (request.url.startsWith(receiptPrefix) && request.method === "GET") {
                    state.reads.push({
                        id: request.url.slice(receiptPrefix.length),
                        status: response.status,
                        body: await response.clone().json(),
                    });
                }
                return response;
            };
        }""",
        [origin + API + "/assignments", origin + API + "/assignment-receipts/", commit],
    )
    try:
        yield lambda: page.evaluate("() => window.__receiptTest.state")
    finally:
        page.evaluate("""() => {
            window.fetch = window.__receiptTest.nativeFetch;
            delete window.__receiptTest;
        }""")


def save_failure(page):
    return page.get_by_role("alert").filter(has_text="저장 결과를 확인하지 못했습니다.")


def open_editable_device(page, device_id, expect):
    device_row(page, device_id).get_by_test_id("open-device").click()
    panel = page.get_by_test_id("detail")
    edit = panel.get_by_test_id("edit-device")
    expect(edit).to_be_enabled()
    expect(save_failure(page)).to_have_count(0)
    edit.click()
    owner = panel.get_by_test_id("edit-owner")
    expect(owner).to_be_editable()
    return owner


def submit_bulk(page, owner, expect):
    expect(page.get_by_test_id("device-row")).to_have_count(3)
    for device_id in TARGETS:
        device_row(page, device_id).get_by_role("checkbox").check()
    page.get_by_test_id("bulk-edit").click()
    page.get_by_role("checkbox", name="담당자 변경", exact=True).check()
    page.get_by_test_id("edit-owner").fill(owner)
    page.get_by_test_id("review-changes").click()
    page.get_by_test_id("confirm-changes").click()
    expect(save_failure(page)).to_be_visible()
    expect(page.get_by_test_id("check-receipt")).to_be_enabled()


def saved_request(observed):
    require(len(observed["posts"]) == 1, "분류 POST 횟수가 한 건이 아님")
    request = observed["posts"][0]
    operation_id = request["id"]
    require(isinstance(operation_id, str), "분류 POST 작업 ID 누락")
    parsed = UUID(operation_id)
    require(parsed.version == 4 and str(parsed) == operation_id, "작업 ID가 소문자 UUID v4가 아님")
    return request


def check_receipts(admin, observer, viewer, anonymous, origin, generations, expect):
    for page, subject in ((admin, "u1"), (observer, "u1"), (viewer, "u2")):
        sign_in(page, origin, subject)
    revision = api(observer, "/me")["scopeRevision"]
    viewer_revision = api(viewer, "/me")["scopeRevision"]
    anonymous.goto(origin)
    require(admin.evaluate("() => window.innerWidth") == 390, "390px 뷰포트가 아님")

    def snapshot():
        states = {}
        for device_id in TARGETS:
            device = detail(observer, revision, device_id)
            states[device_id] = {
                **{key: device[key] for key in ("id", "alias", "group", "owner", "tags", "editVersion")},
                "history": device["history"]["value"],
            }
        return states

    shared_owner = "분류 결과 시험"
    initial = snapshot()
    require(post(observer, revision, [target(initial["pc1"])], {"owner": shared_owner}, 200)
            == {"updated": 1}, "동일 결과 시험용 pc1 준비 실패")
    before = snapshot()
    require(before["pc1"]["owner"] == shared_owner and before["pc3"]["owner"] != shared_owner,
            "변경·동일 혼합 시험 초기값 오류")
    admin.reload()
    button = admin.get_by_test_id("check-receipt")
    panel = admin.get_by_test_id("assignment-receipt")

    with observe_save(admin, origin, commit=False) as observe:
        submit_bulk(admin, "커밋 전 차단", expect)
        blocked = saved_request(observe())
        blocked_id = blocked["id"]
        blocked_read = {"id": blocked_id, "status": 404, "body": {"code": "not-found"}}
        for count in (1, 2):
            button.click()
            expect(admin.get_by_text("분류 결과를 아직 확인하지 못했습니다.", exact=True)).to_be_visible()
            expect(button).to_be_enabled()
            expect(panel).to_have_count(0)
            require(observe() == {"posts": [blocked], "reads": [blocked_read] * count},
                    "커밋 전 차단 결과 확인이 같은 작업의 GET 404로 끝나지 않음")
        open_editable_device(admin, "pc2", expect)
        require(observe() == {"posts": [blocked], "reads": [blocked_read] * 2},
                "다른 기기 편집 시 이전 저장 또는 결과 조회 반복")
        require(snapshot() == before, "커밋 전 차단 뒤 대상 상태 또는 이력 변경")
        admin.go_back()
        expect(admin.get_by_test_id("detail")).to_have_count(0)

    admin.reload()
    with observe_save(admin, origin, commit=True) as observe:
        submit_bulk(admin, shared_owner, expect)
        saved = saved_request(observe())
        operation_id = saved["id"]
        require(operation_id != blocked_id, "새 저장이 이전 작업 ID를 재사용함")
        require(saved["status"] == 200 and saved["body"] == {"updated": 1}, "유실된 원본 POST 결과 불일치")
        require(observe()["reads"] == [], "명시적 확인 전에 결과 GET 실행")
        path = f"/assignment-receipts/{operation_id}"
        original = api(observer, path, revision=revision)
        payload = json.loads(saved["payload"])
        order = [entry["id"] for entry in payload["targets"]]
        require(sorted(order) == sorted(TARGETS), "일괄 분류 대상 불일치")
        outcomes = {"pc1": "unchanged", "pc3": "updated"}
        expected_targets = [
            {"id": device_id, "generation": generations[device_id], "outcome": outcomes[device_id]}
            for device_id in order
        ]
        snapshot_hash = hashlib.sha256(json.dumps(
            [[device_id, generations[device_id]] for device_id in order],
            ensure_ascii=False, separators=(",", ":"),
        ).encode("utf-8")).hexdigest()
        require(set(original) == {"operationId", "completedAt", "updated", "snapshotHash", "targets"}
                and original["operationId"] == operation_id and original["updated"] == 1
                and original["snapshotHash"] == snapshot_hash
                and original["targets"] == expected_targets,
                "최초 결과의 형식, 순서, 해시 또는 분류 결과 불일치")
        require(datetime.fromisoformat(original["completedAt"].replace("Z", "+00:00")).utcoffset()
                is not None, "최초 결과 완료 시각에 시간대 없음")

        committed = snapshot()
        require(committed["pc1"] == before["pc1"], "동일 값 대상의 상태 또는 이력 변경")
        changed = committed["pc3"]
        old_history = before["pc3"]["history"]
        history = changed["history"]
        require(changed["owner"] == shared_owner and changed["editVersion"] != before["pc3"]["editVersion"]
                and len(history) == len(old_history) + 1 and history[1:] == old_history
                and history[0]["summary"] == "m1 · 담당자 변경", "변경 대상 상태 또는 단일 이력 저장 불일치")

        button.click()
        expect(panel).to_be_visible()
        rows = panel.get_by_test_id("receipt-target")
        expect(rows).to_have_count(len(order))
        for index, device_id in enumerate(order):
            row = rows.nth(index)
            expect(row.get_by_role("rowheader")).to_have_text(device_id)
            expect(row.get_by_role("cell")).to_have_text([
                str(generations[device_id]), "변경" if outcomes[device_id] == "updated" else "동일",
            ])
        expect(panel.get_by_role("status")).to_have_text("1대 변경 · 1대 동일")
        expect(panel.locator("time")).to_have_attribute("datetime", original["completedAt"])
        require(panel.evaluate("(node) => node.getBoundingClientRect().right <= window.innerWidth + 1"),
                "390px 화면에서 결과표가 뷰포트를 넘음")
        expect(panel.get_by_test_id("receipt-hash")).to_contain_text(snapshot_hash)
        filter_select = panel.get_by_test_id("receipt-filter")
        expect(filter_select).to_have_value("all")
        for choice in ("updated", "unchanged"):
            filter_select.select_option(choice)
            filtered = [device_id for device_id in order if outcomes[device_id] == choice]
            expect(rows).to_have_count(len(filtered))
            for index, device_id in enumerate(filtered):
                row = rows.nth(index)
                expect(row.get_by_role("rowheader")).to_have_text(device_id)
                expect(row.get_by_role("cell")).to_have_text([
                    str(generations[device_id]), "변경" if choice == "updated" else "동일",
                ])
            expect(panel.get_by_role("status")).to_have_text("1대 변경 · 1대 동일")
            expect(panel.get_by_test_id("receipt-hash")).to_contain_text(snapshot_hash)
            require(panel.evaluate("(node) => node.getBoundingClientRect().right <= window.innerWidth + 1"),
                    "390px 화면에서 필터 적용 결과표가 뷰포트를 넘음")
        filter_select.select_option("all")
        expect(rows).to_have_count(len(order))
        for index, device_id in enumerate(order):
            row = rows.nth(index)
            expect(row.get_by_role("rowheader")).to_have_text(device_id)
            expect(row.get_by_role("cell")).to_have_text([
                str(generations[device_id]), "변경" if outcomes[device_id] == "updated" else "동일",
            ])
        expect(save_failure(admin)).to_have_count(0)
        for device_id in TARGETS:
            row = device_row(admin, device_id)
            expect(row.get_by_text(committed[device_id]["owner"], exact=True)).to_have_count(1)
        device_row(admin, "pc3").get_by_role("checkbox").check()
        expect(admin.get_by_test_id("bulk-edit")).to_be_enabled()
        owner = open_editable_device(admin, "pc3", expect)
        expect(owner).to_have_value(changed["owner"])
        expect(admin.get_by_test_id("detail").get_by_text(changed["owner"], exact=True)).to_be_visible()
        require(observe() == {"posts": [saved], "reads": [
            {"id": operation_id, "status": 200, "body": original},
        ]}, "응답 유실 복구가 최초 결과를 반환하는 단일 GET으로 끝나지 않음")
        require(snapshot() == committed, "응답 유실 복구로 상태 또는 이력 변경")

    require(replay(observer, revision, operation_id, saved["payload"], 200) == saved["body"],
            "동일 본문 재전송이 최초 POST 결과를 반환하지 않음")
    payload["changes"]["owner"] = "같은 작업 ID의 다른 본문"
    require(replay(observer, revision, operation_id, json.dumps(payload, ensure_ascii=False), 409)
            == {"code": "stale-assignment"}, "같은 작업 ID의 다른 본문을 차단하지 않음")
    require(snapshot() == committed and api(observer, path, revision=revision) == original,
            "재전송 또는 충돌로 상태, 이력 또는 최초 결과 변경")
    require(api(observer, path, 403) == {"code": "forbidden"}, "범위 리비전 없는 결과 조회 제한 오류")
    require(api(viewer, path, 403, viewer_revision) == {"code": "forbidden"}, "조회자 결과 조회 제한 오류")
    require(api(anonymous, path, 401, revision) == {"code": "unauthenticated"}, "미로그인 결과 조회 제한 오류")
    print("PASS 실제 OIDC 분류 결과, 스냅샷 해시, 모바일 필터·전체 복원, "
          "커밋 전 차단·응답 유실 복구, 390px 결과표, 재전송 및 접근 제한")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True, help="server-fleet.json 경로")
    parser.add_argument("--chrome", action="store_true", help="설치된 Chrome 사용")
    args = parser.parse_args()

    from playwright.sync_api import expect, sync_playwright

    config_path = args.config.resolve(strict=True)
    config = json.loads(config_path.read_text(encoding="utf-8"))
    provider = json.loads(config_path.with_name("provider.json").read_text(encoding="utf-8"))
    generations = {device["id"]: device["generation"] for device in config["devices"]}
    require(set(generations) == {"pc1", "pc2", "pc3"}, "fleet.py --prepare로 만든 세 기기 설정 필요")
    pins = ",".join(spki_pin(cert) for cert in (config["tls"]["cert"], provider["cert"]))
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(
            channel="chrome" if args.chrome else "chromium",
            args=[f"--ignore-certificate-errors-spki-list={pins}"],
        )
        try:
            admin = browser.new_context(viewport={"width": 390, "height": 844}).new_page()
            observer, viewer, anonymous = [browser.new_context().new_page() for _ in range(3)]
            check_receipts(admin, observer, viewer, anonymous, config["origin"], generations, expect)
        finally:
            browser.close()


if __name__ == "__main__":
    main()
