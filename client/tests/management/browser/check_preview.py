"""Exercise the static organization console preview in Chromium."""

import argparse
import ipaddress
import re
from pathlib import Path
from urllib.parse import unquote, urlsplit

from playwright.sync_api import Error, expect, sync_playwright


CLIENTS = "#/manage/clients"
ORGANIZATION = "#/manage/organization"
LOGIN = "#/manage/login"
NO_MATCH = "검색결과없음-4048"
MISSING_ID = "browser-check-missing-installation"
NO_ROWS = ("device-row", "open-device")
ASSET_TYPES = {"document", "script", "stylesheet", "image", "font", "media"}


def origin(url):
    parsed = urlsplit(url)
    return parsed.scheme, parsed.hostname, parsed.port or (443 if parsed.scheme == "https" else 80)


def preview_url(value):
    try:
        scheme, host, _ = origin(value)
        parsed = urlsplit(value)
        loopback = host == "localhost" or ipaddress.ip_address(host).is_loopback
        if scheme not in {"http", "https"} or not loopback or "@" in parsed.netloc or parsed.fragment:
            raise ValueError
    except (TypeError, ValueError):
        raise argparse.ArgumentTypeError("해시와 인증 정보가 없는 루프백 HTTP(S) URL이 필요합니다.") from None
    return value


def redact_queries(text):
    return re.sub(r"((?:https?|wss?)://[^\s?]*)\?\S*", r"\1?[redacted]", text, flags=re.I)


def number(count):
    alternatives = {str(count), f"{count:,}"}
    return r"(?<![\d,])(?:" + "|".join(map(re.escape, sorted(alternatives))) + r")(?![\d,])"


