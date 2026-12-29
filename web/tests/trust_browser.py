"""Run with python3 -B web/tests/trust_browser.py BINARY BUILT_CLIENT_DIR."""

import base64
import os
from pathlib import Path
import secrets
import socket
import sys
import tempfile
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

from private_origin import LOOPBACK, TIMEOUT, request, require, server, startup


WAIT_MS = TIMEOUT * 1000


def install_routes(context, host):
    def route_http(route):
        url = urlsplit(route.request.url)
        if (url.scheme, url.netloc) != ("https", host):
            route.abort()
            return
        response = route.fetch(max_redirects=0, timeout=WAIT_MS)
        if 300 <= response.status < 400 and response.status != 304:
            route.abort()
        else:
            route.fulfill(response=response)

    def route_socket(route):
        url = urlsplit(route.url)
        if (url.scheme, url.netloc, url.path) == ("wss", host, "/ws"):
            route.connect_to_server()
        else:
            route.close(code=1008, reason="Fixture origin required")

    context.route("**/*", route_http)
    context.route_web_socket("**/*", route_socket)


def open_server_settings(page):
    page.get_by_role("button", name="설정", exact=True).click()
    navigation = page.get_by_role("navigation", name="설정", exact=True)
    navigation.get_by_role("button", name="서버", exact=True).click()
    expect(page.get_by_role("heading", name="서버", exact=True)).to_be_visible()
    expect(page.locator("html")).to_have_attribute("lang", "ko")
    require(page.evaluate("window.innerWidth") == 320, "expected a 320px viewport")


def check_trust_rows(page, relay_status):
    def section(title):
        heading = page.get_by_role("heading", name=title, exact=True)
        return page.locator("section.group").filter(has=heading)

    relay = section("릴레이 신뢰")
    organization = section("조직 신뢰")
    for group, title, description in (
        (relay, "릴레이 인증서 지문", relay_status),
        (organization, "조직 공개 핀", "설정되지 않음"),
        (organization, "조직 관리자 인증서", "설정되지 않음"),
        (
            organization,
            "조직 등록 차단됨",
            "관리자 인증서가 검증되지 않아 수동 및 자동 등록이 차단됩니다.",
        ),
    ):
        row = group.locator(".row").filter(has=page.get_by_text(title, exact=True))
        expect(row.get_by_text(description, exact=True)).to_be_visible()


def exercise(browser, port, password, relay_status):
    host = f"{LOOPBACK}:{port}"
    origin = f"https://{host}"
    basic = base64.b64encode(f"fixture:{password}".encode("ascii")).decode("ascii")
    headers, _ = request(
        port, host, "fixture session", 200, headers=(("Authorization", f"Basic {basic}"),)
    )
    cookies = headers.get_all("Set-Cookie", [])
    require(len(cookies) == 1, "expected one fixture session cookie")
    pair, *attributes = cookies[0].split(";")
    name, _, value = pair.partition("=")
    require(name == "rete_auth" and value, "missing fixture session cookie")
    require("Secure" in [part.strip() for part in attributes], "expected a secure cookie")

    context = browser.new_context(
        viewport={"width": 320, "height": 800},
        locale="ko-KR",
        ignore_https_errors=True,
        service_workers="block",
    )
    try:
        install_routes(context, host)
        context.add_cookies(
            [
                {
                    "name": name,
                    "value": value,
                    "url": origin + "/",
                    "secure": True,
                    "httpOnly": True,
                    "sameSite": "Strict",
                }
            ]
        )
        page = context.new_page()
        page.set_default_timeout(WAIT_MS)
        page.goto(origin)
        open_server_settings(page)
        check_trust_rows(page, relay_status)
        page.reload()
        open_server_settings(page)
        check_trust_rows(page, relay_status)
    finally:
        context.close()


def scenario(browser, binary, client, root, *, remembered):
    settings = root / "settings"
    settings.mkdir(parents=True)
    trust_dir = root / "relay-trust"
    trust_dir.mkdir()
    trust_file = trust_dir / "server-trust.txt"
    with socket.socket(type=socket.SOCK_DGRAM) as relay, socket.socket() as listener:
        # Reserve the relay address without running a relay or serving a certificate.
        relay.bind((LOOPBACK, 0))
        relay_address = f"{LOOPBACK}:{relay.getsockname()[1]}"
        listener.bind((LOOPBACK, 0))
        port = listener.getsockname()[1]
        listener.close()

        if remembered:
            trust_file.write_text(f"{relay_address} {'ab' * 32}\n", encoding="ascii")
        relay_status = (
            "첫 연결에서 기억한 지문" if remembered else "첫 연결에서 확인된 지문 없음"
        )
        host = f"{LOOPBACK}:{port}"
        password = secrets.token_hex(24)
        env = {
            key: value
            for key, value in os.environ.items()
            if not key.upper().startswith("RETE_")
        }
        env.update(
            RETE_WEB_ROOT=str(client),
            RETE_WEB_LISTEN=host,
            RETE_WEB_PRIVATE_ORIGIN=f"https://{host}",
            RETE_WEB_PASSWORD=password,
            RETE_SERVER=relay_address,
            RETE_SERVER_TRUST=str(trust_file),
        )
        with server(binary, settings, env) as process:
            startup(process, port, "private browser fixture")
            exercise(browser, port, password, relay_status)


def main(binary, client):
    require((client / "index.html").is_file(), "expected a built client directory")
    with tempfile.TemporaryDirectory(prefix="rete-trust-browser-") as directory:
        root = Path(directory)
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(
                channel="chrome",
                args=[
                    "--disable-background-networking",
                    "--disable-component-update",
                    "--no-proxy-server",
                    "--host-resolver-rules=MAP * ~NOTFOUND",
                    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
                ],
            )
            try:
                for label, remembered in (("unobserved", False), ("preseeded", True)):
                    try:
                        scenario(browser, binary, client, root / label, remembered=remembered)
                    except Exception as error:
                        raise SystemExit(f"{label}: fixture failed ({type(error).__name__})") from None
            finally:
                browser.close()


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    try:
        main(*(Path(argument).resolve(strict=True) for argument in sys.argv[1:]))
    except Exception as error:
        raise SystemExit(f"fixture failed ({type(error).__name__})") from None
