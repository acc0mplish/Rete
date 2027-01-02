"""Acceptance: organization department mapping in analytics, separate from device group stats."""
import copy
import json
import re
import time
from urllib.parse import urlsplit

_CONSOLE_PATH = "/api/management/console"
_ANALYTICS = '.ins-root[data-mode="analytics"]'
_NOTE_RE = re.compile(
    r"(?:organi[sz]ation(?:al)?\s+)?department\s+mapping\s+(?:is\s+)?"
    r"(?:unavailable|not\s+available|missing|not\s+provided)"
    r"|(?:no|lacks?|without)\s+(?:an?\s+)?(?:organi[sz]ation(?:al)?\s+)?department\s+mapping"
    r"|(?:organi[sz]ation(?:al)?\s+)?department\s+mapping\s+unavailable",
    re.I,
)

# Legacy device group stats and mapped organization departments intentionally differ
# in labels and counts so the two surfaces cannot be confused with each other.
DEVICE_GROUPS = (
    {"id": "grp-field", "label": "Device Group Field", "normal": 8, "unknown": 1, "overdue": 1, "total": 10},
    {"id": "grp-studio", "label": "Device Group Studio", "normal": 3, "unknown": 2, "overdue": 0, "total": 5},
)
DEPARTMENTS = (
    {"id": "dept-helios", "label": "Department Helios", "normal": 11, "unknown": 3, "overdue": 2, "total": 16},
    {"id": "dept-meridian", "label": "Department Meridian", "normal": 5, "unknown": 4, "overdue": 1, "total": 10},
    {"id": "unassigned", "label": "Unassigned", "normal": 2, "unknown": 3, "overdue": 1, "total": 6},
)
_SEGMENTS = (
    ("normal", "Normal", "ins-bar-seg--normal"),
    ("unknown", "Unknown", "ins-bar-seg--unknown"),
    ("overdue", "Overdue", "ins-bar-seg--overdue"),
)


def _is_local_console_analytics(request, origin):
    if request.method != "POST":
        return False
    parts = urlsplit(request.url)
    base = urlsplit(origin.rstrip("/"))
    if (parts.scheme, parts.netloc) != (base.scheme, base.netloc):
        return False
    if parts.path != _CONSOLE_PATH:
        return False
    try:
        body = json.loads(request.post_data or "{}")
    except Exception:
        return False
    return isinstance(body, dict) and body.get("action") == "analytics.read"


def _rewrite_envelope(raw, include_departments):
    assert isinstance(raw, dict), "analytics response envelope"
    data = raw.get("data")
    assert isinstance(data, dict), "analytics response data envelope"
    original = copy.deepcopy(raw)
    updated = copy.deepcopy(raw)
    target = updated["data"]
    target["departments"] = [dict(entry) for entry in DEVICE_GROUPS]
    if include_departments:
        target["organizationDepartments"] = [dict(entry) for entry in DEPARTMENTS]
    else:
        target.pop("organizationDepartments", None)
    assert (
        {key: value for key, value in updated.items() if key != "data"}
        == {key: value for key, value in original.items() if key != "data"}
    ), "scope envelope or unrelated fields changed"
    for key, value in original["data"].items():
        if key not in ("departments", "organizationDepartments"):
            assert target.get(key) == value, f"unrelated analytics field {key!r} changed"
    return updated


def _ensure_english(page):
    page.wait_for_function(
        """() => {
            const visible = (el) => {
                const rect = el.getBoundingClientRect();
                const style = getComputedStyle(el);
                return rect.width > 0 && rect.height > 0 && style.display !== 'none'
                    && style.visibility !== 'hidden' && style.opacity !== '0';
            };
            return [...document.querySelectorAll('.rc-header .rc-actions button[title]')]
                .filter(visible)
                .some((el) => el.title === '한국어' || el.title === 'English');
        }""",
        timeout=15000,
    )
    offer_english = page.locator('.rc-header .rc-actions button[title="English"]:visible')
    if offer_english.count() > 0:
        offer_english.first.click()
        page.wait_for_function(
            """() => {
                const visible = (el) => {
                    const rect = el.getBoundingClientRect();
                    const style = getComputedStyle(el);
                    return rect.width > 0 && rect.height > 0 && style.display !== 'none'
                        && style.visibility !== 'hidden' && style.opacity !== '0';
                };
                return [...document.querySelectorAll('.rc-header .rc-actions button[title]')]
                    .filter(visible)
                    .some((el) => el.title === '한국어');
            }""",
            timeout=15000,
        )


