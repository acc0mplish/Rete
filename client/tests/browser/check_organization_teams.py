"""Exercise the real organization team panel with an injected synthetic transport."""

import argparse
import os
import json
import subprocess

if not __debug__ or "PYTHONOPTIMIZE" in os.environ:
    raise SystemExit("Assertions required. Remove -O/-OO and unset PYTHONOPTIMIZE.")

from playwright.sync_api import expect, sync_playwright

from check_organization_access import BUNDLE, CLIENT, HTML, ORIGIN

def confirm(page, control):
    control.focus()
    control.press("Enter")
    page.get_by_test_id("team-confirm").click()

def check_panel(page, lang):
    get = page.get_by_test_id
    panel, alpha, beta = map(get, ("team-panel", "team-row-alpha", "team-row-beta"))
    choice, assign, alias, edit = map(get, (
        "team-choice-alpha", "team-assign-alpha", "team-alias-alpha", "team-edit-alpha",
    ))
    search, team_filter, reload, status = map(get, (
        "team-search", "team-filter", "team-reload", "team-status",
    ))
    page.evaluate("teamFixture.checkCallbacks()")
    expect(get("organization")).to_be_visible()
    expect(panel).to_have_count(0)
    page.evaluate("teamFixture.mount(true, true)")
    expect(panel).to_have_count(0)
    page.evaluate("teamFixture.mount()")
    expect(alpha).to_be_visible()
    expect(beta).to_be_visible()
    expect(page.locator("html")).to_have_attribute("lang", lang)
    language_copy = panel.inner_text().strip()

    def check_layout():
        fits = panel.evaluate("""element => {
            const rect = element.getBoundingClientRect(), page = document.documentElement;
            const fits = node => node.scrollWidth <= node.clientWidth + 1;
            return fits(page) && fits(element) && rect.left >= -1 && rect.right <= page.clientWidth + 1;
        }""")
        assert fits, f"Team panel overflows in {lang} at {page.viewport_size['width']}px"

    check_layout()
    search.fill("Alpha")
    expect(beta).to_be_hidden()
    expect(alpha).to_be_visible()
    search.fill("")
    team_filter.select_option("blue")
    expect(alpha).to_be_hidden()
    expect(beta).to_be_visible()
    team_filter.select_option("")
    expect(alpha).to_be_visible()
    expect(choice.locator('option[value="blue"]')).to_have_count(0)

    choice.select_option("red")
    assign.press("Enter")
    expect(get("team-confirm")).to_have_count(1)
    page.evaluate("teamFixture.checkIdentity()")
    check_layout()
    get("team-cancel").click()
    expect(get("team-confirm")).to_have_count(0)
    commands = page.evaluate("teamFixture.commands")
    assert commands == []
    choice.select_option("red")
    confirm(page, assign)
    team_filter.select_option("red")
    expect(alpha).to_be_visible()
    team_filter.select_option("")
    choice.select_option("")
    confirm(page, assign)
    team_filter.select_option("red")
    expect(alpha).to_be_hidden()
    team_filter.select_option("")
    expect(choice).to_have_value("")
    alias.fill("Alpha Alias")
    confirm(page, edit)
    expect(alias).to_have_value("Alpha Alias")
    commands = page.evaluate("teamFixture.commands")
    assert commands == [
        {"organizationId": "org-1", "principalId": "admin-1", "scopeRevision": "rev-1",
         "version": f"v{index}", "memberId": "alpha", **change}
        for index, change in enumerate((
            {"action": "assign", "teamId": "red"}, {"action": "assign", "teamId": None},
            {"action": "edit", "alias": "Alpha Alias"},
        ), 1)
    ]
    for can_assign, can_edit in ((False, True), (True, False), (False, False)):
        page.evaluate("flags => teamFixture.permissions(...flags)", [can_assign, can_edit])
        expect(alpha).to_be_visible()
        for field, button, allowed in ((choice, assign, can_assign), (alias, edit, can_edit)):
            if allowed:
                expect(field).to_be_enabled()
            else:
                expect(field.or_(button).and_(page.locator(":enabled"))).to_have_count(0)

    page.evaluate("teamFixture.permissions(true, true)")
    page.evaluate("teamFixture.conflict()")
    choice.select_option("red")
    confirm(page, assign)
    expect(alpha).to_have_count(0)
    expect(beta).to_have_count(0)
    expect(status).to_be_visible()
    reload.click()
    fresh = get("team-row-fresh")
    expect(fresh).to_be_visible()
    page.evaluate("teamFixture.delay()")
    for code in (401, 403):
        page.evaluate("code => teamFixture.fail(code)", code)
        get("team-alias-fresh").fill("Rejected Alias")
        confirm(page, get("team-edit-fresh"))
        page.wait_for_function("teamFixture.pending()")
        page.evaluate("teamFixture.release()")
        expect(reload).to_have_count(0)
        expect(fresh).to_have_count(0)
        expect(get("team-confirm")).to_have_count(0)
        page.evaluate("teamFixture.permissions(true, true)")
        expect(fresh).to_be_visible()
    get("team-alias-fresh").fill("Delayed Alias")
    confirm(page, get("team-edit-fresh"))
    page.wait_for_function("teamFixture.pending()")
    page.evaluate("teamFixture.replace()")
    expect(fresh).to_have_count(0)
    replacement = get("team-row-replacement")
    expect(replacement).to_be_visible()
    page.evaluate("teamFixture.release()")
    expect(fresh).to_have_count(0)
    expect(replacement).to_be_visible()
    expect(get("team-alias-replacement")).to_have_value("")
    check_layout()
    return language_copy

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--chrome", action="store_true", help="use installed Google Chrome")
    args = parser.parse_args()
    bundle = subprocess.run(
        ["node", "--input-type=module", "-e",
         BUNDLE.replace("organization-access.js", "organization-teams.js")],
        cwd=CLIENT, capture_output=True, text=True, check=True, timeout=60,
    )
    files = json.loads(bundle.stdout)
    assert set(files) == {"fixture.js", "fixture.css"}, "Unexpected fixture assets"
    assets = {
        f"{ORIGIN}/?lang=en": ("text/html", HTML),
        f"{ORIGIN}/?lang=ko": ("text/html", HTML),
        f"{ORIGIN}/fixture.js": ("text/javascript", files["fixture.js"]),
        f"{ORIGIN}/fixture.css": ("text/css", files["fixture.css"]),
    }
    blocked = []

    def serve(route):
        resource = assets.get(route.request.url)
        if route.request.method == "GET" and resource:
            mime, body = resource
            route.fulfill(content_type=f"{mime}; charset=utf-8", body=body)
        else:
            blocked.append(route.request.resource_type)
            route.abort()

    def reject_socket(socket):
        blocked.append("websocket")
        socket.close()

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(channel="chrome" if args.chrome else None, args=[
            "--disable-background-networking", "--disable-component-update", "--no-proxy-server",
            "--host-resolver-rules=MAP * ~NOTFOUND",
        ])
        try:
            for width in (320, 1280):
                copies = {}
                for lang, locale in (("ko", "ko-KR"), ("en", "en-US")):
                    context = browser.new_context(
                        viewport={"width": width, "height": 900}, locale=locale,
                        service_workers="block", is_mobile=width == 320, has_touch=width == 320,
                    )
                    errors = []
                    try:
                        context.route("**/*", serve)
                        context.route_web_socket("**/*", reject_socket)
                        page = context.new_page()
                        page.on("pageerror", lambda error: errors.append(type(error).__name__))
                        page.goto(f"{ORIGIN}/?lang={lang}")
                        copies[lang] = check_panel(page, lang)
                        assert not errors, f"Synthetic page errors in {lang} at {width}px: {errors}"
                    finally:
                        context.close()
                assert copies["ko"] != copies["en"], f"Team panel copy did not localize at {width}px"
        finally:
            browser.close()
    assert not blocked, f"Unexpected network request types: {blocked}"
    print("Organization teams verified in KO and EN at 320px and 1280px")

if __name__ == "__main__":
    main()
