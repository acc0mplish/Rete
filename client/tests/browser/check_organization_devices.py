"""Exercise the opt-in OrganizationView device panel via a private synthetic fixture."""

import os
import re
import sys
from importlib import import_module
from pathlib import Path

if not __debug__ or "PYTHONOPTIMIZE" in os.environ:
    raise SystemExit("Assertions required. Remove -O/-OO and unset PYTHONOPTIMIZE.")

sys.dont_write_bytecode = True

from playwright.sync_api import expect

from check_organization_access import CLIENT, HTML

PRIVATE = Path(__file__).resolve().with_name("scoped-devices")
ORIGIN = "http://rete-scoped-devices.invalid"
DENIED = {401, 403, 404, 409}


def start(page, exchange, lang):
    initial = exchange("request", command={"action": "list", "query": ""})
    assert initial["status"] == 200, "Fixture initial list denied"
    snapshot = initial["body"]
    rows = {row["id"]: row for row in snapshot["rows"]}
    assert set(rows) == {"alpha", "beta"} and rows["alpha"]["name"] == rows["beta"]["name"]
    assert all((row["siteId"], row["groupId"]) == ("s1", "group-1") for row in rows.values())
    calls = []

    def request(source, command):
        assert source["frame"] == page.main_frame
        response = exchange("request", command=command)
        calls.append((command, response["status"]))
        return response

    page.expose_binding("requestScopedDevice", request)
    page.goto(f"{ORIGIN}/?lang={lang}")
    page.evaluate("snapshot => devices.bind(snapshot)", snapshot)
    return snapshot, rows, calls


def clear(page):
    expect(page.locator('[data-testid^="scoped-row-"], [data-testid="scoped-detail"], '
                        '[data-testid="scoped-preview"]')).to_have_count(0)


def contains(locator, value):
    pattern = re.compile(r"(?<![\w-])" + re.escape(value) + r"(?![\w-])")
    expect(locator.get_by_text(pattern)).to_have_count(1)


def keyboard(control):
    control.focus()
    expect(control).to_be_focused()
    control.press("Enter")


def check_layout(panel):
    assert panel.evaluate("""element => {
        const page = document.documentElement;
        const rect = element.getBoundingClientRect();
        return page.scrollWidth <= page.clientWidth + 1 &&
          element.scrollWidth <= element.clientWidth + 1 &&
          rect.left >= -1 && rect.right <= page.clientWidth + 1;
    }"""), "Scoped device panel overflows"
    expect(panel.locator("dl, a[download]")).to_have_count(0)