def _visible_sections(page):
    sections = page.locator(f"{_ANALYTICS} section")
    result = []
    for index in range(sections.count()):
        section = sections.nth(index)
        try:
            if not section.is_visible():
                continue
            headings = [
                " ".join(text.split())
                for text in section.locator("h1, h2, h3, h4").all_inner_texts()
                if text.strip()
            ]
        except Exception:
            continue
        result.append((index, " ".join(headings), section))
    return result


def _find_section(page, include, exclude=None):
    matches = []
    for index, heading, section in _visible_sections(page):
        if not include.search(heading):
            continue
        if exclude is not None and exclude.search(heading):
            continue
        matches.append((index, heading, section))
    assert len(matches) == 1, (
        f"expected one analytics section matching {include.pattern!r}, "
        f"found {len(matches)}"
    )
    return matches[0]


def _section_rows(section):
    rows = section.locator("li.ins-dept")
    if rows.count() > 0:
        return rows
    return section.locator("ul:not(.ins-legend) > li")


def _row_for_label(section, label):
    rows = _section_rows(section)
    matches = []
    for index in range(rows.count()):
        row = rows.nth(index)
        if not row.is_visible():
            continue
        names = row.locator(".ins-dept-name")
        if names.count() == 1:
            name = " ".join(names.first.inner_text().split())
            if name == label:
                matches.append(row)
        elif label in " ".join(row.inner_text().split()):
            matches.append(row)
    assert len(matches) == 1, f"expected one row for {label!r}, found {len(matches)}"
    return matches[0]


def _assert_legend(section, context):
    legends = section.locator(".ins-legend")
    assert legends.count() == 1, f"{context} legend count"
    legend = legends.first
    assert legend.is_visible(), f"{context} legend visible"
    text = " ".join(legend.inner_text().split())
    for word in ("Normal", "Unknown", "Overdue"):
        assert re.search(rf"\b{word}\b", text), f"{context} legend missing {word}"


def _style_width(segment):
    style = segment.get_attribute("style") or ""
    match = re.search(r"(?:^|;)\s*width\s*:\s*([0-9]+(?:\.[0-9]+)?)%", style)
    assert match, f"bar segment width missing in style {style!r}"
    return float(match.group(1))


def _assert_stats_row(row, entry):
    label = entry["label"]
    text = " ".join(row.inner_text().split())
    assert label in text, f"row label {label!r}"
    for key, word, _ in _SEGMENTS:
        assert re.search(rf"\b{word}\s+{entry[key]:,}\b", text), (
            f"row {label!r} missing {word} {entry[key]}"
        )
    assert re.search(rf"\bTotal\s+{entry['total']:,}\b", text), (
        f"row {label!r} missing Total {entry['total']}"
    )
    bars = row.locator('[role="img"]')
    assert bars.count() == 1, f"row {label!r} bar count"
    bar = bars.first
    assert bar.is_visible(), f"row {label!r} bar visible"
    aria = " ".join((bar.get_attribute("aria-label") or "").split())
    assert label in aria, f"row {label!r} bar label"
    for key, _, _ in _SEGMENTS:
        assert re.search(rf"\b{key}\s+{entry[key]:,}\b", aria, re.I), (
            f"row {label!r} bar missing {key} {entry[key]}"
        )
    assert re.search(rf"\btotal\s+{entry['total']:,}\b", aria, re.I), (
        f"row {label!r} bar missing total {entry['total']}"
    )
    total = entry["total"]
    for key, _, class_name in _SEGMENTS:
        count = entry[key]
        segments = row.locator("." + class_name)
        if count <= 0:
            assert segments.count() == 0, f"row {label!r} unexpected {key} segment"
            continue
        assert segments.count() == 1, f"row {label!r} {key} segment count"
        segment = segments.first
        assert segment.is_visible(), f"row {label!r} {key} segment visible"
        expected = (count / total) * 100.0
        actual = _style_width(segment)
        assert abs(actual - expected) <= 0.2, (
            f"row {label!r} {key} bar width {actual} != {expected}"
        )


def _assert_rows(section, entries, context):
    rows = _section_rows(section)
    assert rows.count() == len(entries), (
        f"{context} row count {rows.count()} != {len(entries)}"
    )
    for entry in entries:
        _assert_stats_row(_row_for_label(section, entry["label"]), entry)


def _analytics_text(page):
    return " ".join(page.locator(_ANALYTICS).inner_text().split())


def _wait_for_intercept(page, state, previous):
    deadline = time.monotonic() + 15.0
    while state["intercepts"] <= previous:
        if state["error"] is not None:
            raise state["error"]
        if time.monotonic() >= deadline:
            raise AssertionError("analytics.read request was not intercepted")
        page.wait_for_timeout(50)


