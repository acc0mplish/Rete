#!/usr/bin/env python3
"""Check session lifecycle against the running local setup.py HTTPS/OIDC fixture."""

import argparse
import json
from pathlib import Path

from check import API, api, require, sign_in, spki_pin, wait_for_console


ORIGIN = "https://console.localhost:9443"
ISSUER = "https://localhost:9445"
ME = ORIGIN + API + "/me"
LOGOUT = ORIGIN + "/auth/logout"
DRAFT = "합성 편집 초안"


def me_response(response):
    return response.url == ME and response.request.method == "GET"


def assert_concealed(page, expect):
    expect(page.locator('[data-testid="device-row"]:visible')).to_have_count(0)
    expect(page.locator('[data-testid="detail"]:visible')).to_have_count(0)
    expect(page.get_by_role("link", name="조직 정보", exact=True)).to_have_count(0)
    expect(page.get_by_role("button", name="로그아웃", exact=True)).to_have_count(0)
    require(page.evaluate("""() => [...document.querySelectorAll(
        '[data-testid="device-row"], [data-testid="detail"], [data-testid="nav-organization"]'
    )].every(node => node.closest('[hidden][inert]'))"""), "기존 정보 조작 차단 실패")


def open_draft(page, expect):
    page.get_by_test_id("nav-organization").click()
    page.get_by_test_id("browse-site").first.click()
    rows = page.get_by_test_id("device-row")
    expect(rows).to_have_count(1)
    selected = rows.first.get_by_role("checkbox")
    selected.check()
    page.get_by_test_id("bulk-edit").click()
    page.get_by_role("checkbox", name="담당자 변경", exact=True).check()
    draft = page.get_by_test_id("edit-owner")
    draft.fill(DRAFT)
    return rows, selected, draft


def check_focus(page, expect):
    rows, selected, draft = open_draft(page, expect)
    with page.expect_response(me_response) as refreshed:
        page.evaluate("window.dispatchEvent(new Event('focus'))")
    require(refreshed.value.status == 200, "자동 재확인 실패")
    expect(rows).to_have_count(1)
    expect(selected).to_be_checked()
    expect(draft).to_have_value(DRAFT)
    print("PASS 채널 불가 상태에서 자동 재확인 및 사업장·선택·초안 보존", flush=True)


def check_retry(page, second, expect, logout_requests):
    page.bring_to_front()
    page.route(LOGOUT, lambda route: route.abort(), times=1)
    page.get_by_test_id("logout").click()
    retry = page.get_by_test_id("retry")
    expect(retry).to_be_visible()
    require(len(logout_requests) == 1, "초기 로그아웃 요청 횟수 불일치")

    arm_recheck(page, expiry=False)
    retry.click()
    wait_for_recheck(page)
    expect(retry).to_be_hidden()
    assert_concealed(page, expect)

    second.goto(ORIGIN + "/auth/login")
    with second.expect_response(me_response) as signed_in:
        second.locator('button[data-subject="u1"]').click()
    wait_for_console(second, ORIGIN)
    require(signed_in.value.status == 200, "동일 계정 재로그인 실패")
    expect(second.get_by_test_id("device-row")).to_have_count(2)

    with page.expect_response(me_response) as recovered:
        page.evaluate("window.reteFixtureRecheck.release()")
    require(recovered.value.status == 200, "재시도 재확인 실패")
    page.bring_to_front()
    expect(page.get_by_test_id("device-row")).to_have_count(2)
    expect(page.get_by_test_id("device-row").first).to_be_visible()
    expect(page.get_by_test_id("edit-owner")).to_have_count(0)
    expect(page.get_by_test_id("detail")).to_have_count(0)
    expect(page.get_by_test_id("retry")).to_have_count(0)
    require(len(logout_requests) == 1, "재시도가 새 로그인에 로그아웃 요청을 전송함")
    print("PASS 실패한 로그아웃 재시도 중 동일 계정 새 로그인 보호", flush=True)


def arm_recheck(page, *, expiry):
    page.evaluate("""([me, expiry]) => {
        const original = window.fetch;
        const gate = { calls: 0 };
        let signalHeld;
        gate.held = new Promise(resolve => { signalHeld = resolve; });
        window.reteFixtureRecheck = gate;
        window.fetch = async function(input, options) {
            const request = new Request(input, options);
            if (request.method !== "GET" || request.url !== me) {
                return original.call(this, input, options);
            }
            const call = ++gate.calls;
            if (call === (expiry ? 2 : 1)) {
                await new Promise(resolve => {
                    gate.release = resolve;
                    signalHeld();
                });
                window.fetch = original;
            }
            const response = await original.call(this, input, options);
            if (!expiry || call !== 1 || response.status !== 200) return response;
            const headers = new Headers(response.headers);
            headers.set("X-Rete-Session-Remaining-Ms", "6000");
            return new Response(response.body, { status: response.status, headers });
        };
        if (expiry) window.dispatchEvent(new Event("focus"));
    }""", [ME, expiry])


def wait_for_recheck(page):
    page.evaluate("""async () => {
        let timer;
        try {
            await Promise.race([
                window.reteFixtureRecheck.held,
                new Promise((_, reject) => {
                    timer = setTimeout(() => reject(new Error("Recheck timeout")), 15000);
                }),
            ]);
        } finally {
            clearTimeout(timer);
        }
    }""")


