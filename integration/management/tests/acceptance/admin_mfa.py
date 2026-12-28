#!/usr/bin/env python3
"""합성 OIDC를 사용하는 로컬 관리자 MFA 수용 검사."""

import argparse
import json
from pathlib import Path
from urllib.parse import urlsplit

from check import api, require, sign_in, spki_pin


SESSION_COOKIE = "__Host-rete-session"


def check_no_session(page, origin):
    require(
        all(cookie["name"] != SESSION_COOKIE for cookie in page.context.cookies(origin)),
        "거부된 로그인에 세션 쿠키가 남음",
    )
    page.goto(origin)
    api(page, "/me", 401)


def deny_admin(page, origin):
    page.goto(origin)
    api(page, "/me", 401)
    page.get_by_test_id("sign-in").click()
    with page.expect_response(
        lambda response: response.url.startswith(origin + "/auth/callback?")
    ) as result:
        page.locator('button[data-subject="u1"]').click()
    callback = result.value
    require(callback.status == 403, f"u1 콜백 HTTP {callback.status} (기대값 403)")
    require(
        all(
            not cookie.startswith(SESSION_COOKIE + "=")
            for cookie in callback.header_values("set-cookie")
        ),
        "관리자 거부 콜백이 세션 쿠키를 설정함",
    )
    check_no_session(page, origin)


def check_account(browser, origin, subject, expected_role):
    context = browser.new_context()
    try:
        page = context.new_page()
        if subject == "u1" and expected_role is None:
            deny_admin(page, origin)
        else:
            sign_in(page, origin, subject)
            if expected_role is None:
                check_no_session(page, origin)
            else:
                session = api(page, "/me")
                require(session["principal"]["role"] == expected_role, "로그인 역할 불일치")
    finally:
        context.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True, help="절대 server.json 경로")
    parser.add_argument("--expect-admin", choices=("allow", "deny"), required=True)
    parser.add_argument("--chrome", action="store_true", help="설치된 Chrome 사용")
    args = parser.parse_args()
    if not args.config.is_absolute():
        parser.error("--config에는 절대 경로가 필요합니다.")

    stage = "로컬 설정 및 인증서"
    try:
        config = json.loads(args.config.read_text(encoding="utf-8"))
        provider = json.loads(args.config.with_name("provider.json").read_text(encoding="utf-8"))
        origin = config["origin"]
        target = urlsplit(origin)
        require(
            target.scheme == "https"
            and target.hostname == "console.localhost"
            and target.username is None
            and origin == f"https://{target.netloc}",
            "로컬 콘솔 HTTPS origin 필요",
        )
        require(config["oidc"]["requireAdminMfa"] is True, "관리자 MFA 정책 활성화 필요")
        pins = ",".join(spki_pin(cert) for cert in (config["tls"]["cert"], provider["cert"]))

        stage = "브라우저 시작"
        from playwright.sync_api import sync_playwright

        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(
                channel="chrome" if args.chrome else "chromium",
                args=[f"--ignore-certificate-errors-spki-list={pins}"],
            )
            try:
                stage = f"u1 관리자 {args.expect_admin}"
                check_account(browser, origin, "u1", "admin" if args.expect_admin == "allow" else None)
                print(f"PASS {stage}", flush=True)
                stage = "u2 조회자 허용"
                check_account(browser, origin, "u2", "viewer")
                print(f"PASS {stage}", flush=True)
                stage = "미가입 계정 차단"
                check_account(browser, origin, "outsider", None)
                print(f"PASS {stage}", flush=True)
            finally:
                browser.close()
    except Exception:
        print(f"FAIL {stage}", flush=True)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
