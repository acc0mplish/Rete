"""PRD-454: python3 -B web/tests/private_viewer_screen.py BINARY DIST.

Requires installed Chrome, Playwright, OpenCV and NumPy.
"""

import base64
import os
from pathlib import Path
import secrets
import socket
import sys
import tempfile
from urllib.parse import urlsplit

import cv2
import numpy as np
from playwright.sync_api import Error, expect, sync_playwright

from private_entry import ENTRY, LOOPBACK, request, require, server, startup

WAIT_MS = 5_000


def install_routes(context, host, blocked):
    def route_http(route):
        url = urlsplit(route.request.url)
        if (url.scheme, url.netloc) != ("https", host):
            blocked.append("unexpected HTTP origin")
            route.abort()
            return
        # Forward only actual fixture responses, without following redirects.
        response = route.fetch(max_redirects=0, timeout=WAIT_MS)
        try:
            if 300 <= response.status < 400 and response.status != 304:
                blocked.append("unexpected HTTP redirect")
                route.abort()
            else:
                route.fulfill(response=response)
        finally:
            response.dispose()

    def route_socket(route):
        if route.url == f"wss://{host}/ws":
            route.connect_to_server()
        else:
            blocked.append("unexpected WebSocket destination")
            route.close(code=1008, reason="Fixture origin required")

    context.route("**/*", route_http)
    context.route_web_socket("**/*", route_socket)


def open_server_settings(page, origin):
    response = page.goto(origin + "/", wait_until="domcontentloaded")
    require(response is not None and response.status == 200, "console document failed")
    require(page.evaluate("location.origin") == origin, "console origin differs")
    # Settings navigation is available while the reserved relay is offline.
    page.get_by_role("button", name="Settings", exact=True).click()
    nav = page.get_by_role("navigation", name="Settings", exact=True)
    nav.get_by_role("button", name="Server", exact=True).click()
    expect(page.get_by_role("heading", name="Server", exact=True)).to_be_visible()


def exercise(context, origin, enabled):
    calls = []
    blocked = []
    install_routes(context, urlsplit(origin).netloc, blocked)
    context.on("request", lambda req: calls.append(req) if urlsplit(req.url).path == ENTRY else None)
    page = context.new_page()
    page.set_default_timeout(WAIT_MS)
    open_server_settings(page, origin)
    panel = page.get_by_test_id("private-viewer-entry")
    expect(panel).to_have_count(1)
    expect(page.locator(".settings-page > h1.page-title + [data-testid='private-viewer-entry']")).to_have_count(1)
    load = panel.get_by_test_id("private-entry-load")
    expect(load).to_be_enabled()
    displayed = page.get_by_test_id("private-entry-origin")
    qr = page.locator("svg[data-testid='private-entry-qr']")
    expect(displayed).to_have_count(0)
    expect(qr).to_have_count(0)
    require(not calls, "private entry requested before explicit click")

    with page.expect_response(lambda res: urlsplit(res.url).path == ENTRY) as pending:
        load.click()
    response = pending.value
    require(response.url == origin + ENTRY, "private entry request URL differs")
    require(response.request.method == "GET", "private entry request must use GET")
    require(response.headers.get("cache-control") == "no-store", "private entry missing no-store")
    require(response.status == (200 if enabled else 404), "unexpected private entry status")
    if enabled:
        payload = response.json()
        require(isinstance(payload, dict) and set(payload) == {"origin", "rows"},
                "unexpected private entry response fields")
        require(payload["origin"] == origin, "private entry response origin differs")
        code = displayed.locator("code")
        expect(code).to_have_text(origin)
        require(code.text_content() == origin, "displayed private entry origin differs")
        png = qr.screenshot(animations="disabled")
        pixels = cv2.imdecode(np.frombuffer(png, dtype=np.uint8), cv2.IMREAD_GRAYSCALE)
        require(pixels is not None, "could not read QR screenshot")
        decoded, _, _ = cv2.QRCodeDetector().detectAndDecode(pixels)
        require(decoded == origin, "QR screenshot must decode to the exact HTTPS origin")
    else:
        require(response.body() == b"", "disabled private entry returned content")
        require(response.header_value("set-cookie") is None, "disabled private entry issued a cookie")
        expect(panel.get_by_test_id("private-entry-error")).to_contain_text(
            "not configured or available"
        )
        expect(displayed).to_have_count(0)
        expect(qr).to_have_count(0)
    require(len(calls) == 1, "expected one private entry request")
    if blocked:
        raise AssertionError(blocked[0])


