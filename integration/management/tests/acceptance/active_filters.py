#!/usr/bin/env python3
"""Check PRD-86 and PRD-158 against the default synthetic setup.py HTTPS/OIDC fixture."""

import argparse
import json
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from check import API, DEVICES, api, require, sign_in, spki_pin
from detail_ime import DetailImeFailure, check_detail_ime
from search_ime import check_search_ime


VIEWPORT = {"width": 390, "height": 844}
IME_VIEWPORT = {"width": 320, "height": 844}
QUERY_KEYS = (
    "q", "site", "group", "os", "status", "reportMode", "versionState",
    "feature", "featureStatus", "policyReport", "assignmentGap", "cursor",
)


def is_listing(request):
    return request.method == "GET" and urlsplit(request.url).path == API + "/clients"


def conditions(request):
    query = parse_qs(urlsplit(request.url).query, keep_blank_values=True)
    return {key: query[key] for key in QUERY_KEYS if key in query}


def change(page, action, filters):
    expected = {"q": [""], **{key: [value] for key, value in filters.items()}}
    with page.expect_response(
        lambda response: is_listing(response.request) and conditions(response.request) == expected
    ) as pending:
        action()
    require(pending.value.status == 200, f"Filtered list HTTP {pending.value.status}")
    try:
        payload = pending.value.json()
    except Exception:
        raise AssertionError("Could not read filtered list JSON") from None
    require(isinstance(payload, dict) and isinstance(payload.get("items"), list), "Expected filtered list items")
    page.locator(".rm-list-result").filter(has_not_text="갱신 중").wait_for(state="visible")


def chip(page, key):
    return page.get_by_test_id(f"remove-filter-{key}")


def check_chips(page, expect, labels):
    summary = page.get_by_test_id("active-filters")
    if not labels:
        expect(summary).to_have_count(0)
        return
    expect(summary.get_by_text(f"적용 조건 {len(labels)}개", exact=True)).to_be_visible()
    expect(summary.get_by_role("button")).to_have_count(len(labels))
    for key, label in labels.items():
        expect(chip(page, key)).to_contain_text(label)


def check_focus(page, expect, target):
    expect(target).to_be_focused()
    require(target.evaluate("""element => {
        const {left, right, top, bottom} = element.getBoundingClientRect();
        const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
        const header = element.closest(".rete-ms-body")?.querySelector(".rete-ms-controls");
        return top >= Math.max(0, header?.getBoundingClientRect().bottom ?? 0)
            && bottom <= innerHeight && element.contains(hit);
    }"""), "Restored focus is outside the viewport or covered")


def check_width(page):
    summary = page.get_by_test_id("active-filters")
    require(summary.evaluate("""summary => {
        const root = document.documentElement;
        return innerWidth === 390 && root.scrollWidth <= root.clientWidth
            && summary.scrollWidth <= summary.clientWidth
            && [...summary.querySelectorAll("button")].every(button => {
                const {left, right} = button.getBoundingClientRect();
                return left >= 0 && right <= root.clientWidth;
            });
    }"""), "Applied filters overflow at 390px")


def check_admin(page, origin, expect):
    sign_in(page, origin, "u1")
    require(api(page, "/me")["principal"]["role"] == "admin", "Expected fixture administrator")
    search = page.get_by_test_id("search")
    site = page.get_by_role("combobox", name="사업장", exact=True)
    status = page.get_by_test_id("status-never-reported")
    gap = page.get_by_test_id("assignment-gap-filter")
    feature = page.get_by_test_id("feature-filter")
    feature_status = page.get_by_test_id("feature-status-filter")
    rows = page.get_by_test_id("device-row")
    expect(rows).to_have_count(2)
    url = page.url
    filters, labels = {}, {}
    for key, value, label, action in (
        ("q", "Office", "Office", lambda: search.fill("Office")),
        ("site", "s1", "서울", lambda: site.select_option("s1")),
        ("status", "never-reported", "미보고", status.click),
        ("assignmentGap", "group", "그룹 미배정", lambda: gap.select_option("group")),
        ("feature", "terminal", "터미널", lambda: feature.select_option("terminal")),
    ):
        filters[key] = value
        labels[key] = label
        change(page, action, filters)
        check_chips(page, expect, labels)
    check_width(page)

    expect(rows).to_have_count(1)
    checkbox = rows.get_by_role("checkbox", name=f"{DEVICES['pc1']} (pc1) 선택", exact=True)
    checkbox.check()
    expect(checkbox).to_be_checked()

    for key, keyboard, next_key in (
        ("site", "Enter", "status"),
        ("assignmentGap", "Space", "feature"),
        ("feature", "Enter", "status"),
        ("status", "Space", "q"),
        ("q", "Enter", None),
    ):
        if key == "feature":
            filters["featureStatus"] = "unknown"
            labels["featureStatus"] = "기능 보고 상태: 미보고"
            change(page, lambda: feature_status.select_option("unknown"), filters)
            check_chips(page, expect, labels)
            expect(feature_status).to_have_value("unknown")
            del filters["featureStatus"]
            del labels["featureStatus"]
        del filters[key]
        del labels[key]
        button = chip(page, key)
        change(page, lambda: button.press(keyboard), filters)
        check_chips(page, expect, labels)
        expect(rows).to_have_count(2)
        check_focus(page, expect, search if next_key is None else chip(page, next_key))
        require(page.url == url, "Removing a filter changed the console URL")
        if key == "feature":
            expect(feature).to_have_value("")
            expect(feature_status).to_have_value("")
            expect(feature_status).to_be_disabled()
            expect(chip(page, "featureStatus")).to_have_count(0)
        if key == "site":
            expect(checkbox).not_to_be_checked()
            expect(page.get_by_test_id("clear-selection")).to_have_count(0)
            expect(search).to_have_value("Office")
            expect(site).to_have_value("")
            expect(status).to_have_attribute("aria-pressed", "true")
            expect(gap).to_have_value("group")
            expect(feature).to_have_value("terminal")
    expect(search).to_have_value("")
    check_composition(page, expect)


