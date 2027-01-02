#!/usr/bin/env python3
"""Capture the redesigned management console across roles, widths, locales, themes and failures."""

import argparse, json, re, tempfile
from pathlib import Path
from check import DEVICES, api, require, sign_in, spki_pin

FLEET = "#/console/devices"
WIDTHS = (320, 390, 768, 1280, 1440)
HEIGHT = 720
ROLES = (("admin", "u1"), ("viewer", "u2"))
CLIENTS = re.compile(r"/clients(?:\?|$)")
NO_MOTION = """(() => {
    const css = "*, *::before, *::after { animation: none !important; transition: none !important; scroll-behavior: auto !important; }";
    const add = () => {
        const style = document.createElement("style");
        style.textContent = css;
        (document.head || document.documentElement).appendChild(style);
    };
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", add);
    else add();
})();"""


def fleet(page):
    return page.locator(".rc-fleet")


THEME_LABELS = {
    "light": {"ko": "라이트 테마로 전환", "en": "Switch to light theme"},
    "dark": {"ko": "다크 테마로 전환", "en": "Switch to dark theme"},
}


def _need(condition, message):
    if not condition:
        raise RuntimeError(message)


def _wait_first_visible(locator, page, tries=80):
    for _ in range(tries):
        try:
            total = locator.count()
        except Exception:
            total = 0
        for index in range(total):
            item = locator.nth(index)
            try:
                if item.is_visible():
                    return item
            except Exception:
                continue
        page.wait_for_timeout(50)
    return None


def _wait_layout(page, expect):
    expect(page.locator(".rc-header")).to_be_visible()
    desktop_toggles = page.locator(
        '.rc-header .rc-actions button[title="English"], .rc-header .rc-actions button[title="한국어"]'
    )
    more_buttons = page.locator(".rc-more-btn")
    for _ in range(80):
        if _wait_first_visible(desktop_toggles, page, tries=1) is not None:
            return "desktop"
        if _wait_first_visible(more_buttons, page, tries=1) is not None:
            return "mobile"
        page.wait_for_timeout(50)
    raise RuntimeError("console language controls did not become visible")


def _open_more(page, expect):
    popup = page.locator(".rc-more-pop").first
    if not (popup.count() and popup.is_visible()):
        button = _wait_first_visible(page.locator(".rc-more-btn"), page)
        _need(button is not None, "mobile more button is not visible")
        expect(button).to_be_visible()
        button.click()
    expect(popup).to_be_visible()
    return popup


def _close_more(page, expect=None):
    popup = page.locator(".rc-more-pop").first
    try:
        if popup.count() and popup.is_visible():
            for _ in range(2):
                page.keyboard.press("Escape")
                page.wait_for_timeout(100)
                if not (popup.count() and popup.is_visible()):
                    break
    except Exception:
        pass
    if popup.count() and popup.is_visible():
        button = _wait_first_visible(page.locator(".rc-more-btn"), page, tries=20)
        if button is not None:
            button.click()
            page.wait_for_timeout(100)
    if expect is not None:
        expect(popup).to_be_hidden()


def _mobile_language(popup, page, tries=80):
    for _ in range(tries):
        to_english = popup.get_by_role("button", name="영어로 전환", exact=True)
        if _wait_first_visible(to_english, page, tries=1) is not None:
            return "ko"
        to_korean = popup.get_by_role("button", name="Switch to Korean", exact=True)
        if _wait_first_visible(to_korean, page, tries=1) is not None:
            return "en"
        page.wait_for_timeout(50)
    return None


def _retry(page, action, attempts=3):
    failure = None
    for attempt in range(attempts):
        try:
            action()
            return
        except Exception as error:
            failure = error
            _close_more(page)
            page.wait_for_timeout(150 * (attempt + 1))
    raise failure


