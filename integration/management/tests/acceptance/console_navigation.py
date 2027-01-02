#!/usr/bin/env python3
"""Check console shell navigation, room states and keyboard/accessibility flows on an HTTPS/OIDC fixture."""

import argparse, json, re, tempfile
from pathlib import Path
from check import DEVICES, api, require, sign_in, spki_pin

FLEET = "#/console/devices"
MONITORING = "#/console/monitoring"
ROOMS = "#/console/rooms"
SETTINGS = "#/console/settings"
TEAMS = "#/console/teams"
CLIENTS = "#/manage/clients"
ORGANIZATION = "#/manage/organization"
ROOMS_API = "**/api/management/rooms"
MONITORING_APIS = (
    "**/api/management/incident-deliveries",
    "**/api/management/software-live",
)
FORBIDDEN = re.compile(r"^(접근 권한이 없습니다|Access denied)$")
MONITORING_DENIED = {
    "ko": "접근 권한이 없거나 세션이 만료되어 결과를 표시하지 않습니다.",
    "en": "Access is denied or the session has expired, so results are hidden.",
}


def fleet(page):
    return page.locator(".rc-fleet")


def action_button(page, index):
    actions = page.locator(".rc-header .rc-actions")
    return actions.locator("button.rc-icon-btn").nth(index)


def ensure_english(page, expect):
    lang = action_button(page, 1)
    expect(lang).to_be_visible()
    if lang.get_attribute("title") == "English":
        lang.click()
        expect(lang).to_have_attribute("title", "한국어")
    expect(lang).to_have_attribute("title", "한국어")
    expect(lang).to_have_accessible_name("Switch to Korean")


def click_nav(page, expect, origin, href):
    link = page.locator(f'.rc-sidebar a[href="{href}"]').first
    expect(link).to_be_visible()
    link.click()
    expect(page).to_have_url(origin + "/" + href)
    expect(page.locator(".rc-shell")).to_be_visible()


def check_toggles(page, expect):
    actions = page.locator(".rc-header .rc-actions")
    expect(actions).to_be_visible()
    lang = actions.locator("button.rc-icon-btn").nth(1)
    theme = actions.locator("button.rc-icon-btn").nth(2)
    heading = fleet(page).locator("h1")
    expect(fleet(page)).to_be_visible()
    expect(heading).to_be_visible()

    before_title = lang.get_attribute("title")
    require(before_title in {"English", "한국어"}, "language toggle target label missing")
    language_label = lang.get_attribute("aria-label")
    require(language_label in {"Switch to Korean", "영어로 전환"}, "language toggle accessible name missing")
    expect(lang).to_have_accessible_name(language_label)
    heading_before = heading.inner_text()
    require(heading_before in {"Devices", "장치"}, "device heading missing")
    lang.click()
    after_title = "한국어" if before_title == "English" else "English"
    expect(lang).to_have_attribute("title", after_title)
    after_label = "Switch to Korean" if after_title == "한국어" else "영어로 전환"
    expect(lang).to_have_accessible_name(after_label)
    expect(heading).to_have_text("Devices" if heading_before == "장치" else "장치")
    ensure_english(page, expect)
    expect(heading).to_have_text("Devices")

    portal = page.locator(".rete-portal")
    before_theme = portal.get_attribute("data-rete-theme")
    require(before_theme in {"light", "dark"}, "portal theme attribute missing")
    theme_label = theme.get_attribute("aria-label")
    theme_names = re.compile(r"^(Switch to (light|dark) theme|(라이트|다크) 테마로 전환)$")
    require(theme_label and theme_names.match(theme_label), "theme toggle accessible name missing")
    expect(theme).to_have_accessible_name(theme_label)
    theme.click()
    after_theme = "light" if before_theme == "dark" else "dark"
    expect(portal).to_have_attribute("data-rete-theme", after_theme)
    new_theme_label = theme.get_attribute("aria-label")
    require(new_theme_label and new_theme_label != theme_label and theme_names.match(new_theme_label),
            "theme toggle label did not update accessibly")
    expect(theme).to_have_accessible_name(new_theme_label)
    theme.click()
    expect(portal).to_have_attribute("data-rete-theme", before_theme)


