#!/usr/bin/env python3
"""Check team share confirmation and revocation on the isolated setup.py fixture."""

import argparse
import json
from pathlib import Path
import tempfile
from urllib.parse import urlsplit

from check import API, api, require, sign_in, spki_pin


ORIGIN = "https://console.localhost:9443"
ISSUER = "https://localhost:9445"
ALLOWED_ORIGINS = {("https", "console.localhost:9443"), ("https", "localhost:9445")}
TEAM = {"id": "west", "label": "서울 운영팀", "memberIds": ["m2"]}
VIEWPORTS = ((320, 100), (640, 200), (390, 100), (1280, 100))


def fixture_pins(path):
    require(path.is_absolute() and path.name == "server.json", "Use an absolute server.json path")
    directory = path.parent.resolve(strict=True)
    temp_roots = {Path(tempfile.gettempdir()).resolve(), Path("/tmp").resolve()}
    require(any(root in directory.parents for root in temp_roots), "Fixture must be in a temporary directory")
    for name in (".rete-layout-fixture", "server.json", "provider.json"):
        entry = directory / name
        require(entry.is_file() and not entry.is_symlink(), f"Missing fixture file: {name}")

    server = json.loads((directory / "server.json").read_text(encoding="utf-8"))
    provider = json.loads((directory / "provider.json").read_text(encoding="utf-8"))
    require(
        server["origin"] == ORIGIN
        and server["oidc"]["issuer"] == provider["issuer"] == ISSUER
        and provider["redirectUri"] == ORIGIN + "/auth/callback",
        "Unexpected fixture origins",
    )
    require(server.get("memberTeams") == [TEAM], "Unexpected fixture team catalog")
    require(
        any(
            (member["subject"], member["id"], member["role"], member["issuer"])
            == ("u1", "m1", "admin", ISSUER)
            for member in server["members"]
        ),
        "Missing fixture administrator",
    )
    require(Path(server["db"]).resolve().parent == directory, "Database must be inside the fixture")

    pins = []
    for configured, name in ((server["tls"]["cert"], "server.pem"), (provider["cert"], "provider.pem")):
        cert = directory / name
        require(
            Path(configured).resolve() == cert and cert.is_file() and not cert.is_symlink(),
            "Unexpected fixture certificate",
        )
        pins.append(spki_pin(str(cert)))
    return ",".join(pins)


def check_layout(locator, label, expect):
    expect(locator).to_be_visible()
    locator.scroll_into_view_if_needed()
    failure = locator.evaluate("""element => {
        const root = document.documentElement;
        const tolerance = 1;
        if (root.scrollWidth > root.clientWidth + tolerance || Math.abs(window.scrollX) > tolerance) {
            return "document scrolls horizontally";
        }

        const bounds = element.getBoundingClientRect();
        if (bounds.left < -tolerance || bounds.right > root.clientWidth + tolerance) {
            return "element extends beyond viewport";
        }
        if (element.scrollWidth > element.clientWidth + tolerance ||
            element.scrollHeight > element.clientHeight + tolerance) {
            return "element content overflows";
        }

        const range = document.createRange();
        range.selectNodeContents(element);
        const textRects = [...range.getClientRects()].filter(rect => rect.width && rect.height);
        if (!textRects.length) return "no rendered text";
        for (const rect of textRects) {
            if (rect.left < bounds.left - tolerance || rect.right > bounds.right + tolerance ||
                rect.top < bounds.top - tolerance || rect.bottom > bounds.bottom + tolerance) {
                return "text extends beyond element";
            }
        }

        for (let parent = element.parentElement; parent && parent !== root; parent = parent.parentElement) {
            const style = getComputedStyle(parent);
            const box = parent.getBoundingClientRect();
            const zoom = parent.currentCSSZoom;
            const left = box.left + parent.clientLeft * zoom;
            const top = box.top + parent.clientTop * zoom;
            const right = left + parent.clientWidth * zoom;
            const bottom = top + parent.clientHeight * zoom;
            if (style.overflowX !== "visible" &&
                (bounds.left < left - tolerance || bounds.right > right + tolerance)) {
                return "ancestor clips element horizontally";
            }
            if (["clip", "hidden"].includes(style.overflowY) &&
                (bounds.top < top - tolerance || bounds.bottom > bottom + tolerance)) {
                return "ancestor clips element vertically";
            }
        }
        return null;
    }""")
    require(failure is None, f"{label}: {failure}")


def is_team_post(request):
    if request.method != "POST":
        return False
    actual = urlsplit(request.url)
    expected = urlsplit(ORIGIN + API + "/team-book")
    return (
        actual.scheme == expected.scheme
        and actual.netloc == expected.netloc
        and actual.path == expected.path
    )


def confirm_change(page, button, action):
    with page.expect_response(lambda response: is_team_post(response.request)) as result:
        button.click()
    require(result.value.status == 200, f"{action} POST failed")