def check_expiry(page, expect, logout_requests, invalidate=None):
    rows, selected, draft = open_draft(page, expect)
    warning = page.get_by_test_id("session-expiry")
    expect(warning).to_be_hidden()
    baseline = len(logout_requests)
    arm_recheck(page, expiry=True)
    expect(warning).to_be_visible()
    expect(warning).to_have_attribute("role", "status")
    expect(warning).to_contain_text("만료")
    expect(warning).to_contain_text("저장")
    expect(selected).to_be_checked()
    expect(draft).to_have_value(DRAFT)

    wait_for_recheck(page)
    assert_concealed(page, expect)
    expect(warning).to_be_hidden()
    if invalidate:
        invalidate()

    with page.expect_response(me_response) as rechecked:
        page.evaluate("window.reteFixtureRecheck.release()")
    require(rechecked.value.status == (401 if invalidate else 200), "만료 후 서버 응답 불일치")
    if invalidate:
        expect(page.get_by_test_id("sign-in")).to_be_visible()
        assert_concealed(page, expect)
    else:
        expect(rows).to_have_count(1)
        expect(rows.first).to_be_visible()
        expect(selected).to_be_checked()
        expect(draft).to_have_value(DRAFT)
        selected.uncheck()
        expect(draft).to_have_count(0)
    expect(warning).to_be_hidden()
    require(len(logout_requests) == baseline, "만료 타이머가 로그아웃 요청을 전송함")
    if invalidate:
        print("PASS 실제 세션 무효화 후 만료 재확인에서 로그인 화면 전환", flush=True)
    else:
        print("PASS 만료 경고·재확인 중 정보 차단·정상 서버 응답 후 복구", flush=True)


def check_pending_login(browser, expect):
    context = browser.new_context(viewport={"width": 320, "height": 800}, service_workers="block")
    try:
        context.route("**/*", lambda route: route.continue_()
                      if route.request.url.startswith((ORIGIN + "/", ISSUER + "/"))
                      else route.abort())
        page = context.new_page()
        sign_in(page, ORIGIN, "u1")

        pending = context.new_page()
        pending.goto(ORIGIN)
        api(pending, "/me")
        pending.goto(ORIGIN + "/auth/login")
        account = pending.locator('button[data-subject="u1"]')
        expect(account).to_be_visible()

        page.bring_to_front()
        with page.expect_response(
            lambda response: response.url == LOGOUT and response.request.method == "POST"
        ) as logged_out:
            page.get_by_test_id("logout").click()
        require(logged_out.value.status == 204, "합성 로그아웃 실패")
        require(bool(logged_out.value.request.header_value("x-rete-session-revision")),
                "로그아웃에 세션 revision 누락")

        with pending.expect_response(
            lambda response: response.url.startswith(ORIGIN + "/auth/callback?")
        ) as callback:
            account.click()
        require(callback.value.status == 403, "로그아웃 전 시작한 로그인 콜백이 거부되지 않음")
        api(pending, "/me", 401)

        sign_in(pending, ORIGIN, "u1")
        api(pending, "/me")
        status = pending.evaluate("""async () => (await fetch('/auth/logout', {
            method: 'POST', redirect: 'error',
        })).status""")
        require(status == 204, "합성 로그인 정리 실패")
    finally:
        context.close()
    print("PASS 로그아웃 전 시작한 다른 탭 로그인 거부 및 새 로그인 성공", flush=True)


def fixture_pins(path):
    config = json.loads(path.read_text(encoding="utf-8"))
    provider = json.loads(path.with_name("provider.json").read_text(encoding="utf-8"))
    require(config["origin"] == ORIGIN and config["oidc"]["issuer"] == provider["issuer"] == ISSUER
            and config["oidc"]["clientId"] == provider["clientId"] == "test-console"
            and provider["redirectUri"] == ORIGIN + "/auth/callback", "로컬 합성 fixture 설정 필요")
    return ",".join(spki_pin(cert) for cert in (config["tls"]["cert"], provider["cert"]))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True, help="로컬 합성 server.json")
    parser.add_argument("--chrome", action="store_true", help="설치된 Chrome 사용")
    args = parser.parse_args()

    stage = "합성 fixture 및 브라우저 설정"
    try:
        from playwright.sync_api import expect, sync_playwright

        pins = fixture_pins(args.config.resolve(strict=True))
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(
                channel="chrome" if args.chrome else "chromium",
                args=[f"--ignore-certificate-errors-spki-list={pins}"],
            )
            try:
                context = browser.new_context(service_workers="block")
                context.route("**/*", lambda route: route.continue_()
                              if route.request.url.startswith((ORIGIN + "/", ISSUER + "/"))
                              else route.abort())
                context.add_init_script("""window.BroadcastChannel = class {
                    constructor() { throw new Error("synthetic channel unavailable"); }
                };""")
                page = context.new_page()
                logout_requests = []
                page.on("request", lambda request: logout_requests.append(None)
                        if request.method == "POST" and request.url == LOGOUT else None)

                stage = "최초 로그인 및 자동 재확인"
                sign_in(page, ORIGIN, "u1")
                check_focus(page, expect)

                stage = "로그아웃 재시도 및 동일 계정 재로그인"
                second = context.new_page()
                check_retry(page, second, expect, logout_requests)

                stage = "만료 경고 및 정상 재확인"
                check_expiry(page, expect, logout_requests)

                def invalidate():
                    status = second.evaluate("""async () => {
                        const response = await fetch('/auth/logout', {method: 'POST', redirect: 'error'});
                        return response.status;
                    }""")
                    require(status == 204, "합성 세션 무효화 실패")

                stage = "실제 세션 무효화 후 재확인"
                check_expiry(page, expect, logout_requests, invalidate)

                stage = "내 로그인 종료 결과 미확인 및 재조회"
                from login_outcome import check_login_outcome

                check_login_outcome(browser, expect)

                stage = "로그아웃 전 시작한 다른 탭 로그인"
                check_pending_login(browser, expect)
            finally:
                browser.close()
    except Exception:
        # Playwright errors can contain request details or rendered account data.
        print(f"FAIL {stage}", flush=True)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