def check_panel(page, exchange, lang, screenshot):
    snapshot, rows, calls = start(page, exchange, lang)
    get = page.get_by_test_id
    panel = get("scoped-devices")
    for options in ({"provider": False}, {"refreshing": True}, {"clients": False},
                    {"organization": False}, {"role": "owner"}, {"role": "viewer"}):
        page.evaluate("options => devices.mount(options)", options)
        expect(get("organization")).to_be_visible()
        expect(panel).to_have_count(0)
    assert page.evaluate("devices.commands") == [], "Disabled panel issued a command"
    page.evaluate("devices.mount()")
    expect(page.locator("html")).to_have_attribute("lang", lang)
    alpha, beta, status, search, reload = map(get, (
        "scoped-row-alpha", "scoped-row-beta", "scoped-status", "scoped-search", "scoped-reload",
    ))
    for identifier, locator in (("alpha", alpha), ("beta", beta)):
        expect(panel.locator("ul > li").and_(locator)).to_be_visible()
        expect(locator).to_contain_text(rows[identifier]["name"])
        for value in (identifier, "s1", "group-1"):
            contains(locator, value)
        expect(get(f"scoped-open-{identifier}")).to_have_accessible_name(re.compile(identifier))
    expect(search).to_have_accessible_name(re.compile(r"\S"))
    expect(status).to_contain_text(re.compile("2"))
    expect(panel.locator('[role="status"], [aria-live]:not([aria-live="off"])').first).to_be_visible()
    copy = status.inner_text() + " " + panel.inner_text()
    check_layout(panel)
    search.fill("no-such-scoped-device")
    search.focus()
    search.dispatch_event("compositionstart")
    before_composition = page.evaluate("devices.commands.length")
    search.press("Enter")
    search.dispatch_event("compositionend")
    assert page.evaluate("devices.commands.length") == before_composition, "IME confirmation submitted search"
    keyboard(search)
    expect(status).to_have_text({"en": "No matching devices.", "ko": "조건에 맞는 기기가 없습니다."}[lang])
    clear(page)
    assert calls[-1] == ({"action": "list", "query": "no-such-scoped-device"}, 200)
    search.fill("alpha")
    search.press("Tab")
    expect(get("scoped-submit")).to_be_focused()
    page.keyboard.press("Enter")
    expect(alpha).to_be_visible()
    expect(beta).to_have_count(0)
    assert calls[-1] == ({"action": "list", "query": "alpha"}, 200)
    keyboard(get("scoped-open-alpha"))
    detail = get("scoped-detail")
    contains(detail, "alpha")
    expect(detail.locator("ul > li")).to_have_count(1)
    expect(detail.get_by_role("heading")).to_be_focused()
    assert calls[-1] == ({"action": "detail", "id": "alpha"}, 200)
    search.fill("")
    keyboard(search)
    expect(beta).to_be_visible()
    before_reload = len(calls)
    keyboard(reload)
    page.wait_for_function("n => devices.responses.length > n", arg=before_reload)
    expect(beta).to_be_visible()
    assert calls[before_reload:] == [({"action": "list", "query": ""}, 200)]
    keyboard(get("scoped-open-beta"))
    contains(detail, "beta")
    expect(detail.locator("ul > li")).to_have_count(1)
    assert calls[-1] == ({"action": "detail", "id": "beta"}, 200)
    assert all(command["action"] != "export" for command, _ in calls)
    assert snapshot["canExport"] is True, "Synthetic fixture must authorize preview"
    keyboard(get("scoped-export"))
    preview = get("scoped-preview")
    preview_rows = preview.locator("ul > li")
    expect(preview_rows).to_have_count(2)
    for identifier, device in rows.items():
        row = preview_rows.filter(has=page.get_by_text(f"ID {identifier}", exact=True))
        expect(row).to_have_count(1)
        for value in device.values():
            contains(row, value)
    expect(preview.get_by_role("heading")).to_be_focused()
    assert [call for call in calls if call[0]["action"] == "export"] == [({"action": "export"}, 200)]
    check_layout(panel)
    if screenshot:
        with screenshot.open("xb") as output:
            output.write(page.screenshot(animations="disabled"))
    assert exchange("revoke") == {"revoked": True}
    keyboard(reload)
    page.wait_for_function("devices.responses.at(-1) >= 400")
    clear(page)
    expect(get("scoped-export")).to_have_count(0)
    assert calls[-1][1] in DENIED, "Revoked fixture still granted a request"
    return copy


def check_late_denial(page, exchange, lang):
    snapshot, _, calls = start(page, exchange, lang)
    page.evaluate("devices.mount()")
    get = page.get_by_test_id
    expect(get("scoped-row-alpha")).to_be_visible()
    assert exchange("revoke") == {"revoked": True}
    page.evaluate("devices.delay()")
    keyboard(get("scoped-reload"))
    page.wait_for_function("devices.pending() && devices.responses.at(-1) >= 400")
    long_name = "SyntheticReplacement" * 9
    replacement = {
        **snapshot, "principalId": "replacement-admin", "scopeRevision": "replacement-revision",
        "canExport": False,
        "rows": [{"id": "replacement", "name": long_name, "siteId": "s1", "groupId": "group-1"}],
    }
    page.evaluate("snapshot => devices.replace(snapshot)", replacement)
    expect(get("scoped-row-alpha")).to_have_count(0)
    expect(get("scoped-row-beta")).to_have_count(0)
    row = get("scoped-row-replacement")
    expect(row).to_contain_text(long_name)
    expect(get("scoped-export")).to_have_count(0)
    assert calls[-1][1] in DENIED
    page.evaluate("""async () => {
        devices.release();
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }""")
    assert page.evaluate("devices.delivered()") == {"status": calls[-1][1], "aborted": True}
    expect(row).to_be_visible()
    check_layout(get("scoped-devices"))


if __name__ == "__main__":
    sys.path.insert(0, str(PRIVATE))
    import_module("run_browser").main(CLIENT, HTML, ORIGIN, PRIVATE, check_panel, check_late_denial)
