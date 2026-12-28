"""Check a discarded login termination response in the local synthetic fixture."""

from contextlib import ExitStack

from check import API, require, sign_in
from session_lifecycle import ISSUER, ORIGIN


LOGINS = ORIGIN + API + "/my-logins"


def new_fixture_page(browser, cleanup):
    context = browser.new_context(
        viewport={"width": 320, "height": 800}, service_workers="block"
    )
    cleanup.callback(context.close)
    context.route(
        "**/*",
        lambda route: route.continue_()
        if route.request.url.startswith((ORIGIN + "/", ISSUER + "/"))
        else route.abort(),
    )
    page = context.new_page()

    def logout():
        if page.url.startswith(ORIGIN + "/"):
            status = page.evaluate("""async () => (await fetch('/auth/logout', {
                method: 'POST', redirect: 'error',
            })).status""")
            require(status == 204, "합성 로그인 정리 실패")

    cleanup.callback(logout)
    sign_in(page, ORIGIN, "u2")
    return page


def hold_revoke_body(page):
    page.evaluate("""url => {
        const original = window.fetch;
        let release;
        let reportParsed;
        const parsed = new Promise(resolve => { reportParsed = resolve; });
        const held = new Promise(resolve => { release = resolve; });
        window.reteFixtureLoginOutcome = { parsed, release };
        window.fetch = async function(input, options) {
            const request = new Request(input, options);
            if (request.url !== url || request.method !== "POST") {
                return original.call(this, input, options);
            }
            window.fetch = original;
            const response = await original.call(this, input, options);
            if (response.status !== 200) return response;
            const json = response.json.bind(response);
            response.json = async () => {
                try {
                    const body = await json();
                    reportParsed(body?.otherCount === 0 && body?.revokedCount === 1);
                    await held;
                    return body;
                } catch (error) {
                    reportParsed(false);
                    throw error;
                }
            };
            return response;
        };
    }""", LOGINS)


def body_parsed(page):
    return page.evaluate("""async () => {
        let timer;
        try {
            return await Promise.race([
                window.reteFixtureLoginOutcome.parsed,
                new Promise(resolve => { timer = setTimeout(() => resolve(false), 10000); }),
            ]);
        } finally {
            clearTimeout(timer);
        }
    }""")


def read_count(page, expect, count):
    with page.expect_response(
        lambda response: response.url == LOGINS and response.request.method == "GET"
    ) as read:
        page.get_by_test_id("my-logins-refresh").click()
    require(read.value.status == 200, "내 로그인 조회 실패")
    expect(page.get_by_test_id("my-logins-count")).to_have_text(f"{count}개")


def check_login_outcome(browser, expect):
    with ExitStack() as cleanup:
        page = new_fixture_page(browser, cleanup)
        requests = []
        page.on("request", lambda request: requests.append(request.method)
                if request.url == LOGINS else None)
        toggle = page.get_by_test_id("my-logins-toggle")
        uncertain = page.get_by_test_id("my-logins-uncertain")
        revoke = page.get_by_test_id("my-logins-revoke")
        confirm = page.get_by_test_id("my-logins-confirm")

        toggle.click()
        read_count(page, expect, 0)
        other = new_fixture_page(browser, cleanup)
        read_count(page, expect, 1)

        revoke.click()
        cancel = page.get_by_test_id("my-logins-cancel")
        expect(cancel).to_be_focused()
        cancel.press("Enter")
        expect(revoke).to_be_focused()
        expect(uncertain).to_have_count(0)
        require(requests == ["GET", "GET"], "종료 취소가 요청을 전송함")

        hold_revoke_body(page)
        revoke.click()
        with page.expect_response(
            lambda response: response.url == LOGINS and response.request.method == "POST"
        ) as post:
            confirm.click()
        require(post.value.status == 200 and body_parsed(page), "종료 응답 확인 실패")
        expect(page.get_by_role("status").filter(has_text="처리 중입니다.")).to_be_visible()

        toggle.click()
        expect(toggle).to_have_attribute("aria-expanded", "false")
        expect(uncertain).to_be_visible()
        expect(uncertain).to_have_attribute("role", "status")
        expect(uncertain).to_contain_text("종료 결과를 확인할 수 없습니다.")
        expect(uncertain).to_contain_text("다시 조회")
        toggle.click()
        expect(toggle).to_have_attribute("aria-expanded", "true")
        expect(uncertain).to_be_visible()
        expect(uncertain).to_have_attribute("role", "status")
        expect(uncertain).to_contain_text("종료 결과를 확인할 수 없습니다.")
        expect(uncertain).to_contain_text("다시 조회")

        # Drain the fetch and body continuations before checking the reopened panel.
        page.evaluate("""async () => {
            window.reteFixtureLoginOutcome.release();
            await new Promise(resolve => setTimeout(resolve, 0));
        }""")
        expect(uncertain).to_be_visible()
        expect(page.get_by_test_id("my-logins-count")).to_have_count(0)
        expect(confirm).to_have_count(0)
        expect(revoke).to_have_count(0)
        require(requests == ["GET", "GET", "POST"], "재열기 중 자동 요청 발생")

        read_count(page, expect, 0)
        expect(uncertain).to_have_count(0)
        expect(page.get_by_text("개를 종료했습니다.", exact=False)).to_have_count(0)
        for target, expected in ((other, 401), (page, 200)):
            status = target.evaluate("""async url => (await fetch(url, {
                cache: 'no-store', redirect: 'error',
            })).status""", API + "/me")
            require(status == expected, "종료 후 로그인 상태 불일치")
        require(requests == ["GET", "GET", "POST", "GET"], "내 로그인 요청 순서 불일치")
    print("PASS 내 로그인 종료 취소·응답 유실·명시적 재조회", flush=True)
