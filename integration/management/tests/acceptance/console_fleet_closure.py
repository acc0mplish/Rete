"""Acceptance: fleet closure — action tab stays selected at zero, explicit All switch, and column sort requests."""
import re
from urllib.parse import parse_qs, urlsplit

_CLIENTS = "/api/management/clients"
_ACTION = '[data-testid="fleet-tab-attention"], [data-testid="fleet-tab-below"]'
_ROW = "table.rc-table tbody tr.rc-row"
_SORT_TARGETS = (("os", "header"), ("group", "header"), ("status", "header"))
_ARROWS = {"asc": "↑", "desc": "↓"}
_SORT = 'button.rc-sort[data-sort="%s"][data-sort-surface="%s"]'
_SORT_FIELDS = ("sort", "sortby", "sort_by", "sortfield", "sort_field")
_DIRECTION_FIELDS = ("direction", "dir", "sortdir", "sort_dir", "sortdirection", "sort_direction", "order")
_RESULTS = '.rc-fleet .rc-device-results'

def _is_clients_request(request):
    return request.method in ("GET", "POST") and urlsplit(request.url).path.endswith(_CLIENTS)

def _sort_control(page, key, surface):
    return page.locator(_SORT % (key, surface))

def _assert_sort_request(request, key, direction, origin):
    assert request.method in ("GET", "POST"), "sort request method"
    parts = urlsplit(request.url)
    assert (not origin or request.url.startswith(origin.rstrip("/") + "/")) and parts.path.endswith(_CLIENTS), "sort request target"
    flat = {k.lower(): (v[0] if v else "") for k, v in parse_qs(parts.query, keep_blank_values=True).items()}
    sort_values = {flat[k].strip().lower() for k in _SORT_FIELDS if flat.get(k, "").strip()}
    assert len(sort_values) == 1, "sort key in query"
    field, sep, attached = sort_values.pop().partition(":")
    assert field == key.lower(), "sort key in query"
    if sep:
        assert attached in ("asc", "desc"), "sort direction in query"
    explicit = {flat[k].strip().lower() for k in _DIRECTION_FIELDS if flat.get(k, "").strip()}
    assert len(explicit) <= 1, "single sort direction in query"
    directions = [v for v in (attached if sep else None, explicit.pop() if explicit else None) if v is not None]
    assert directions and all(value == direction for value in directions), "sort direction in query"

def _assert_sort_state(page, key, direction, surface):
    selector, arrow = _SORT % (key, surface), _ARROWS[direction]
    page.wait_for_function(
        "([s, a]) => { const b = document.querySelector(s), i = b && b.querySelector('.rc-arrow'), th = b && b.closest('th');"
        " return !!b && b.getAttribute('data-active') === 'true' && (i ? i.textContent.trim() : '') === a && (!th || th.getAttribute('aria-sort') === (a === '↑' ? 'ascending' : 'descending')); }",
        arg=[selector, arrow], timeout=15000)
    for k, sf in (("os", "bar"), ("os", "header"), ("group", "bar"), ("group", "header"), ("status", "bar"), ("status", "header")):
        control = _sort_control(page, k, sf)
        count = control.count()
        assert count <= 1, "duplicate sort control"
        if count == 0:
            assert sf != "header", "sort header control missing"
            continue
        icon = (control.locator(".rc-arrow").text_content() or "").strip()
        assert (control.get_attribute("data-active") == "true") == (k == key), "sort active state"
        assert icon == (arrow if k == key else "↕"), "sort icon state"

def _sort_once(page, origin, key, surface, current):
    direction = "desc" if current == "asc" else "asc"
    control = _sort_control(page, key, surface)
    with page.expect_request(_is_clients_request, timeout=15000) as sent:
        control.click()
    _assert_sort_request(sent.value, key, direction, origin)
    _assert_sort_state(page, key, direction, surface)
    return direction