def check_search(page, expect, origin):
    page.goto(origin + "/" + SETTINGS)
    expect(page.get_by_test_id("console-settings")).to_be_visible()
    page.keyboard.press("Control+k")
    expect(page).to_have_url(origin + "/" + FLEET)
    search = page.get_by_test_id("fleet-search-input")
    expect(search).to_be_visible()
    expect(search).to_be_focused()
    expect(search).to_have_accessible_name("Search name, alias, group, owner, version, tags")
    search.fill("Office")
    search.press("Enter")
    search.press("Escape")
    expect(page.get_by_test_id("fleet-search-input")).to_have_count(0)
    expect(page.get_by_test_id("fleet-search-toggle")).to_be_focused()
    expect(page.get_by_test_id("fleet-search-toggle")).to_have_accessible_name("Search")


def check_organization_and_clients(page, expect, origin):
    click_nav(page, expect, origin, ORGANIZATION)
    expect(page.get_by_test_id("organization")).to_be_visible()
    expect(page.locator(".rc-sidebar")).to_be_visible()
    expect(page.get_by_test_id("org-jumps")).to_be_visible()

    registration = page.get_by_test_id("org-jump-onboarding")
    expect(registration).to_be_visible()
    registration.click()
    expect(page.get_by_test_id("org-return")).to_be_visible()
    page.get_by_test_id("org-return").click()
    expect(page.get_by_test_id("org-return")).to_have_count(0)

    diagnostics = page.get_by_test_id("org-jump-review")
    expect(diagnostics).to_be_visible()
    diagnostics.click()
    expect(page.get_by_test_id("org-return")).to_be_visible()
    page.get_by_test_id("org-return").click()
    expect(page.get_by_test_id("org-return")).to_have_count(0)

    deployment = page.get_by_test_id("trust-rollout-toggle")
    expect(deployment).to_be_visible()
    deployment.click()
    expect(page.get_by_test_id("trust-rollout")).to_be_visible()

    click_nav(page, expect, origin, CLIENTS)
    legacy = page.locator(".rc-route-host__body .rete-ms-main")
    expect(legacy).to_be_visible()
    expect(page.get_by_test_id("device-row")).to_have_count(2)
    for name in DEVICES.values():
        expect(page.locator(".rc-route-host__body").get_by_text(name, exact=True).first).to_be_visible()

    click_nav(page, expect, origin, FLEET)
    expect(fleet(page)).to_be_visible()
    expect(legacy).to_have_count(0)


def check_rooms(page, expect, origin):
    state = {"status": 200, "calls": 0}

    def handler(route):
        if route.request.method != "POST":
            route.continue_()
            return
        state["calls"] += 1
        if state["status"] != 200:
            route.fulfill(status=state["status"], content_type="application/json",
                          body=json.dumps({"code": "not-found"}))
            return
        route.fulfill(status=200, content_type="application/json",
                      body=json.dumps({"rooms": [], "canHost": True}))

    page.route(ROOMS_API, handler)
    try:
        click_nav(page, expect, origin, ROOMS)
        expect(page.get_by_test_id("live-rooms")).to_be_visible()
        expect(page.get_by_role("heading", name="Live collaboration rooms")).to_be_visible()
        expect(page.get_by_test_id("room-title")).to_be_visible()
        expect(page.get_by_test_id("room-join-code")).to_be_visible()
        expect(page.get_by_test_id("room-loading")).to_have_count(0)
        expect(page.get_by_test_id("room-error")).to_have_count(0)

        state["status"] = 404
        click_nav(page, expect, origin, FLEET)
        expect(fleet(page)).to_be_visible()
        click_nav(page, expect, origin, ROOMS)
        error = page.get_by_test_id("room-error")
        expect(error).to_be_visible()
        expect(error).to_have_attribute("role", "alert")
        expect(error).to_have_text("The room or invite code could not be found.")
        expect(page.get_by_test_id("room-loading")).to_have_count(0)
        expect(page.get_by_test_id("room-title")).to_have_count(0)
        retry = page.get_by_test_id("room-retry")
        expect(retry).to_be_visible()
        expect(retry).to_have_accessible_name("Retry")

        state["status"] = 200
        calls_before = state["calls"]
        with page.expect_response(
            lambda response: response.request.method == "POST"
            and response.url.split("?", 1)[0].endswith("/api/management/rooms")
        ) as checked:
            retry.click()
        require(checked.value.status == 200, "room retry did not receive a fresh list response")
        require(state["calls"] > calls_before, "room retry did not request the room list")
        expect(page.get_by_test_id("room-title")).to_be_visible()
        expect(page.get_by_test_id("room-error")).to_have_count(0)
        expect(page.get_by_test_id("room-loading")).to_have_count(0)
    finally:
        page.unroute(ROOMS_API, handler)


