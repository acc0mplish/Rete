#!/usr/bin/env python3
"""Return-selection and inner-scroll checks for the #192 local acceptance fixture.

The coordinator signs in a local organization administrator against the local
fixture (53 devices, 1280x720) and calls these helpers with the Playwright
`page`, the fixture `origin`, and `expect`. No real device is contacted.
"""

from check import require

FLEET = "#/console/devices"
AUDIT = "#/console/audit"
ORGANIZATION = "#/manage/organization"
CLIENTS = "#/manage/clients"
EXPECTED_DEVICES = 53
VIEWPORT = {"width": 1280, "height": 720}
CLIENTS_PATH = "/api/management/clients"
SESSION_PATH = "/api/management/me"

__all__ = [
    "FLEET",
    "AUDIT",
    "ORGANIZATION",
    "CLIENTS",
    "EXPECTED_DEVICES",
    "VIEWPORT",
    "check_selection_return",
    "check_organization_scroll",
]


def _attr(value: str) -> str:
    return value.replace("\\", "\\\\").replace('"', '\\"')


def _is_clients_query(response) -> bool:
    if response.request.method != "GET":
        return False
    path = response.url.split("?", 1)[0].rstrip("/")
    return path.endswith(CLIENTS_PATH)


def _is_session_revalidation(response) -> bool:
    if response.request.method != "GET":
        return False
    path = response.url.split("?", 1)[0].rstrip("/")
    return path.endswith(SESSION_PATH)


def _wait_until(page, script: str, arg=None, timeout_ms: int = 5000) -> bool:
    elapsed = 0
    while elapsed <= timeout_ms:
        value = page.evaluate(script, arg) if arg is not None else page.evaluate(script)
        if value:
            return True
        page.wait_for_timeout(50)
        elapsed += 50
    return False


def _content_box(page):
    return page.evaluate(
        """() => {
            const content = document.querySelector('.rc-content');
            if (!content) return null;
            const rect = content.getBoundingClientRect();
            return {
                top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right,
                scrollTop: content.scrollTop, scrollHeight: content.scrollHeight,
                clientHeight: content.clientHeight
            };
        }"""
    )


def _element_box(page, selector: str):
    return page.evaluate(
        """(selector) => {
            const element = document.querySelector(selector);
            if (!element) return null;
            const rect = element.getBoundingClientRect();
            const style = window.getComputedStyle(element);
            return {
                top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right,
                width: rect.width, height: rect.height,
                visible: rect.width > 0 && rect.height > 0
                    && style.display !== 'none' && style.visibility !== 'hidden'
            };
        }""",
        selector,
    )


def _prepare_all_devices(page, expect):
    """Select the All tab explicitly and wait for the first page of the 53-device fixture."""
    tab = page.get_by_test_id("fleet-tab-all")
    expect(tab).to_be_visible()
    ready = _wait_until(
        page,
        """() => {
            const stage = document.querySelector('.rc-fleet-stage');
            const all = document.querySelector('[data-testid="fleet-tab-all"]');
            const count = document.querySelector('[data-testid="fleet-count-all"]');
            if (!stage || !all || !count) return false;
            if (stage.getAttribute('aria-busy') === 'true') return false;
            const label = (count.textContent || '').trim();
            return label !== '' && label !== '—';
        }""",
        timeout_ms=30000,
    )
    require(ready, "fleet list did not settle before selecting the All tab")

    if tab.get_attribute("aria-selected") == "true":
        tab.click()
    else:
        with page.expect_response(_is_clients_query, timeout=30000) as query:
            tab.click()
        require(query.value.status == 200, f"All tab device query returned HTTP {query.value.status}")

    expect(tab).to_have_attribute("aria-selected", "true")
    expect(page.locator(".rc-fleet-stage")).to_have_attribute("aria-busy", "false")
    expect(page.get_by_test_id("fleet-count-all")).to_have_text(str(EXPECTED_DEVICES))
    rows = page.locator(".rc-fleet .rc-device-results button[data-device-id]:visible")
    expect(rows.nth(1)).to_be_visible()
    return rows