def check_composition(page, expect):
    search = page.get_by_test_id("search")
    original = "Office"
    draft = "한"
    committed = "한글" * 45
    change(page, lambda: search.fill(original), {"q": original})
    search.focus()
    observed = []

    def record(request):
        if is_listing(request):
            observed.append(conditions(request))

    page.on("request", record)
    try:
        search.evaluate("""(input, text) => {
            input.dispatchEvent(new CompositionEvent("compositionstart", {bubbles: true}));
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, text);
            input.dispatchEvent(new InputEvent("input", {bubbles: true, data: text, isComposing: true}));
        }""", draft)
        chip(page, "q").evaluate("button => button.click()")
        expect(search).to_have_value(draft)
        expect(chip(page, "q")).to_contain_text(original)

        def commit():
            search.evaluate("""(input, text) => {
                Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, text);
                input.dispatchEvent(new CompositionEvent("compositionend", {bubbles: true, data: text}));
            }""", committed)

        change(page, commit, {"q": committed})
        require(observed and all(query == {"q": [committed]} for query in observed),
                "IME draft or ignored removal requested a list")
        expect(page.get_by_text("조건에 맞는 클라이언트가 없습니다", exact=True)).to_be_visible()
        expect(search).to_have_value(committed)
        expect(search).to_be_focused()
        check_chips(page, expect, {"q": committed})
        check_width(page)
    finally:
        page.remove_listener("request", record)

    change(page, lambda: chip(page, "q").press("Space"), {})
    check_chips(page, expect, {})
    expect(page.get_by_test_id("device-row")).to_have_count(2)
    check_focus(page, expect, search)
    expect(search).to_have_value("")


def check_viewer(page, origin, expect):
    sign_in(page, origin, "u2")
    session = api(page, "/me")
    require(session["principal"]["role"] == "viewer", "Expected fixture viewer")
    for control in ("policy-report-filter", "assignment-gap-filter", "select-results"):
        expect(page.get_by_test_id(control)).to_have_count(0)
    for key, value in (("policyReport", "terminal:unknown"), ("assignmentGap", "group")):
        api(page, f"/clients?{key}={value}", expected=403, revision=session["scopeRevision"])
    rows = page.get_by_test_id("device-row")
    expect(rows).to_have_count(1)
    expect(rows).to_contain_text(DEVICES["pc1"])
    change(page, lambda: page.get_by_test_id("search").fill("Office"), {"q": "Office"})
    check_chips(page, expect, {"q": "Office"})
    change(page, lambda: chip(page, "q").press("Enter"), {})
    check_chips(page, expect, {})
    expect(rows).to_have_count(1)
    expect(rows).to_contain_text(DEVICES["pc1"])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True, help="Fresh synthetic fixture server.json")
    parser.add_argument("--chrome", action="store_true", help="Use installed Chrome")
    args = parser.parse_args()

    from playwright.sync_api import Error, expect, sync_playwright

    path = args.config.resolve(strict=True)
    config = json.loads(path.read_text(encoding="utf-8"))
    provider = json.loads(path.with_name("provider.json").read_text(encoding="utf-8"))
    pins = ",".join(spki_pin(cert) for cert in (config["tls"]["cert"], provider["cert"]))
    stage = "browser startup"
    try:
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(
                channel="chrome" if args.chrome else "chromium",
                args=[f"--ignore-certificate-errors-spki-list={pins}"],
            )
            try:
                stage = "PRD-86 administrator filters and synthetic IME"
                check_admin(browser.new_page(viewport=VIEWPORT), config["origin"], expect)
                stage = "PRD-86 viewer scope"
                check_viewer(browser.new_page(viewport=VIEWPORT), config["origin"], expect)
                stage = "PRD-158 search IME"
                check_search_ime(browser.new_page(viewport=IME_VIEWPORT), config["origin"], expect)
                stage = "PRD-158 detail IME Escape"
                check_detail_ime(browser.new_page(viewport=IME_VIEWPORT), config["origin"], expect)
            finally:
                browser.close()
    except DetailImeFailure as failure:
        raise SystemExit(f"FAIL active filters during {stage}: {failure}") from None
    except (Error, AssertionError, RuntimeError):
        raise SystemExit(f"FAIL active filters during {stage}") from None
    print("PASS PRD-86 active filters, keyboard focus, synthetic IME, viewer limits at 390px "
          "and PRD-158 synthetic search IME and detail Escape at 320px")


if __name__ == "__main__":
    main()