def check_department_mapping(page, origin, expect):
    page.set_viewport_size({"width": 1280, "height": 720})
    assert "#/console/devices" in page.url, "devices route"
    origin = origin.rstrip("/")
    _ensure_english(page)

    phase = {"include": True}
    state = {"intercepts": 0, "statuses": [], "error": None}

    def handler(route):
        request = route.request
        if not _is_local_console_analytics(request, origin):
            route.continue_()
            return
        try:
            state["intercepts"] += 1
            upstream = route.fetch()
            state["statuses"].append(upstream.status)
            assert upstream.status == 200, f"analytics.read returned HTTP {upstream.status}"
            updated = _rewrite_envelope(upstream.json(), phase["include"])
            route.fulfill(response=upstream, json=updated)
        except Exception as error:
            state["error"] = error
            try:
                route.abort()
            except Exception:
                pass

    pattern = re.compile(
        r"^" + re.escape(origin) + r"/api/management/console(?:\?.*)?$"
    )
    page.route(pattern, handler)
    try:
        page.goto(origin + "/#/console/analytics", wait_until="load")
        assert "#/console/analytics" in page.url, "analytics route"
        analytics = page.locator(_ANALYTICS)
        expect(analytics).to_be_visible(timeout=15000)

        _wait_for_intercept(page, state, 0)
        expect(analytics).to_contain_text(DEPARTMENTS[0]["label"], timeout=15000)
        expect(analytics).to_contain_text(DEPARTMENTS[1]["label"], timeout=15000)
        expect(analytics).to_contain_text(DEPARTMENTS[2]["label"], timeout=15000)
        expect(analytics).to_contain_text(DEVICE_GROUPS[0]["label"], timeout=15000)
        expect(analytics).to_contain_text(DEVICE_GROUPS[1]["label"], timeout=15000)

        group_index, _, group_section = _find_section(
            page,
            re.compile(r"device\s+group", re.I),
        )
        org_index, _, org_section = _find_section(
            page,
            re.compile(r"departments?|organi[sz]ation(?:al)?", re.I),
            re.compile(r"device\s+group", re.I),
        )
        assert group_index != org_index, "department and device group sections overlap"

        _assert_legend(group_section, "device group")
        _assert_legend(org_section, "organization department")
        _assert_rows(group_section, DEVICE_GROUPS, "device group")
        _assert_rows(org_section, DEPARTMENTS, "organization department")

        group_text = " ".join(group_section.inner_text().split())
        org_text = " ".join(org_section.inner_text().split())
        for entry in DEPARTMENTS:
            assert entry["label"] not in group_text, (
                f"department {entry['label']!r} leaked into device group stats"
            )
        for entry in DEVICE_GROUPS:
            assert entry["label"] not in org_text, (
                f"device group {entry['label']!r} leaked into department stats"
            )
        assert not _NOTE_RE.search(_analytics_text(page)), (
            "unavailable-mapping note shown while organization departments are present"
        )

        phase["include"] = False
        before_refresh = state["intercepts"]
        refresh = analytics.get_by_role("button", name="Refresh", exact=True)
        assert refresh.count() == 1 and refresh.is_visible(), "analytics refresh control"
        refresh.click()
        _wait_for_intercept(page, state, before_refresh)

        expect(analytics).to_contain_text(_NOTE_RE, timeout=15000)
        expect(analytics).not_to_contain_text(DEPARTMENTS[0]["label"], timeout=15000)
        expect(analytics).not_to_contain_text(DEPARTMENTS[1]["label"], timeout=15000)
        expect(analytics).not_to_contain_text(DEPARTMENTS[2]["label"], timeout=15000)

        _, _, fallback_groups = _find_section(
            page,
            re.compile(r"device\s+group", re.I),
        )
        _assert_legend(fallback_groups, "fallback device group")
        _assert_rows(fallback_groups, DEVICE_GROUPS, "fallback device group")
        fallback_text = _analytics_text(page)
        assert _NOTE_RE.search(fallback_text), "honest lack-of-mapping note missing"
        for entry in DEVICE_GROUPS:
            assert entry["label"] in fallback_text, (
                f"fallback is missing device group {entry['label']!r}"
            )
        for entry in DEPARTMENTS:
            assert entry["label"] not in fallback_text, (
                f"fallback unexpectedly shows department {entry['label']!r}"
            )
        assert state["error"] is None, f"analytics handler error: {state['error']}"
    except Exception:
        if state["error"] is not None:
            raise state["error"]
        raise
    finally:
        page.unroute(pattern, handler)

    assert state["intercepts"] >= 2, "analytics.read was not requested for both phases"
    assert state["statuses"] and all(status == 200 for status in state["statuses"]), (
        f"analytics.read statuses: {state['statuses']}"
    )
