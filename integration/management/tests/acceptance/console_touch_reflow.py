#!/usr/bin/env python3
"""Check console touch targets, drawer focus return, keyboard search and 640 CSS px reflow."""

import argparse
import json
import tempfile
import traceback
from pathlib import Path
from urllib.parse import urlparse

from check import require, sign_in, spki_pin
from console_device import bootstrap

CONSOLE_ORIGIN = "https://console.localhost:30443"
PROVIDER_ORIGIN = "https://localhost:30449"
ORIGINS = {CONSOLE_ORIGIN, PROVIDER_ORIGIN}
FLEET = "#/console/devices"
SETTINGS = "#/console/settings"
TEAMS = "#/console/teams"
FOCUSABLE = (
    'a[href], button:not([disabled]), input:not([disabled]), '
    'select:not([disabled]), textarea:not([disabled]), '
    '[tabindex]:not([tabindex="-1"])'
)
DRAWER_FOCUS_JS = """(selector) => {
    const visible = (el) => {
        if (!el || el.disabled || el.tabIndex < 0) return false;
        if (el.getClientRects().length === 0) return false;
        const style = getComputedStyle(el);
        return style.display !== 'none' && style.visibility !== 'hidden';
    };
    const close = document.querySelector('.rc-drawer-close');
    const sidebar = document.querySelector('.rc-sidebar');
    let root = null;
    if (close && sidebar) {
        const ancestors = new Set();
        for (let node = close; node; node = node.parentElement) ancestors.add(node);
        for (let node = sidebar; node; node = node.parentElement) {
            if (ancestors.has(node)) {
                root = node;
                break;
            }
        }
    }
    if (root && (root === document.body || root.classList.contains('rc-shell'))) root = sidebar;
    const scopes = [];
    if (root) scopes.push(root);
    if (close && (!root || !root.contains(close))) scopes.push(close);
    if (sidebar && (!root || !root.contains(sidebar))) scopes.push(sidebar);
    const seen = new Set();
    const items = [];
    for (const scope of scopes) {
        const found = scope.matches(selector)
            ? [scope, ...scope.querySelectorAll(selector)]
            : [...scope.querySelectorAll(selector)];
        for (const el of found) {
            if (seen.has(el) || !visible(el)) continue;
            seen.add(el);
            items.push(el);
        }
    }
    const active = document.activeElement;
    return {
        count: items.length,
        index: items.indexOf(active),
        inside: active !== null && active !== document.body && items.includes(active),
    };
}"""


def guard_fixture(config, provider):
    require(config.get("origin") == CONSOLE_ORIGIN, "console origin does not match guarded fixture")
    provider_origin = provider.get("issuer")
    if provider_origin is None:
        provider_origin = provider.get("origin")
    require(provider_origin == PROVIDER_ORIGIN, "adjacent provider does not match guarded fixture")


def protect(context):
    def handle(route):
        parsed = urlparse(route.request.url)
        if parsed.scheme in {"http", "https"}:
            origin = f"{parsed.scheme}://{parsed.netloc}"
            if origin not in ORIGINS:
                route.abort("blockedbyclient")
                return
        route.continue_()

    context.route("**/*", handle)


def require_target(control, name):
    box = control.bounding_box()
    require(box is not None, f"{name} has no layout box")
    require(
        box["width"] >= 24 and box["height"] >= 24,
        f"{name} touch target is smaller than 24 CSS px",
    )


def require_toolbar_targets(page, width):
    controls = page.locator(
        '.rc-header button, .rc-menu, .rc-more-btn, [data-testid="fleet-search-toggle"]'
    )
    checked = 0
    for index in range(controls.count()):
        control = controls.nth(index)
        if not control.is_visible():
            continue
        box = control.bounding_box()
        require(box is not None, "visible toolbar control has no layout box")
        require(
            box["width"] >= 24 and box["height"] >= 24,
            "standalone toolbar touch target is smaller than 24 CSS px",
        )
        require(
            box["x"] >= -0.5 and box["x"] + box["width"] <= width + 0.5,
            "visible toolbar control is clipped horizontally",
        )
        checked += 1
    require(checked > 0, "no visible standalone toolbar controls")