def check_flow(page, zoom, expect):
    sign_in(page, ORIGIN, "u1")
    session = api(page, "/me")
    require(session["principal"]["role"] == "admin", "Fixture administrator required")
    page.evaluate("zoom => { document.documentElement.style.zoom = zoom + '%'; }", zoom)

    detail = page.get_by_role("dialog", name="클라이언트 상세")
    device = page.get_by_test_id("device-row").filter(has_text="Office-One")
    device.get_by_test_id("open-device").click()
    expect(detail.get_by_role("heading", name="Office-One", exact=True)).to_be_visible()
    toggle = detail.get_by_test_id("team-book-toggle")
    expect(toggle).to_be_visible()
    toggle.click()
    team = detail.get_by_test_id("team-book-team")
    expect(team).to_be_visible()
    rows = detail.get_by_test_id("team-book-row")
    expect(rows).to_have_count(0)

    confirmation = detail.get_by_role("group", name="팀 공유 변경 확인")
    message = confirmation.locator("p")
    confirm = confirmation.get_by_test_id("team-book-confirm")
    cancel = confirmation.get_by_role("button", name="취소", exact=True)
    target = "팀 서울 운영팀 (west), 기기 pc1 · 세대 1 · 사업장 s1"

    team.select_option("west")
    share = detail.get_by_test_id("team-book-share")
    check_layout(share, "공유", expect)
    share.click()
    expect(message).to_have_text(target + " 공유를 진행할까요?")
    expect(confirm).to_have_text("공유 확인")
    check_layout(message, "공유 확인 문구", expect)
    check_layout(confirm, "공유 확인", expect)
    check_layout(cancel, "공유 취소", expect)
    confirm_change(page, confirm, "share")

    expect(rows).to_have_count(1)
    expect(rows).to_contain_text("서울 운영팀 (west)")
    revoke = rows.get_by_test_id("team-book-revoke")
    check_layout(revoke, "회수", expect)
    revoke.click()
    expect(message).to_have_text(target + " 공유를 회수할까요?")
    expect(confirm).to_have_text("회수 확인")
    check_layout(message, "회수 확인 문구", expect)
    check_layout(confirm, "회수 확인", expect)
    check_layout(cancel, "회수 취소", expect)

    posts = []

    def observe_post(request):
        if is_team_post(request):
            posts.append(True)

    page.on("request", observe_post)
    cancel.click()
    expect(confirmation).to_be_hidden()
    expect(rows).to_have_count(1)
    shared = api(page, "/team-book", revision=session["scopeRevision"])
    require(len(shared["items"]) == 1, "Cancel must preserve the fixture share")
    require(not posts, "Cancel sent a team book POST")

    revoke.click()
    expect(confirm).to_have_text("회수 확인")
    require(not posts, "Opening the revoke confirmation sent a POST")
    confirm_change(page, confirm, "revoke")
    expect(confirmation).to_be_hidden()
    expect(rows).to_have_count(0)
    expect(team).to_have_value("")
    expect(share).to_be_disabled()
    team.select_option("west")
    expect(share).to_be_enabled()
    require(
        api(page, "/team-book", revision=session["scopeRevision"])["items"] == [],
        "Revoked share still exists on the server",
    )
    require(len(posts) == 1, "Expected exactly one revoke POST")


def run(pins):
    from playwright.sync_api import expect, sync_playwright

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(
            channel="chrome",
            args=[
                f"--ignore-certificate-errors-spki-list={pins}",
                "--no-proxy-server",
                "--host-resolver-rules=MAP console.localhost 127.0.0.1, MAP localhost 127.0.0.1, MAP * ~NOTFOUND",
            ],
        )
        try:
            for width, zoom in VIEWPORTS:
                check_viewport(browser, width, zoom, expect)
        finally:
            browser.close()


def check_viewport(browser, width, zoom, expect):
    from playwright.sync_api import Error

    context = browser.new_context(viewport={"width": width, "height": 900}, service_workers="block")
    blocked = []

    def allowed(url):
        parsed = urlsplit(url)
        return (parsed.scheme, parsed.netloc) in ALLOWED_ORIGINS

    def check_hop(event):
        # Chrome pauses each redirect hop before sending it. Keep TLS pinning,
        # OIDC redirects and Set-Cookie processing in the browser.
        request_id = event["requestId"]
        if allowed(event["request"]["url"]):
            session.send("Fetch.continueRequest", {"requestId": request_id})
        else:
            blocked.append(True)
            session.send("Fetch.failRequest", {"requestId": request_id, "errorReason": "BlockedByClient"})

    def guarded_frame_only(route):
        # Playwright routes only the first hop. Reject requests from targets
        # outside the main frame covered by the CDP session, including popups.
        try:
            guarded = route.request.frame == page.main_frame
        except Error:
            guarded = False
        if guarded and allowed(route.request.url):
            route.continue_()
        else:
            blocked.append(True)
            route.abort()

    try:
        context.route_web_socket("**/*", lambda socket: socket.close())
        page = context.new_page()
        session = context.new_cdp_session(page)
        session.on("Fetch.requestPaused", check_hop)
        session.send("Fetch.enable", {"patterns": [{"urlPattern": "*", "requestStage": "Request"}]})
        context.route("**/*", guarded_frame_only)
        check_flow(page, zoom, expect)
        require(not blocked, "Browser attempted to access a nonfixture origin")
        print(f"PASS {width}px / CSS zoom {zoom}%", flush=True)
    except Exception as error:
        # Playwright errors may contain callback URLs. Only report fixed diagnostics.
        if type(error) is RuntimeError:
            raise SystemExit(f"FAIL {width}px / CSS zoom {zoom}%: {error}") from None
        raise SystemExit(f"FAIL {width}px / CSS zoom {zoom}%: browser assertion or action failed") from None
    finally:
        context.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("server", metavar="/absolute/path/server.json", type=Path)
    args = parser.parse_args()
    try:
        run(fixture_pins(args.server))
    except Exception:
        raise SystemExit("FAIL fixture validation or Chrome setup") from None


if __name__ == "__main__":
    main()
