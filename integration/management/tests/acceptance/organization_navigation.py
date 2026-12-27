#!/usr/bin/env python3
"""Check PRD-85 organization shortcuts on a running setup.py HTTPS/OIDC fixture."""

import argparse
from pathlib import Path

from check import API, api, require, sign_in, spki_pin
from onboarding import read_fixture
from organization import ORGANIZATION
from report_control import VIEWPORT
from retired import ISSUER, ORIGIN


def expect_unobscured(page, locator, *, top_only=False):
    handle = locator.element_handle()
    page.wait_for_function(
        """({element, topOnly}) => {
            const controls = document.querySelector(".rete-ms-controls");
            if (!controls || !element.isConnected) return false;
            const bounds = element.getBoundingClientRect();
            const header = controls.getBoundingClientRect();
            return bounds.top >= Math.max(0, header.bottom) - 1
                && (topOnly ? bounds.top + 1 : bounds.bottom) <= innerHeight + 1
                && bounds.height > 0;
        }""",
        arg={"element": handle, "topOnly": top_only},
    )


def check_width(page, width):
    require(page.evaluate("""width => {
        const root = document.documentElement;
        const nav = document.querySelector('[data-testid="org-jumps"]');
        return innerWidth === width && root.scrollWidth <= root.clientWidth
            && document.body.scrollWidth <= root.clientWidth
            && nav.scrollWidth <= nav.clientWidth;
    }""", width), f"Organization shortcuts overflow at {width}px")


def check_admin(page, expect, width):
    sign_in(page, ORIGIN, "u1")
    session = api(page, "/me")
    require(session["principal"]["role"] == "admin" and session["permissions"]["organization"],
            "Expected an organization administrator")

    url = ORIGIN + ORGANIZATION
    page.get_by_test_id("nav-organization").click()
    expect(page).to_have_url(url)
    jumps = page.get_by_test_id("org-jumps")
    expect(jumps).to_be_visible()
    check_width(page, width)
    toggle = page.get_by_test_id("asset-lookup-toggle")
    draft = page.get_by_test_id("asset-lookup-id")
    history = page.evaluate("history.length")
    requests = []

    def record_request(request):
        if request.url.startswith(ORIGIN + API + "/"):
            requests.append(request.method)

    def verify_location():
        expect(page).to_have_url(url)
        require(page.evaluate("history.length") == history, "Shortcut added a history entry")

    def visit(key, check_panel):
        jump = jumps.get_by_test_id(f"org-jump-{key}")
        target = page.get_by_test_id(f"org-target-{key}")
        target_id = target.get_attribute("id")
        require(bool(target_id), f"Missing shortcut destination ID for {key}")
        expect(jump).to_have_attribute("aria-controls", target_id)
        jump.press("Enter")
        expect(jump).to_have_attribute("aria-current", "location")
        expect(target).to_be_focused()
        back = target.get_by_test_id("org-return")
        expect(back).to_be_visible()
        expect_unobscured(page, target, top_only=True)
        expect_unobscured(page, back)
        verify_location()
        check_panel()

        back.press("Space")
        expect(jump).to_be_focused()
        expect_unobscured(page, jump)
        verify_location()
        check_panel()
        check_width(page, width)

    def check_closed():
        expect(toggle).to_have_attribute("aria-expanded", "false")
        expect(draft).to_have_count(0)

    def check_draft():
        expect(toggle).to_have_attribute("aria-expanded", "true")
        expect(draft).to_be_visible()
        expect(draft).to_have_value("PRD-85-draft")

    expect(toggle).to_have_attribute("aria-expanded", "false")
    page.on("request", record_request)
    try:
        visit("asset", check_closed)
        toggle.press("Enter")
        draft.fill("PRD-85-draft")
        visit("overview", check_draft)
        visit("asset", check_draft)
    finally:
        page.remove_listener("request", record_request)
    require(not requests, "Shortcut sequence triggered a management API request")


def check_viewer(page, expect):
    sign_in(page, ORIGIN, "u2")
    session = api(page, "/me")
    require(session["principal"]["role"] == "viewer" and not session["permissions"]["organization"],
            "Expected a viewer without organization access")
    expect(page.get_by_test_id("nav-organization")).to_have_count(0)
    page.goto(ORIGIN + ORGANIZATION)
    expect(page.get_by_text("접근 권한이 없습니다", exact=True)).to_be_visible()
    expect(page.get_by_test_id("org-jumps")).to_have_count(0)
    expect(page.get_by_test_id("org-return")).to_have_count(0)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True, help="Fresh fixture server.json")
    parser.add_argument("--chrome", action="store_true", help="Use installed Chrome")
    args = parser.parse_args()

    from playwright.sync_api import expect, sync_playwright

    path = args.config
    config = read_fixture(path)
    provider = read_fixture(path.with_name("provider.json"))
    require(config["origin"] == ORIGIN and config["oidc"]["issuer"] == ISSUER
            and provider["issuer"] == ISSUER and provider["redirectUri"] == ORIGIN + "/auth/callback",
            "Expected the local setup.py HTTPS/OIDC fixture")
    pins = ",".join(spki_pin(cert) for cert in (config["tls"]["cert"], provider["cert"]))
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(
            channel="chrome" if args.chrome else "chromium",
            args=[f"--ignore-certificate-errors-spki-list={pins}"],
        )
        try:
            for viewport in (VIEWPORT, {"width": 1440, "height": 900}):
                for account in ("admin", "viewer"):
                    with browser.new_context(viewport=viewport) as context:
                        page = context.new_page()
                        if account == "admin":
                            check_admin(page, expect, viewport["width"])
                        else:
                            check_viewer(page, expect)
        finally:
            browser.close()
    print("PASS PRD-85 keyboard jumps, focus and scroll restoration, panel state, URL and request isolation, "
          "viewer access and responsive layout")


if __name__ == "__main__":
    main()