def check_selection_return(page, origin, expect):
    """All tab -> second visible device -> Audit log -> browser back.

    History back must revalidate the current administrator role, then restore
    the exact explicitly selected second device (and its inspector), not the
    default first row.
    """
    page.set_viewport_size(VIEWPORT)
    page.goto(origin + "/" + FLEET)
    expect(page.locator(".rc-fleet")).to_be_visible()

    rows = _prepare_all_devices(page, expect)
    first = rows.nth(0)
    second = rows.nth(1)
    expect(first).to_be_visible()
    expect(second).to_be_visible()
    first_id = first.get_attribute("data-device-id")
    device_id = second.get_attribute("data-device-id")
    device_name = second.locator(".rc-name").inner_text().strip()
    require(bool(first_id and device_id and first_id != device_id), "fleet did not expose two distinct visible devices")
    require(bool(device_name), "second visible device has no name")

    second.click()
    expect(second).to_have_attribute("aria-pressed", "true")
    expect(first).to_have_attribute("aria-pressed", "false")
    selected = page.locator(".rc-fleet .rc-row[data-selected='true']")
    expect(selected).to_have_count(1)
    expect(selected.locator("button.rc-dev").first).to_have_attribute("data-device-id", device_id)
    inspector_title = page.locator(".rc-fleet-inspector .rc-title")
    expect(inspector_title).to_be_visible()
    expect(inspector_title).to_have_text(device_name)

    audit_link = page.locator(f'.rc-sidebar a[href="{AUDIT}"]').first
    expect(audit_link).to_be_visible()
    audit_link.click()
    expect(page).to_have_url(origin + "/" + AUDIT)
    expect(page.locator('.rc-page[data-route="audit"]')).to_be_visible()

    with page.expect_response(_is_session_revalidation, timeout=30000) as revalidated:
        page.go_back()
    role_response = revalidated.value
    require(role_response.status == 200, f"role revalidation returned HTTP {role_response.status}")
    session = role_response.json()
    require(
        isinstance(session, dict)
        and isinstance(session.get("principal"), dict)
        and session["principal"].get("role") == "admin"
        and isinstance(session.get("permissions"), dict)
        and session["permissions"].get("organization") is True,
        "history back did not revalidate the current administrator role",
    )

    expect(page).to_have_url(origin + "/" + FLEET)
    expect(page.locator(".rc-shell")).to_be_visible()
    expect(page.get_by_test_id("console-forbidden")).to_have_count(0)
    expect(page.locator(".rc-fleet")).to_be_visible()
    expect(page.get_by_test_id("fleet-tab-all")).to_have_attribute("aria-selected", "true")

    restored = page.locator(
        f'.rc-fleet .rc-device-results button[data-device-id="{_attr(device_id)}"]'
    ).first
    expect(restored).to_be_visible()
    expect(restored).to_have_attribute("aria-pressed", "true")
    restored_row = page.locator(".rc-fleet .rc-row[data-selected='true']")
    expect(restored_row).to_have_count(1)
    expect(restored_row.locator("button.rc-dev").first).to_have_attribute("data-device-id", device_id)
    restored_visible = page.locator(".rc-fleet .rc-device-results button[data-device-id]:visible")
    expect(restored_visible.first).to_be_visible()
    default_row = restored_visible.first
    expect(default_row).to_have_attribute("aria-pressed", "false")
    require(
        default_row.get_attribute("data-device-id") != device_id,
        "history back selected the default first device instead of the chosen second device",
    )
    restored_title = page.locator(".rc-fleet-inspector .rc-title")
    expect(restored_title).to_be_visible()
    expect(restored_title).to_have_text(device_name)


def _organization_layout(page):
    return page.evaluate(
        """() => {
            const content = document.querySelector('.rc-content');
            if (!content) return null;
            const c = content.getBoundingClientRect();
            const jumps = [];
            for (const button of document.querySelectorAll('[data-testid^="org-jump-"]')) {
                const testid = button.getAttribute('data-testid') || '';
                const key = testid.slice('org-jump-'.length);
                const controls = button.getAttribute('aria-controls');
                const target = controls ? document.getElementById(controls) : null;
                if (!target) continue;
                const targetRect = target.getBoundingClientRect();
                jumps.push({
                    key: key,
                    testid: testid,
                    targetTestId: target.getAttribute('data-testid') || ('org-target-' + key),
                    targetTop: targetRect.top,
                    belowFold: targetRect.top >= c.bottom - 8
                });
            }
            return {top: c.top, bottom: c.bottom, height: c.height, jumps: jumps};
        }"""
    )