def _select_language_desktop(page, expect, lang):
    actions = page.locator(".rc-header .rc-actions")
    expect(actions).to_be_visible()
    current = None
    for _ in range(80):
        if _wait_first_visible(actions.locator('button[title="English"]'), page, tries=1) is not None:
            current = "ko"
            break
        if _wait_first_visible(actions.locator('button[title="한국어"]'), page, tries=1) is not None:
            current = "en"
            break
        page.wait_for_timeout(50)
    _need(current is not None, "desktop language toggle is not visible")
    if current != lang:
        target = "English" if lang == "en" else "한국어"
        toggle = _wait_first_visible(actions.locator(f'button[title="{target}"]'), page)
        _need(toggle is not None, f"desktop language toggle {target!r} is not visible")
        expect(toggle).to_be_visible()
        toggle.click()
    expected = "한국어" if lang == "en" else "English"
    marker = _wait_first_visible(actions.locator(f'button[title="{expected}"]'), page)
    _need(marker is not None, f"language {lang} was not applied; expected visible toggle title {expected!r}")
    expect(marker).to_be_visible()


def _select_language_mobile(page, expect, lang):
    popup = _open_more(page, expect)
    current = _mobile_language(popup, page)
    _need(current is not None, "mobile language toggle is not visible")
    if current != lang:
        label = "영어로 전환" if lang == "en" else "Switch to Korean"
        button = _wait_first_visible(popup.get_by_role("button", name=label, exact=True), page)
        _need(button is not None, f"mobile language toggle {label!r} is not visible")
        expect(button).to_be_visible()
        button.click()
        expect(page.locator(".rc-more-pop").first).to_be_hidden()
    popup = _open_more(page, expect)
    actual = _mobile_language(popup, page)
    _need(actual == lang, f"expected language {lang}, visible toggle reports {actual}")
    _close_more(page, expect)


def select_language(page, expect, lang):
    def attempt():
        layout = _wait_layout(page, expect)
        if layout == "mobile":
            _select_language_mobile(page, expect, lang)
        else:
            _select_language_desktop(page, expect, lang)

    _retry(page, attempt)


def _current_theme(page, expect):
    portal = page.locator(".rete-portal")
    expect(portal).to_be_visible()
    return "light" if portal.get_attribute("data-rete-theme") == "light" else "dark"


def _verify_theme(page, expect, theme):
    portal = page.locator(".rete-portal")
    if theme == "light":
        expect(portal).to_have_attribute("data-rete-theme", "light")
    else:
        page.wait_for_function(
            """() => {
                const portal = document.querySelector(".rete-portal");
                if (!portal) return false;
                const theme = portal.getAttribute("data-rete-theme");
                return theme === null || theme === "dark";
            }"""
        )


def _select_theme_desktop(page, expect, theme):
    portal = page.locator(".rete-portal")
    expect(portal).to_be_visible()
    if _current_theme(page, expect) != theme:
        label = re.compile(r"light|라이트", re.I) if theme == "light" else re.compile(r"dark|다크", re.I)
        button = _wait_first_visible(portal.get_by_role("button", name=label), page)
        _need(button is not None, f"desktop {theme} theme toggle is not visible")
        expect(button).to_be_visible()
        button.click()
    _verify_theme(page, expect, theme)


def _select_theme_mobile(page, expect, theme):
    expect(page.locator(".rete-portal")).to_be_visible()
    if _current_theme(page, expect) != theme:
        popup = _open_more(page, expect)
        lang = _mobile_language(popup, page)
        _need(lang is not None, "mobile language toggle is not visible while choosing theme")
        label = THEME_LABELS[theme][lang]
        button = _wait_first_visible(popup.get_by_role("button", name=label, exact=True), page)
        _need(button is not None, f"mobile theme toggle {label!r} is not visible")
        expect(button).to_be_visible()
        button.click()
        expect(page.locator(".rc-more-pop").first).to_be_hidden()
    _verify_theme(page, expect, theme)
    _close_more(page, expect)


def select_theme(page, expect, theme):
    def attempt():
        layout = _wait_layout(page, expect)
        if layout == "mobile":
            _select_theme_mobile(page, expect, theme)
        else:
            _select_theme_desktop(page, expect, theme)

    _retry(page, attempt)


def _select_all_devices(page, expect):
    tab = page.get_by_test_id("fleet-tab-all")
    expect(tab).to_be_visible()
    expect(tab).to_be_enabled()
    tab.scroll_into_view_if_needed()
    tab.click()