def check_fleet_closure(page, origin, expect):
    page.set_viewport_size({"width": 1280, "height": 720})
    assert "#/console/devices" in page.url, "devices route"
    page.wait_for_function(
        "() => { const t = document.querySelector('[data-testid=\"fleet-tab-attention\"], [data-testid=\"fleet-tab-below\"]');"
        " const c = t && t.querySelector('[data-testid^=\"fleet-count-\"]'); return !!c && c.textContent.trim() === '0'; }",
        timeout=15000)
    action = page.locator(_ACTION)
    unknown = page.locator('[data-testid="fleet-attention-unknown"]')
    unknown.wait_for(state="visible", timeout=15000)
    assert action.count() == 1 and re.search(r"unknown|미확인", unknown.inner_text()), "action tab unknown indicator"
    assert action.get_attribute("aria-selected") == "true", "action selected on zero"
    assert action.locator('[data-testid^="fleet-count-"]').text_content().strip() == "0", "action count stays zero"
    all_tab = page.locator('[data-testid="fleet-tab-all"]')
    assert all_tab.count() == 1, "all tab"
    with page.expect_request(_is_clients_request, timeout=15000) as listed:
        all_tab.click()
    assert listed.value.method in ("GET", "POST"), "list request method"
    page.wait_for_function(
        "() => { const a = document.querySelector('[data-testid=\"fleet-tab-all\"]');"
        " const t = document.querySelector('[data-testid=\"fleet-tab-attention\"], [data-testid=\"fleet-tab-below\"]');"
        " return !!a && a.getAttribute('aria-selected') === 'true' && !!t && t.getAttribute('aria-selected') === 'false'; }",
        timeout=15000)
    list_toggle = page.locator('[data-testid="fleet-view-list"]')
    if list_toggle.get_attribute("aria-pressed") != "true":
        list_toggle.click()
    page.wait_for_function("(row) => document.querySelectorAll(row).length >= 7", arg=_ROW, timeout=15000)
    assert list_toggle.get_attribute("aria-pressed") == "true", "list view selected"
    rows = page.locator(_ROW)
    total = rows.count()
    assert total >= 7, "at least seven device rows"
    for index in range(total):
        row = rows.nth(index)
        assert row.locator("td.rc-col-check input.rc-cb").count() == 1, "row checkbox"
        assert row.locator("button.rc-dev .rc-name").inner_text().strip() != "", "row device name"
        assert row.locator("button.rc-dev .rc-os svg").count() == 1, "row os icon"
        for cell_selector in ("td.rc-col-group", "td.rc-col-time", "td.rc-col-version", "td.rc-col-status"):
            cell = row.locator(cell_selector)
            assert cell.count() == 1 and cell.inner_text().strip() != "", "complete row cell"
    page.wait_for_function(
        "() => {"
        " const results = document.querySelector('.rc-fleet .rc-device-results');"
        " if (!results) return false;"
        " const head = results.querySelector('thead');"
        " const rows = Array.from(results.querySelectorAll('tbody tr.rc-row')).slice(0, 7);"
        " if (!head || rows.length < 7) return false;"
        " const headBottom = head.getBoundingClientRect().bottom;"
        " const bottom = Math.min(results.getBoundingClientRect().bottom, window.innerHeight);"
        " return rows.every(row => {"
        "  const rect = row.getBoundingClientRect();"
        "  return rect.width > 0 && rect.height > 0 && rect.top >= headBottom - 0.5 && rect.bottom <= bottom + 0.5;"
        " });"
        "}",
        timeout=15000)
    assert page.locator(_RESULTS).count() == 1, "device results region"
    for key, surface in _SORT_TARGETS:
        control = _sort_control(page, key, surface)
        assert control.count() == 1, "sort header control count"
        control.wait_for(state="visible", timeout=15000)
        assert control.is_visible(), "sort header control visible"
        active = control.get_attribute("data-active") == "true"
        current = ("asc" if "↑" in (control.locator(".rc-arrow").text_content() or "") else "desc") if active else None
        current = _sort_once(page, origin, key, surface, current)
        _sort_once(page, origin, key, surface, current)