class Preview:
    def __init__(self, context, url, output, profile, seconds, settle_ms):
        self.url = url
        self.output = output
        self.profile = profile
        self.wait_ms = seconds * 1000
        self.settle_ms = settle_ms
        self.blocked = []

        # CSP can block resources before Playwright sees a request.
        def report_violation(directive):
            if not isinstance(directive, str) or not re.fullmatch(r"[a-z][a-z0-9-]{0,63}", directive):
                directive = "unknown"
            self.blocked.append(f"CSP {directive}")

        context.expose_function("reportPreviewCspViolation", report_violation)
        context.add_init_script("""
            window.addEventListener("securitypolicyviolation", event => {
                window.reportPreviewCspViolation(event.effectiveDirective || "unknown");
            }, true);
        """)
        context.route("**/*", self.route)
        context.route_web_socket("**/*", self.reject_socket)
        self.page = context.new_page()
        self.page.set_default_timeout(self.wait_ms)

    def route(self, route):
        request = route.request
        path = unquote(urlsplit(request.url).path).lower()
        if (
            origin(request.url) == origin(self.url)
            and request.method in {"GET", "HEAD"}
            and request.resource_type in ASSET_TYPES
            and not any(segment in {"api", "ws", "websocket"} for segment in path.split("/"))
        ):
            # Handle redirects in the route handler so none can bypass the origin check.
            response = route.fetch(max_redirects=0, max_retries=0)
            if 300 <= response.status < 400 and response.status != 304:
                self.blocked.append(f"redirect {redact_queries(request.url)}")
                route.abort()
            else:
                route.fulfill(response=response)
        else:
            self.blocked.append(f"{request.method} {request.resource_type} {redact_queries(request.url)}")
            route.abort()

    def reject_socket(self, socket):
        self.blocked.append(f"WebSocket {redact_queries(socket.url)}")
        socket.close(code=1008, reason="미리보기 네트워크 계약 위반")

    def by(self, name):
        return self.page.get_by_test_id(name)

    def hash(self, fragment):
        self.page.evaluate("(fragment) => { location.hash = fragment; }", fragment)

    def activate(self, control):
        if self.profile == "mobile":
            control.tap()
        else:
            control.click()

    def controls(self):
        if not self.by("session").is_visible():
            self.activate(self.by("scenarios"))
        expect(self.by("session")).to_be_visible(timeout=self.wait_ms)

    def select(self, name, value):
        self.controls()
        self.by(name).select_option(value)

    def check(self, name, value):
        self.controls()
        self.by(name).set_checked(value)

    def hidden(self, *names):
        for name in names:
            expect(self.by(name).first).to_be_hidden(timeout=self.wait_ms)

    def visible(self, name):
        expect(self.by(name)).to_be_visible(timeout=self.wait_ms)

    def badge(self):
        expect(self.page.get_by_text("시험 데이터", exact=True)).to_be_visible(timeout=self.wait_ms)

    def rows(self, count):
        expect(self.by("device-row")).to_have_count(count, timeout=self.wait_ms)

    def tally(self, count, selector="body"):
        expect(self.page.locator(selector)).to_contain_text(re.compile(number(count)), timeout=self.wait_ms)

    def screenshot(self, name):
        self.page.screenshot(path=self.output / f"{self.profile}-{name}.png", full_page=True,
                             animations="disabled")

    def open_first(self, keyboard=False):
        button = self.by("open-device").first
        if keyboard:
            button.focus()
            button.press("Enter")
        else:
            self.activate(button)
        expect(self.page).to_have_url(re.compile(re.escape(CLIENTS) + r"/[^/?#]+$"),
                                     timeout=self.wait_ms)
        device_route = "#" + urlsplit(self.page.url).fragment
        device_id = unquote(device_route.rsplit("/", 1)[-1])
        return button, device_route, device_id

    def detail_id(self, device_id):
        expect(self.by("detail")).to_contain_text(device_id, timeout=self.wait_ms)
        self.badge()

    def no_device(self, device_id):
        expect(self.by("detail").get_by_role("alert")).to_have_text(
            "조회할 수 있는 기기를 찾지 못했습니다.", timeout=self.wait_ms)
        expect(self.by("detail")).not_to_contain_text(device_id, timeout=self.wait_ms)
        self.badge()

    def availability(self, name):
        control = self.by(name)
        if control.count():
            expect(control).to_be_disabled(timeout=self.wait_ms)

    def layout(self):
        expect(self.page.locator("body")).to_be_visible(timeout=self.wait_ms)
        self.page.wait_for_function(
            "() => document.documentElement.scrollWidth <= window.innerWidth + 1",
            timeout=self.wait_ms,
        )

    def access(self):
        _, device_route, device_id = self.open_first()
        self.detail_id(device_id)
        self.select("session", "anonymous")
        self.visible("sign-in")
        self.hidden(*NO_ROWS, "detail", "organization", "nav-clients", "nav-organization")
        expect(self.page).to_have_url(re.compile(re.escape(LOGIN) + "$"))
        self.select("session", "unaffiliated")
        self.hash(CLIENTS)
        self.hidden(*NO_ROWS, "detail", "organization", "nav-clients", "nav-organization")
        self.hash(ORGANIZATION)
        self.hidden("organization", "nav-organization")
        self.select("session", "viewer")
        self.hash(CLIENTS)
        self.rows(50)
        self.visible("nav-clients")
        self.hidden("nav-organization")
        self.hash(device_route)
        self.detail_id(device_id)
        self.hash(ORGANIZATION)
        self.hidden("organization", "nav-organization")
        self.select("session", "admin")
        self.by("nav-organization").click()
        self.visible("organization")
        self.by("nav-clients").click()
        self.rows(50)
        self.screenshot("A1-admin-list")

    def counts_and_detail(self):
        for count in (1212, 1060, 100, 40, 12, 20):
            self.tally(count)
        status = self.by("status-delayed")
        expect(status).to_contain_text(re.compile(number(100)), timeout=self.wait_ms)
        self.activate(status)
        self.rows(50)
        first_page = self.by("device-row").all_inner_texts()
        self.activate(self.by("next"))
        self.rows(50)
        self.page.wait_for_function(
            """previous => JSON.stringify([...document.querySelectorAll('[data-testid="device-row"]')]
                .map(row => row.innerText)) !== JSON.stringify(previous)""",
            arg=first_page, timeout=self.wait_ms,
        )
        self.availability("next")
        expect(status).to_contain_text(re.compile(number(100)), timeout=self.wait_ms)
        self.screenshot("A2-delayed-page-2")
        second_page = self.by("device-row").all_inner_texts()
        opener, route, device_id = self.open_first(keyboard=True)
        self.detail_id(device_id)
        self.activate(self.by("refresh"))
        self.detail_id(device_id)
        self.screenshot("A3-detail")
        self.page.go_back()
        expect(self.page).to_have_url(re.compile(re.escape(CLIENTS) + "$"))
        self.hidden("detail")
        expect(opener).to_be_focused(timeout=self.wait_ms)
        expect(self.by("device-row")).to_have_text(second_page, use_inner_text=True, timeout=self.wait_ms)
        _, reopened, _ = self.open_first()
        if reopened != route:
            raise AssertionError("갱신과 뒤로 가기 후 열린 설치본 ID가 달라졌습니다.")
        self.activate(self.by("close-detail"))
        self.hidden("detail")
        self.activate(self.by("previous"))
        expect(self.by("device-row")).to_have_text(first_page, use_inner_text=True, timeout=self.wait_ms)
        self.activate(status)
        self.tally(1212)

    def failures(self):
        warning = self.page.get_by_role("status").filter(has_text="보고 수집이 지연")
        self.check("outage", True)
        expect(warning).to_be_visible(timeout=self.wait_ms)
        site = warning.get_by_role("listitem").filter(has_text="서울 운영센터")
        expect(site).to_contain_text("마지막 확인", timeout=self.wait_ms)
        expect(site.locator("time")).to_be_visible(timeout=self.wait_ms)
        self.tally(1212)
        self.screenshot("A4-collection-outage")
        self.check("outage", False)
        expect(warning).to_be_hidden(timeout=self.wait_ms)
        self.tally(40)
        self.select("fail", "clients")
        self.visible("retry-list")
        self.screenshot("A4-list-failure")
        self.select("fail", "")
        if self.by("retry-list").is_visible():
            self.by("retry-list").click()
        self.rows(50)
        self.hidden("retry-list")
        self.select("fail", "detail")
        _, _, device_id = self.open_first()
        self.visible("retry-detail")
        self.select("fail", "")
        if self.by("retry-detail").is_visible():
            self.by("retry-detail").click()
        self.detail_id(device_id)
        self.by("close-detail").click()
        self.hidden("detail")
        self.select("fail", "me")
        expect(self.page.get_by_role("alert")).to_contain_text("503 · unavailable", timeout=self.wait_ms)
        self.hidden(*NO_ROWS, "detail", "organization")
        self.select("fail", "")
        self.hash(CLIENTS)
        self.rows(50)

    def search(self):
        field = self.by("search")
        self.rows(50)
        self.layout()
        field.focus()
        cdp = self.page.context.new_cdp_session(self.page)
        try:
            cdp.send("Input.imeSetComposition", {
                "text": "검색", "selectionStart": 2, "selectionEnd": 2,
            })
            expect(field).to_have_value("검색", timeout=self.wait_ms)
            self.page.wait_for_timeout(self.settle_ms)
            self.rows(50)
            cdp.send("Input.insertText", {"text": NO_MATCH})
        finally:
            cdp.detach()
        expect(field).to_have_value(NO_MATCH, timeout=self.wait_ms)
        expect(self.page.get_by_text("조건에 맞는 클라이언트가 없습니다", exact=True)).to_be_visible(
            timeout=self.wait_ms)
        self.rows(0)
        self.layout()
        self.screenshot("A6-ime-no-results")
        field.fill("")
        self.rows(50)
        opener, _, device_id = self.open_first(keyboard=True)
        self.detail_id(device_id)
        self.layout()
        self.screenshot("A6-keyboard-detail")
        self.activate(self.by("close-detail"))
        self.hidden("detail")
        expect(opener).to_be_focused(timeout=self.wait_ms)
        self.layout()
        self.screenshot("A6-return")

    def enable_delay(self):
        self.check("delay", True)
        # Session revalidation pauses list and detail requests until it finishes.
        busy = self.page.get_by_role("status").filter(has_text="갱신 중")
        expect(busy).to_be_visible(timeout=self.wait_ms)
        expect(busy).to_be_hidden(timeout=self.wait_ms)
        self.rows(50)

    def race_and_revoke(self):
        self.enable_delay()
        self.by("search").fill(NO_MATCH)
        expect(self.page.get_by_role("status").filter(has_text="목록을 불러오는 중")).to_be_visible(
            timeout=self.wait_ms)
        self.check("delay", False)
        self.by("search").fill("")
        self.rows(50)
        # Observe beyond the configured response delay after the replacement list is ready.
        self.page.wait_for_timeout(self.settle_ms)
        self.rows(50)
        _, route, device_id = self.open_first()
        self.detail_id(device_id)
        self.activate(self.by("close-detail"))
        self.hidden("detail")
        self.enable_delay()
        self.hash(route)
        expect(self.by("detail").get_by_role("status")).to_contain_text(
            "기기 상세를 불러오는 중", timeout=self.wait_ms)
        self.select("scope", "alternate")
        self.check("delay", False)
        self.hash(CLIENTS)
        self.visible("search")
        self.rows(36)
        self.badge()
        expect(self.page.locator("body")).not_to_contain_text(re.compile(number(1212)), timeout=self.wait_ms)
        self.hash(route)
        self.page.wait_for_timeout(self.settle_ms)
        self.no_device(device_id)
        self.screenshot("A5-revoked-direct-detail")
        self.hash(CLIENTS + "/" + MISSING_ID)
        self.page.wait_for_timeout(self.settle_ms)
        self.no_device(device_id)
        self.select("scope", "primary")
        self.hash(CLIENTS)
        self.rows(50)
        self.badge()
        self.enable_delay()
        self.open_first()
        expect(self.by("detail").get_by_role("status")).to_contain_text(
            "기기 상세를 불러오는 중", timeout=self.wait_ms)
        self.activate(self.by("logout"))
        self.visible("sign-in")
        self.hidden(*NO_ROWS, "detail", "organization")
        self.badge()
        self.page.go_back()
        self.page.wait_for_timeout(self.settle_ms)
        self.visible("sign-in")
        self.hidden(*NO_ROWS, "detail", "organization")
        self.badge()
        self.screenshot("A5-signed-out")

    def run(self):
        try:
            self.page.goto(self.url + CLIENTS, wait_until="load")
            if self.profile == "desktop":
                self.access()
            self.rows(50)
            self.counts_and_detail()
            if self.profile == "desktop":
                self.failures()
            self.search()
            self.race_and_revoke()
        except Exception:
            if not self.page.is_closed():
                try:
                    self.screenshot("failure")
                except Error as screenshot_error:
                    print(redact_queries(f"{self.profile} 실패 화면 저장 오류: {screenshot_error}"))
            raise