def check_monitoring(page, expect, origin):
    def denied(route):
        if route.request.method != "GET":
            route.continue_()
            return
        route.fulfill(status=403, content_type="application/json",
                      body=json.dumps({"code": "forbidden"}))

    for pattern in MONITORING_APIS:
        page.route(pattern, denied)
    try:
        page.goto(origin + "/" + MONITORING)
        expect(page.locator('.rc-page[data-route="monitoring"]')).to_be_visible()
        expect(page.locator(".rm-monitoring")).to_be_visible()
        expect(page.get_by_test_id("console-forbidden")).to_have_count(0)
        lang = page.evaluate("document.documentElement.lang").split("-", 1)[0].lower()
        require(lang in MONITORING_DENIED, "monitoring document language is not supported")
        denied_text = MONITORING_DENIED[lang]
        for panel_id in ("live-incidents", "live-software"):
            panel = page.get_by_test_id(panel_id)
            expect(panel).to_be_visible()
            expect(panel.get_by_role("status")).to_have_text(denied_text)
    finally:
        for pattern in MONITORING_APIS:
            page.unroute(pattern, denied)


def check_admin_direct(page, expect, origin):
    for href, selector in (
        (TEAMS, '[data-testid="team-directory"]'),
        (ORGANIZATION, '[data-testid="organization"]'),
    ):
        page.goto(origin + "/" + href)
        expect(page.locator(selector).first).to_be_visible()
        expect(page.get_by_test_id("console-forbidden")).to_have_count(0)


def check_narrow_detail(page, expect, origin):
    page.set_viewport_size({"width": 390, "height": 720})
    page.goto(origin + "/" + FLEET)
    panel = fleet(page)
    expect(panel).to_be_visible()
    expect(page.locator(".rc-fleet.is-narrow")).to_be_visible()
    page.get_by_test_id("fleet-tab-all").click()
    row = panel.locator('button[data-device-id="pc2"]').first
    expect(row).to_be_visible()
    expect(row).to_contain_text(DEVICES["pc2"])
    row.click()
    dialog = page.locator(".rc-fleet-overlay-panel")
    expect(dialog).to_be_visible()
    expect(dialog).to_have_attribute("role", "dialog")
    close = dialog.locator(".rc-close")
    expect(close).to_be_visible()
    close.click()
    expect(dialog).to_have_count(0)
    expect(row).to_be_focused()
    page.set_viewport_size({"width": 1280, "height": 720})