def check_landmarks(page, expect):
    for role in ("banner", "navigation", "main"):
        expect(page.get_by_role(role).first).to_be_visible()


def expect_drawer_closed(page, expect, shell, menu):
    expect(shell).to_have_attribute("data-drawer", "closed")
    expect(menu).to_have_attribute("aria-expanded", "false")
    expect(menu).to_be_focused()
    expect(page.locator(".rc-main[inert]")).to_have_count(0)


def tap_scrim_outside_drawer(page, expect, width):
    scrim = page.locator(".rc-scrim")
    expect(scrim).to_be_visible()
    drawer_box = page.locator(".rc-sidebar").bounding_box()
    require(drawer_box is not None, "open drawer has no layout box")
    box = scrim.bounding_box()
    require(box is not None, "drawer scrim has no layout box")
    x = width - 8
    require(x > min(264, width * 0.86), "scrim tap is not outside the maximum drawer width")
    require(
        x > drawer_box["x"] + drawer_box["width"],
        "scrim tap falls inside the open drawer",
    )
    require(
        box["x"] <= x < box["x"] + box["width"],
        "scrim does not cover the viewport edge",
    )
    y = box["y"] + box["height"] / 2
    scrim.tap(position={"x": x - box["x"], "y": y - box["y"]})


def more_menu(page):
    return page.locator('.rc-more .rc-more-pop[role="dialog"][data-popover="true"]')


def check_more(page, expect):
    more = page.locator(".rc-more-btn").first
    expect(more).to_be_visible()
    expect(more).to_have_attribute("aria-expanded", "false")
    more.tap()
    expect(more).to_have_attribute("aria-expanded", "true")
    panel = more_menu(page)
    expect(panel).to_have_count(1)
    expect(panel).to_be_visible()
    expect(panel).to_be_focused()
    page.keyboard.press("Escape")
    expect(more).to_have_attribute("aria-expanded", "false")
    expect(more).to_be_focused()
    expect(panel).to_be_hidden()


def drawer_focus_state(page):
    return page.evaluate(DRAWER_FOCUS_JS, FOCUSABLE)


def check_drawer_tab_wrap(page):
    initial = drawer_focus_state(page)
    require(initial["inside"], "drawer opened without focusing a drawer control")
    count = initial["count"]
    require(count >= 2, "drawer has fewer than two focusable controls")
    for key, source, target in (("Tab", count - 1, 0), ("Shift+Tab", 0, count - 1)):
        state = drawer_focus_state(page)
        require(state["inside"], "drawer focus escaped before keyboard wrap check")
        previous = state["index"]
        wrapped = False
        for _ in range(count + 1):
            page.keyboard.press(key)
            state = drawer_focus_state(page)
            require(state["inside"], f"{key} moves focus outside the open drawer")
            current = state["index"]
            if previous == source and current == target:
                wrapped = True
            previous = current
        require(wrapped, f"{key} does not wrap between drawer edge controls")


def check_mobile(page, expect, origin, width):
    page.set_viewport_size({"width": width, "height": 720})
    page.goto(origin + "/" + FLEET)
    shell = page.locator(".rc-shell")
    menu = page.locator(".rc-header .rc-menu")
    close = page.locator(".rc-drawer-close")
    expect(shell).to_be_visible()
    expect(page.locator(".rc-fleet")).to_be_visible()
    require_toolbar_targets(page, width)
    check_more(page, expect)

    expect(menu).to_be_visible()
    expect(menu).to_have_attribute("aria-expanded", "false")
    menu.tap()
    expect(menu).to_have_attribute("aria-expanded", "true")
    expect(shell).to_have_attribute("data-drawer", "open")
    expect(close).to_be_visible()
    expect(close).to_be_focused()
    require_target(close, "drawer close")
    expect(page.locator(".rc-main[inert]")).to_have_count(1)
    check_drawer_tab_wrap(page)
    page.keyboard.press("Escape")
    expect_drawer_closed(page, expect, shell, menu)

    menu.tap()
    expect(shell).to_have_attribute("data-drawer", "open")
    expect(close).to_be_focused()
    close.tap()
    expect_drawer_closed(page, expect, shell, menu)

    menu.tap()
    expect(shell).to_have_attribute("data-drawer", "open")
    expect(close).to_be_focused()
    tap_scrim_outside_drawer(page, expect, width)
    expect_drawer_closed(page, expect, shell, menu)

    menu.tap()
    expect(menu).to_have_attribute("aria-expanded", "true")
    expect(shell).to_have_attribute("data-drawer", "open")
    link = page.locator(f'.rc-sidebar a[href="{TEAMS}"]').first
    expect(link).to_be_visible()
    link.tap()
    expect(page).to_have_url(origin + "/" + TEAMS)
    expect(page.get_by_test_id("team-directory")).to_be_visible()
    expect(shell).to_have_attribute("data-drawer", "closed")
    expect(menu).to_have_attribute("aria-expanded", "false")
    expect(link).to_have_attribute("aria-current", "page")
    expect(menu).to_be_focused()
    expect(page.locator(".rc-main[inert]")).to_have_count(0)