def main():
    parser = argparse.ArgumentParser(description="조직 콘솔 미리보기 브라우저 검증")
    parser.add_argument("url", type=preview_url, help="루프백 정적 미리보기 URL")
    parser.add_argument("--output-dir", type=Path, required=True, help="스크린샷 및 검증 기록 경로")
    browser_choice = parser.add_mutually_exclusive_group()
    browser_choice.add_argument("--chrome", action="store_true", help="설치된 Chrome 사용")
    browser_choice.add_argument("--executable-path", type=Path, help="로컬 Chrome 또는 Chromium 실행 파일")
    parser.add_argument("--timeout", type=int, default=10, help="단계별 대기 제한(초)")
    parser.add_argument("--settle-ms", type=int, default=1500, help="조합 입력과 이전 응답 관찰 시간(ms)")
    args = parser.parse_args()
    if args.timeout < 1:
        parser.error("--timeout 값은 1 이상이어야 합니다.")
    if args.settle_ms < 1:
        parser.error("--settle-ms 값은 1 이상이어야 합니다.")
    args.output_dir.mkdir(parents=True, exist_ok=True)
    launch = {"args": [
        "--disable-background-networking", "--disable-component-update", "--no-proxy-server",
        "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost",
    ]}
    if args.chrome:
        launch["channel"] = "chrome"
    if args.executable_path:
        launch["executable_path"] = str(args.executable_path)

    results = []
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(**launch)
        try:
            for profile, width, height in (("desktop", 1440, 900), ("mobile", 390, 844)):
                context = browser.new_context(
                    viewport={"width": width, "height": height}, locale="ko-KR",
                    service_workers="block", is_mobile=profile == "mobile", has_touch=profile == "mobile",
                )
                preview = Preview(context, args.url, args.output_dir, profile, args.timeout, args.settle_ms)
                try:
                    preview.run()
                except Exception as error:
                    results.append(redact_queries(f"{profile} 실패: {error}"))
                else:
                    if not preview.blocked:
                        results.append(f"{profile} 통과")
                finally:
                    context.close()
                    results.extend(f"{profile} 네트워크 차단: {item}" for item in preview.blocked)
        finally:
            browser.close()
    report = "\n".join(results) + "\n"
    (args.output_dir / "result.txt").write_text(report, encoding="utf-8")
    print(report, end="")
    return int(any("실패:" in line or "네트워크 차단:" in line for line in results))


if __name__ == "__main__":
    raise SystemExit(main())
