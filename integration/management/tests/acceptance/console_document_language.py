#!/usr/bin/env python3
"""Assert that <html lang> always matches the rendered console shell language."""

import re
from check import require

FLEET = "#/console/devices"
SETTINGS = "#/console/settings"
LANGUAGES = {"en", "ko"}
HEADING_TEXT = {"en": "Devices", "ko": "장치"}
CURRENT_TITLE = {"en": "한국어", "ko": "English"}
CURRENT_LABEL = {"en": "Switch to Korean", "ko": "영어로 전환"}
SWITCH_TITLE = {"en": "English", "ko": "한국어"}
SWITCH_LABEL = {"en": "영어로 전환", "ko": "Switch to Korean"}
TITLE_PATTERN = re.compile(r"^(English|한국어)$")
LABEL_PATTERN = re.compile(r"^(Switch to Korean|영어로 전환)$")


def _primary(value):
    if not isinstance(value, str):
        return ""
    return re.split(r"[-_]", value.strip())[0].lower()


def _shell(page):
    return page.locator(".rc-shell")


def _toggle(page):
    return page.locator(".rc-header .rc-actions").locator("button.rc-icon-btn").nth(1)


def _rendered_language(page, expect, require_heading=True):
    expect(_shell(page)).to_be_visible()
    toggle = _toggle(page)
    expect(toggle).to_be_visible()
    expect(toggle).to_have_attribute("title", TITLE_PATTERN)
    expect(toggle).to_have_attribute("aria-label", LABEL_PATTERN)
    title = (toggle.get_attribute("title") or "").strip()
    label = (toggle.get_attribute("aria-label") or "").strip()
    rendered = next((lang for lang, expected in CURRENT_TITLE.items() if title == expected), None)
    require(rendered is not None, f"language toggle title {title!r} does not identify English or Korean")
    require(label == CURRENT_LABEL[rendered],
            f"{rendered} shell language toggle aria-label {label!r} is inconsistent")
    expect(toggle).to_have_accessible_name(CURRENT_LABEL[rendered])
    if require_heading:
        heading = page.locator(".rc-fleet h1")
        expect(heading).to_be_visible()
        text = heading.inner_text().strip()
        require(text == HEADING_TEXT[rendered],
                f"fleet heading {text!r} does not match the rendered {rendered} shell")
    return rendered


def _declared_language(page):
    value = page.evaluate("() => document.documentElement.getAttribute('lang')")
    require(isinstance(value, str) and value.strip(), "<html lang> is missing or empty")
    return value.strip()


def _assert_match(page, expect, context, require_heading=True, expected=None):
    rendered = _rendered_language(page, expect, require_heading=require_heading)
    declared = _declared_language(page)
    primary = _primary(declared)
    require(primary in LANGUAGES, f"{context}: <html lang> {declared!r} is neither English nor Korean")
    require(primary == rendered,
            f"{context}: <html lang> is {declared!r} but the rendered shell is {rendered}")
    if expected is not None:
        require(rendered == expected, f"{context}: expected the {expected} shell but found {rendered}")
    return rendered, declared


def _select_language(page, expect, target):
    if _rendered_language(page, expect) != target:
        toggle = _toggle(page)
        expect(toggle).to_have_attribute("title", SWITCH_TITLE[target])
        expect(toggle).to_have_accessible_name(SWITCH_LABEL[target])
        toggle.click()
    toggle = _toggle(page)
    expect(toggle).to_have_attribute("title", CURRENT_TITLE[target])
    expect(toggle).to_have_accessible_name(CURRENT_LABEL[target])
    expect(page.locator(".rc-fleet h1")).to_have_text(HEADING_TEXT[target])


def check_document_language(page, origin, expect):
    page.goto(origin + "/" + FLEET)
    expect(page.locator(".rc-fleet")).to_be_visible()
    default, _ = _assert_match(page, expect, "default system console shell")
    other = "ko" if default == "en" else "en"

    for target in (other, default):
        _select_language(page, expect, target)
        _assert_match(page, expect, f"after switching to {target}", expected=target)

        page.reload()
        expect(page.locator(".rc-fleet")).to_be_visible()
        _assert_match(page, expect, f"after reload with {target} selected", expected=target)

        page.goto(origin + "/" + SETTINGS)
        expect(page.get_by_test_id("console-settings")).to_be_visible()
        page.go_back()
        expect(page).to_have_url(origin + "/" + FLEET)
        expect(page.locator(".rc-fleet")).to_be_visible()
        _assert_match(page, expect, f"after returning via hash history in {target}", expected=target)