def verify_normal(page, expect, role):
    panel = fleet(page)
    expect(panel).to_be_visible()
    if role in ("admin", "viewer"):
        stage = panel.locator(".rc-fleet-stage")
        expect(stage).to_be_visible()
        expect(stage.locator("[data-device-id]").first).to_be_visible()
        _select_all_devices(page, expect)
    pc1 = panel.locator('[data-device-id="pc1"]').first
    expect(pc1).to_be_visible()
    expect(pc1).to_contain_text(DEVICES["pc1"])
    if role == "admin":
        pc2 = panel.locator('[data-device-id="pc2"]').first
        expect(pc2).to_be_visible()
        expect(pc2).to_contain_text(DEVICES["pc2"])
    else:
        expect(panel.locator('[data-device-id="pc2"]')).to_have_count(0)
        expect(panel).not_to_contain_text(DEVICES["pc2"])


def verify_failure(page, expect):
    expect(page.locator('.rc-fleet-state[role="alert"]')).to_be_visible()
    expect(page.locator("[data-device-id]")).to_have_count(0)
    panel = fleet(page)
    for name in DEVICES.values():
        expect(panel).not_to_contain_text(name)


def verify_no_overflow(page, label):
    metrics = page.evaluate(
        """() => {
            const doc = document.documentElement;
            return {scroll: doc.scrollWidth, client: doc.clientWidth};
        }"""
    )
    require(metrics["scroll"] <= metrics["client"], f"{label} horizontal overflow {metrics}")


def capture(page, origin, output, expect, role):
    names = set()
    routed = False
    first = True

    def handler(route):
        if route.request.method == "GET":
            route.fulfill(status=503, content_type="application/json", body='{"code":"unavailable"}')
        else:
            route.continue_()

    for width in WIDTHS:
        for lang in ("ko", "en"):
            for theme in ("light", "dark"):
                for mode in ("normal", "forced-503"):
                    name = f"console-{role}-{width}-{lang}-{theme}-{mode}.png"
                    path = output / name
                    page.set_viewport_size({"width": width, "height": HEIGHT})
                    if routed:
                        page.unroute(CLIENTS)
                        routed = False
                    if mode == "forced-503":
                        page.route(CLIENTS, handler)
                        routed = True
                    if first:
                        page.goto(origin + "/" + FLEET)
                        first = False
                    page.reload()
                    select_language(page, expect, lang)
                    select_theme(page, expect, theme)
                    if mode == "forced-503":
                        verify_failure(page, expect)
                    else:
                        verify_normal(page, expect, role)
                    verify_no_overflow(page, name)
                    _close_more(page, expect)
                    page.evaluate(
                        """() => new Promise(resolve => {
                            const ready = document.fonts && document.fonts.ready ? document.fonts.ready : Promise.resolve();
                            ready.then(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))));
                        })"""
                    )
                    page.screenshot(path=path, animations="disabled")
                    require(path.is_file() and path.stat().st_size > 0, f"missing screenshot {name}")
                    require(name not in names, f"duplicate screenshot name {name}")
                    names.add(name)
    if routed:
        page.unroute(CLIENTS)
    return names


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
    captured = set()
    with sync_playwright() as playwright:
        for role, subject in ROLES:
            with tempfile.TemporaryDirectory(prefix=f"rete-matrix-{role}-") as profile:
                browser = playwright.chromium.launch_persistent_context(
                    profile,
                    channel="chrome" if args.chrome else "chromium",
                    args=[f"--ignore-certificate-errors-spki-list={pins}"],
                    viewport={"width": WIDTHS[-1], "height": HEIGHT},
                    reduced_motion="reduce",
                )
                browser.add_init_script(NO_MOTION)
                try:
                    page = browser.pages[0]
                    sign_in(page, config["origin"], subject)
                    session = api(page, "/me")
                    require(session["principal"]["role"] == role, f"{subject} is not {role}")
                    names = capture(page, config["origin"], args.output, expect, role)
                    require(not (names & captured), f"duplicate screenshot names for {role}")
                    captured.update(names)
                finally:
                    browser.close()
    require(len(captured) == 80, f"expected 80 unique screenshots, got {len(captured)}")
    print(f"PASS console matrix: {len(captured)} unique screenshots for admin and viewer")


if __name__ == "__main__":
    raise SystemExit(main())