def check_mobile_drawer(page, expect, origin):
    page.set_viewport_size({"width": 390, "height": 720})
    page.goto(origin + "/" + FLEET)
    shell = page.locator(".rc-shell")
    expect(shell).to_be_visible()
    menu = page.locator(".rc-header .rc-menu")
    expect(menu).to_be_visible()
    expect(menu).to_have_accessible_name("Open menu")
    expect(menu).to_have_attribute("aria-expanded", "false")
    menu.click()
    expect(shell).to_have_attribute("data-drawer", "open")
    close = page.locator(".rc-drawer-close")
    expect(close).to_be_visible()
    expect(close).to_be_focused()
    page.keyboard.press("Escape")
    expect(shell).to_have_attribute("data-drawer", "closed")
    expect(menu).to_be_focused()
    expect(menu).to_have_attribute("aria-expanded", "false")
    page.set_viewport_size({"width": 1280, "height": 720})


def check_viewer(browser, origin, output, expect):
    viewer = browser.new_page()
    try:
        viewer.goto(origin + "/auth/login")
        viewer.locator('button[data-subject="u2"]').click()
        expect(viewer.locator(".rete-portal")).to_be_visible()
        session = api(viewer, "/me")
        require(session["principal"]["role"] == "viewer" and not session["permissions"]["organization"],
                "u2 is not a scoped viewer")
        expect(viewer.locator(".rc-shell")).to_be_visible()
        expect(viewer.locator('.rc-sidebar a[href="#/console/devices"]')).to_be_visible()
        expect(viewer.locator('.rc-sidebar a[href="#/console/rooms"]')).to_be_visible()
        for href in (MONITORING, TEAMS, ORGANIZATION):
            expect(viewer.locator(f'.rc-sidebar a[href="{href}"]')).to_have_count(0)
        for href, selector in (
            (MONITORING, ".rm-monitoring"),
            (TEAMS, '[data-testid="team-directory"]'),
            (ORGANIZATION, '[data-testid="organization"]'),
        ):
            viewer.goto(origin + "/" + href)
            body = viewer.locator(".rc-route-host__body")
            expect(body.get_by_role("heading", name=FORBIDDEN)).to_be_visible()
            expect(viewer.get_by_test_id("console-forbidden")).to_be_visible()
            expect(viewer.locator(selector)).to_have_count(0)
        viewer.screenshot(path=output / "console-navigation-viewer.png")
    finally:
        viewer.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True, help="server.json path")
    parser.add_argument("--output", type=Path, required=True, help="screenshot directory")
    parser.add_argument("--chrome", action="store_true", help="Use installed Chrome")
    args = parser.parse_args()
    from playwright.sync_api import expect, sync_playwright
    config_path = args.config.resolve(strict=True)
    config = json.loads(config_path.read_text(encoding="utf-8"))
    provider = json.loads(config_path.with_name("provider.json").read_text(encoding="utf-8"))
    pins = ",".join(spki_pin(cert) for cert in (config["tls"]["cert"], provider["cert"]))
    args.output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="rete-acceptance-") as profile, sync_playwright() as playwright:
        browser = playwright.chromium.launch_persistent_context(
            profile,
            channel="chrome" if args.chrome else "chromium",
            args=[f"--ignore-certificate-errors-spki-list={pins}"],
            viewport={"width": 1280, "height": 720},
        )
        try:
            admin = browser.pages[0]
            origin = config["origin"]
            sign_in(admin, origin, "u1")
            session = api(admin, "/me")
            require(session["principal"]["role"] == "admin", "u1 is not an administrator")
            expect(admin.locator(".rete-portal")).to_be_visible()
            check_toggles(admin, expect)
            check_search(admin, expect, origin)
            check_organization_and_clients(admin, expect, origin)
            check_rooms(admin, expect, origin)
            check_monitoring(admin, expect, origin)
            check_admin_direct(admin, expect, origin)
            check_narrow_detail(admin, expect, origin)
            check_mobile_drawer(admin, expect, origin)
            admin.screenshot(path=args.output / "console-navigation-admin.png")
            check_viewer(browser, origin, args.output, expect)
        finally:
            browser.close()
    print("PASS console navigation, rooms states, monitoring fallback, viewer denials and keyboard accessibility")


if __name__ == "__main__":
    raise SystemExit(main())