def scenario(browser, binary, dist, root, enabled):
    root.mkdir()
    with socket.socket(type=socket.SOCK_DGRAM) as relay, socket.socket() as listener:
        relay.bind((LOOPBACK, 0))
        listener.bind((LOOPBACK, 0))
        port = listener.getsockname()[1]
        listener.close()
        host = f"{LOOPBACK}:{port}"
        origin = f"https://{host}"
        password = secrets.token_hex(24)
        env = dict(
            PATH=os.environ.get("PATH", os.defpath),
            HOME=str(root), TMPDIR=str(root),
            RETE_WEB_ROOT=str(dist),
            RETE_WEB_LISTEN=host,
            RETE_WEB_CERT_NAMES=LOOPBACK,
            RETE_WEB_PASSWORD=password,
            RETE_SERVER=f"{LOOPBACK}:{relay.getsockname()[1]}",
            RETE_SERVER_FP="ab" * 32,
        )
        if enabled:
            env["RETE_WEB_PRIVATE_ORIGIN"] = origin
        with server(binary, root, env) as process:
            startup(process, port, "private viewer fixture")
            basic = base64.b64encode(f"fixture:{password}".encode("ascii")).decode("ascii")
            headers, _ = request(port, host, "fixture Basic login", 200,
                                 headers=(("Authorization", f"Basic {basic}"),))
            cookies = headers.get_all("Set-Cookie", [])
            require(len(cookies) == 1, "expected one fixture session cookie")
            name, _, value = cookies[0].split(";", 1)[0].partition("=")
            require(name == "rete_auth" and value, "missing fixture session cookie")
            context = browser.new_context(
                locale="en-US", ignore_https_errors=True, service_workers="block",
                viewport={"width": 1000, "height": 800}, device_scale_factor=2,
            )
            try:
                context.add_cookies([dict(name=name, value=value, url=origin + "/",
                                          secure=True, httpOnly=True, sameSite="Strict")])
                exercise(context, origin, enabled)
            finally:
                context.close()


def main(binary, dist):
    require(binary.is_file() and os.access(binary, os.X_OK), "expected an executable BINARY")
    require((dist / "index.html").is_file(), "expected a built DIST with index.html")
    with tempfile.TemporaryDirectory(prefix="rete-private-viewer-screen-") as directory:
        root = Path(directory)
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(
                channel="chrome", headless=True, timeout=WAIT_MS,
                env=dict(PATH=os.environ.get("PATH", os.defpath), HOME=directory,
                         USERPROFILE=directory, TMPDIR=directory),
                args=["--disable-background-networking", "--disable-component-update",
                      "--disable-sync", "--no-proxy-server",
                      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
                      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
            )
            try:
                for label, enabled in (("enabled", True), ("disabled", False)):
                    try:
                        scenario(browser, binary, dist, root / label, enabled)
                    except AssertionError as error:
                        # Playwright assertions may embed response or DOM text.
                        detail = str(error) if type(error) is AssertionError else ""
                        if detail.startswith(("Locator expected", "Page expected")):
                            detail = "browser expectation failed"
                        raise SystemExit(f"{label}: {detail or 'assertion failed'}") from None
                    except Error as error:
                        raise SystemExit(f"{label}: browser operation failed ({type(error).__name__})") from None
            finally:
                browser.close()


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    try:
        main(*(Path(argument).resolve(strict=True) for argument in sys.argv[1:]))
    except AssertionError as error:
        sys.exit(str(error))
    except Exception as error:
        sys.exit(f"fixture failed ({type(error).__name__})")
    print("PASS: private viewer settings, on-demand HTTPS entry, rendered QR and disabled gate")