def check_keyboard_search(page, expect, origin):
    page.set_viewport_size({"width": 1280, "height": 720})
    page.goto(origin + "/" + SETTINGS)
    expect(page.get_by_test_id("console-settings")).to_be_visible()
    check_landmarks(page, expect)
    page.keyboard.press("Control+k")
    expect(page).to_have_url(origin + "/" + FLEET)
    search = page.get_by_test_id("fleet-search-input")
    expect(search).to_be_visible()
    expect(search).to_be_focused()
    search.press("Escape")
    expect(page.get_by_test_id("fleet-search-input")).to_have_count(0)
    expect(page.get_by_test_id("fleet-search-toggle")).to_be_focused()


def check_mobile_resize(page, expect, origin):
    page.set_viewport_size({"width": 390, "height": 720})
    page.goto(origin + "/" + SETTINGS)
    expect(page.get_by_test_id("console-settings")).to_be_visible()
    shell = page.locator(".rc-shell")
    menu = page.locator(".rc-header .rc-menu")
    close = page.locator(".rc-drawer-close")
    menu.tap()
    expect(shell).to_have_attribute("data-drawer", "open")
    expect(menu).to_have_attribute("aria-expanded", "true")
    expect(close).to_be_focused()
    expect(page.locator(".rc-main[inert]")).to_have_count(1)
    page.set_viewport_size({"width": 1080, "height": 720})
    expect(shell).to_have_attribute("data-drawer", "closed")
    expect(menu).not_to_be_visible()
    expect(page.locator(".rc-main")).to_be_visible()
    expect(page.locator(".rc-main[inert]")).to_have_count(0)
    expect(page.locator(".rc-sidebar[inert]")).to_have_count(0)
    expect(page.locator(".rc-sidebar")).to_be_visible()


def check_mobile_keyboard_search(page, expect, origin):
    page.set_viewport_size({"width": 390, "height": 720})
    page.goto(origin + "/" + SETTINGS)
    expect(page.get_by_test_id("console-settings")).to_be_visible()
    shell = page.locator(".rc-shell")
    menu = page.locator(".rc-header .rc-menu")
    close = page.locator(".rc-drawer-close")
    menu.tap()
    expect(shell).to_have_attribute("data-drawer", "open")
    expect(menu).to_have_attribute("aria-expanded", "true")
    expect(close).to_be_focused()
    expect(page.locator(".rc-main[inert]")).to_have_count(1)
    page.keyboard.press("Control+k")
    expect(shell).to_have_attribute("data-drawer", "closed")
    expect(menu).to_have_attribute("aria-expanded", "false")
    expect(page.locator(".rc-main[inert]")).to_have_count(0)
    search = page.get_by_test_id("fleet-search-input")
    expect(search).to_be_visible()
    expect(search).to_be_focused()
    search.press("Escape")
    expect(page.get_by_test_id("fleet-search-input")).to_have_count(0)
    expect(page.get_by_test_id("fleet-search-toggle")).to_be_focused()