def check_organization_scroll(page, origin, expect):
    """Exercise inner .rc-content scrolling for the advanced routes.

    The organization page's task shortcuts must scroll the inner .rc-content
    container (preferring advanced enrollment when present), move focus to the
    destination with its top inside the visible content viewport, and return
    focus and visibility to the shortcut. The advanced clients assignment list
    then opens a below-fold device detail and returns focus to the same visible
    row inside .rc-content.
    """
    page.set_viewport_size(VIEWPORT)
    page.goto(origin + "/" + ORGANIZATION)
    expect(page.locator(".rc-content")).to_be_visible()
    expect(page.get_by_test_id("organization")).to_be_visible()
    expect(page.get_by_test_id("org-jumps")).to_be_visible()

    page.evaluate(
        """() => {
            const content = document.querySelector('.rc-content');
            if (!content) return;
            content.scrollTo({top: 0, behavior: 'instant'});
            content.scrollTop = 0;
        }"""
    )
    layout = _organization_layout(page)
    require(bool(layout and layout["jumps"]), "organization task shortcuts are unavailable in the console shell")
    below_fold = [jump for jump in layout["jumps"] if jump["belowFold"]]
    require(bool(below_fold), "organization page does not extend below .rc-content to exercise inner scrolling")
    preferred = ("enrollment", "onboarding", "retired", "service", "receipts", "review", "health", "members", "asset")
    chosen = next((jump for key in preferred for jump in below_fold if jump["key"] == key), None)
    if chosen is None:
        chosen = max(below_fold, key=lambda jump: jump["targetTop"])

    before = _content_box(page)
    jump = page.get_by_test_id(chosen["testid"])
    expect(jump).to_be_visible()
    jump.click()
    target_testid = chosen["targetTestId"]
    target = page.get_by_test_id(target_testid)
    expect(target).to_be_visible()

    focused = _wait_until(
        page,
        """(targetTestId) => {
            const target = document.querySelector('[data-testid="' + targetTestId + '"]');
            const active = document.activeElement;
            return !!target && !!active && (active === target || target.contains(active));
        }""",
        arg=target_testid,
    )
    require(focused, f"organization shortcut {chosen['key']} did not focus its destination")
    scrolled = _wait_until(
        page,
        """(previous) => {
            const content = document.querySelector('.rc-content');
            return !!content && content.scrollTop > previous;
        }""",
        arg=before["scrollTop"],
    )
    require(scrolled, "organization shortcut did not scroll the inner .rc-content container")

    metrics = _content_box(page)
    target_box = _element_box(page, f'[data-testid="{_attr(target_testid)}"]')
    require(metrics is not None and target_box is not None, "organization scroll target is missing")
    require(bool(target_box["visible"]), "organization scroll target is hidden")
    require(
        target_box["top"] >= metrics["top"] - 2 and target_box["top"] <= metrics["bottom"] - 24,
        "organization scroll target is not positioned inside the visible .rc-content viewport",
    )

    return_button = target.get_by_test_id("org-return")
    expect(return_button).to_be_visible()
    return_button.click()
    expect(page.get_by_test_id("org-return")).to_have_count(0)
    returned_focus = _wait_until(
        page,
        """(jumpTestId) => {
            const active = document.activeElement;
            return !!active && !!active.getAttribute && active.getAttribute('data-testid') === jumpTestId;
        }""",
        arg=chosen["testid"],
    )
    require(returned_focus, f"returning from {chosen['key']} did not restore focus to its shortcut")
    metrics = _content_box(page)
    jump_box = _element_box(page, f'[data-testid="{_attr(chosen["testid"])}"]')
    require(metrics is not None and jump_box is not None, "organization shortcut is missing after returning")
    require(bool(jump_box["visible"]), "organization shortcut is hidden after returning")
    require(
        jump_box["top"] >= metrics["top"] - 2 and jump_box["bottom"] <= metrics["bottom"] + 2,
        "organization shortcut is not visible inside .rc-content after returning",
    )

    page.goto(origin + "/" + CLIENTS)
    expect(page.locator(".rc-content")).to_be_visible()
    expect(page.locator(".rete-ms")).to_be_visible()
    loaded = _wait_until(
        page,
        """() => {
            const rows = document.querySelectorAll('.rc-content [data-testid="device-row"] [data-testid="open-device"]');
            const content = document.querySelector('.rc-content');
            return rows.length >= 2 && !!content;
        }""",
        timeout_ms=30000,
    )
    require(loaded, "advanced clients list did not load inside the console shell")

    picked = page.evaluate(
        """() => {
            const content = document.querySelector('.rc-content');
            const buttons = Array.from(document.querySelectorAll(
                '.rc-content [data-testid="device-row"] [data-testid="open-device"]'
            ));
            if (!content || buttons.length === 0) return null;
            const c = content.getBoundingClientRect();
            let index = buttons.findIndex(button => button.getBoundingClientRect().top >= c.bottom - 8);
            if (index < 0) index = buttons.length - 1;
            return {index: index, count: buttons.length, name: (buttons[index].textContent || '').trim()};
        }"""
    )
    require(
        picked is not None and picked["count"] >= 2 and bool(picked["name"]),
        "advanced clients list did not expose a selectable device",
    )
    buttons = page.locator('.rc-content [data-testid="device-row"] [data-testid="open-device"]')
    row_button = buttons.nth(picked["index"])
    expect(row_button).to_be_visible()
    row_button.evaluate(
        """el => {
            const content = document.querySelector('.rc-content');
            if (!content) return;
            const cr = content.getBoundingClientRect();
            const br = el.getBoundingClientRect();
            content.scrollTo({
                top: Math.max(0, content.scrollTop + br.top - cr.top - (cr.height / 2) + (br.height / 2)),
                behavior: 'instant'
            });
        }"""
    )
    before = _content_box(page)
    require(before is not None and before["scrollTop"] > 0, "advanced clients list did not scroll inside .rc-content")
    pre_box = row_button.evaluate(
        """el => {
            const r = el.getBoundingClientRect();
            return {top: r.top, bottom: r.bottom, width: r.width, height: r.height};
        }"""
    )
    require(
        pre_box["width"] > 0 and pre_box["height"] > 0
        and pre_box["top"] >= before["top"] - 2 and pre_box["bottom"] <= before["bottom"] + 2,
        "selected advanced client row is not visible inside .rc-content before opening detail",
    )

    device_name = picked["name"]
    row_button.click()
    dialog = page.locator("dialog.rete-ms-detail")
    expect(dialog).to_be_visible()
    detail = page.get_by_test_id("detail")
    expect(detail).to_be_visible()
    expect(detail.locator("h2").first).to_have_text(device_name)

    close = page.locator("dialog.rete-ms-detail [data-testid='close-detail']")
    expect(close).to_be_visible()
    close.click()
    expect(page.get_by_test_id("detail")).to_have_count(0)
    expect(page).to_have_url(origin + "/" + CLIENTS)

    restored_rows = page.locator('.rc-content [data-testid="device-row"]')
    expect(restored_rows.first).to_be_visible()
    restored = restored_rows.nth(picked["index"]).get_by_test_id("open-device")
    expect(restored).to_be_visible()
    expect(restored).to_have_text(device_name)
    expect(restored).to_be_focused()
    metrics = _content_box(page)
    restored_box = restored.evaluate(
        """el => {
            const r = el.getBoundingClientRect();
            return {top: r.top, bottom: r.bottom, width: r.width, height: r.height};
        }"""
    )
    require(metrics is not None, "console content container is missing after returning from detail")
    require(
        restored_box["width"] > 0 and restored_box["height"] > 0
        and restored_box["top"] >= metrics["top"] - 2 and restored_box["bottom"] <= metrics["bottom"] + 2,
        "returned advanced client row is not visible inside .rc-content",
    )