def check_reflow(page, expect, origin):
    page.set_viewport_size({"width": 640, "height": 720})
    shell = page.locator(".rc-shell")
    containers = page.locator(".rc-content, .rc-page, .rc-fleet")
    for href, marker in ((FLEET, ".rc-fleet"), (SETTINGS, '[data-testid="console-settings"]')):
        page.goto(origin + "/" + href)
        expect(shell).to_be_visible()
        expect(page.locator(marker)).to_be_visible()
        widths = containers.evaluate_all(
            """els => els
                .filter(el => el.clientWidth > 0)
                .map(el => [el.className, el.clientWidth, el.scrollWidth])"""
        )
        require(widths, "no visible console container at 640 CSS px")
        for name, client, scroll in widths:
            require(
                scroll <= client + 1,
                f"console container overflows horizontally at 640 CSS px: {name}",
            )
        metrics = page.evaluate(
            """() => ({
                client: document.documentElement.clientWidth,
                root: document.documentElement.scrollWidth,
                body: document.body ? document.body.scrollWidth : 0,
            })"""
        )
        require(
            metrics["root"] <= metrics["client"] and metrics["body"] <= metrics["client"],
            "document clips horizontally at 640 CSS px",
        )
        require_toolbar_targets(page, 640)
    menu = page.locator(".rc-header .rc-menu")
    if menu.is_visible():
        menu.tap()
        expect(shell).to_have_attribute("data-drawer", "open")
        expect(menu).to_have_attribute("aria-expanded", "true")
        close = page.locator(".rc-drawer-close")
        expect(close).to_be_visible()
        expect(close).to_be_focused()
        require_target(close, "drawer close")
        check_drawer_tab_wrap(page)
        page.keyboard.press("Escape")
        expect(shell).to_have_attribute("data-drawer", "closed")
        expect(menu).to_have_attribute("aria-expanded", "false")
        expect(menu).to_be_focused()
    else:
        link = page.locator(f'.rc-sidebar a[href="{FLEET}"]').first
        expect(link).to_be_visible()
        link.tap()
        expect(page).to_have_url(origin + "/" + FLEET)
        expect(page.locator(".rc-fleet")).to_be_visible()


def run(args):
    require(args.disposable_fixture, "--disposable-fixture is required")
    config_path = args.config.resolve(strict=True)
    config = json.loads(config_path.read_text(encoding="utf-8"))
    provider = json.loads(config_path.with_name("provider.json").read_text(encoding="utf-8"))
    guard_fixture(config, provider)
    pins = ",".join(spki_pin(cert) for cert in (config["tls"]["cert"], provider["cert"]))
    origin = config["origin"]

    from playwright.sync_api import expect, sync_playwright

    with tempfile.TemporaryDirectory(prefix="rete-console-touch-") as profile, sync_playwright() as playwright:
        browser = playwright.chromium.launch_persistent_context(
            profile,
            channel="chrome" if args.chrome else "chromium",
            args=[f"--ignore-certificate-errors-spki-list={pins}"],
            viewport={"width": 1280, "height": 720},
            has_touch=True,
            reduced_motion="reduce",
        )
        try:
            protect(browser)
            page = browser.pages[0]
            sign_in(page, origin, "u1")
            session, _ = bootstrap(page)
            require(session["principal"]["role"] == "admin", "u1 is not an administrator")
            expect(page.locator(".rete-portal")).to_be_visible()
            for width in (390, 320):
                check_mobile(page, expect, origin, width)
            check_keyboard_search(page, expect, origin)
            check_mobile_resize(page, expect, origin)
            check_reflow(page, expect, origin)
            check_mobile_keyboard_search(page, expect, origin)
        finally:
            browser.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True, help="server.json path")
    parser.add_argument(
        "--disposable-fixture",
        action="store_true",
        required=True,
        help="Acknowledge the local HTTPS fixture is disposable",
    )
    parser.add_argument("--chrome", action="store_true", help="Use installed Chrome")
    args = parser.parse_args()
    try:
        run(args)
    except Exception as error:
        here = Path(__file__).resolve()
        frames = [
            frame
            for frame in traceback.extract_tb(error.__traceback__)
            if Path(frame.filename).resolve() == here
        ]
        frame = frames[-1] if frames else None
        location = f":{frame.lineno}" if frame is not None else ""
        source = (frame.line or "").strip()[:160] if frame is not None else ""
        print(f"FAIL {type(error).__name__} at console_touch_reflow.py{location}: {source}")
        return 1
    print("PASS console touch targets, focus return and 640 CSS px reflow (1280px at 200% zoom equivalent)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
