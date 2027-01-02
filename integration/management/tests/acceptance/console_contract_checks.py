"""Regression checks for locked core modules and telemetry permission history."""

import json, re, time

from check import require

CONSOLE = "/api/management/console"
CORE = re.compile(r"^core\.")

def check_locked_module(page, origin, expect):
    page.goto(origin + "/#/console/modules")
    expect(page.locator(".rete-portal")).to_be_visible()
    rows = page.locator(".rc-cat-row")
    core_rows = rows.filter(has=page.locator("code.rc-cat-id", has_text=CORE))
    expect(core_rows.first).to_be_visible()
    # Actual core policy rows are those with a rendered effective state; skip
    # proposal-only entries that have no backed policy row.
    policy_rows = core_rows.filter(has=page.locator(".rc-cat-eff.is-on, .rc-cat-eff.is-off"))
    total = policy_rows.count()
    require(total > 0, "no actual core policy rows are rendered")
    for index in range(total):
        core = policy_rows.nth(index)
        expect(core).to_be_visible()
        for selector in (".is-enable [role=switch]", ".is-enforce [role=switch]"):
            switches = core.locator(selector)
            require(switches.count() > 0, f"core policy row is missing {selector}")
            for switch_index in range(switches.count()):
                expect(switches.nth(switch_index)).to_be_disabled()
        personal = core.locator(".rc-cat-control.is-personal")
        if personal.count():
            switches = personal.locator('[role="switch"]')
            require(switches.count() > 0, "personal control is missing its switch")
            for switch_index in range(switches.count()):
                expect(switches.nth(switch_index)).to_be_disabled()
            buttons = personal.locator("button")
            for button_index in range(buttons.count()):
                expect(buttons.nth(button_index)).to_be_disabled()

def check_device_history(page, origin, expect):
    url = origin + CONSOLE
    event_filter = "event:permissions-requested"
    state = {
        "target": None, "requested": None, "applied": None,
        "lastAt": None, "forbidden": False,
    }

    def iso_from_ms(value):
        seconds, millis = divmod(int(value), 1000)
        return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(seconds)) + f".{millis:03d}Z"

    def versions_for(history):
        used = set()
        for entry in history:
            if not isinstance(entry, dict):
                continue
            for key in ("version", "requestedVersion", "appliedVersion"):
                value = entry.get(key)
                if isinstance(value, int) and not isinstance(value, bool):
                    used.add(value)
        for requested in range(999, 9, -1):
            applied = requested - 1
            if requested not in used and applied not in used and applied > 0:
                return requested, applied
        return 999, 998

    def has_version_labels(text, requested, applied):
        en_requested = re.search(rf"Requested\s*(?:version\s*)?[:=]?\s*v{requested}(?!\d)", text)
        en_applied = re.search(rf"Applied\s*(?:version\s*)?[:=]?\s*v{applied}(?!\d)", text)
        ko_requested = re.search(rf"요청\s*(?:버전\s*)?[:=]?\s*v{requested}(?!\d)", text)
        ko_applied = re.search(rf"적용\s*(?:버전\s*)?[:=]?\s*v{applied}(?!\d)", text)
        return bool((en_requested and en_applied) or (ko_requested and ko_applied))

    def is_telemetry_read(response):
        request = response.request
        if request.method != "POST" or response.url != url:
            return False
        try:
            body = json.loads(request.post_data or "{}")
        except ValueError:
            return False
        if not isinstance(body, dict):
            return False
        payload = body.get("payload")
        return (
            body.get("action") == "telemetry.read"
            and isinstance(payload, dict)
            and payload.get("id") == state["target"]
        )

    def history_of(response):
        try:
            envelope = response.json()
        except Exception:
            return []
        data = envelope.get("data") if isinstance(envelope, dict) else None
        history = data.get("history") if isinstance(data, dict) else None
        return history if isinstance(history, list) else []

    def latest_permissions_event(history):
        events = []
        for entry in history:
            if not isinstance(entry, dict) or entry.get("event") != "permissions-requested":
                continue
            at = entry.get("at")
            requested = entry.get("requestedVersion")
            applied = entry.get("appliedVersion")
            if (isinstance(at, (int, float)) and not isinstance(at, bool)
                    and isinstance(requested, int) and not isinstance(requested, bool)
                    and isinstance(applied, int) and not isinstance(applied, bool)
                    and requested != applied):
                events.append(entry)
        return max(events, key=lambda entry: entry["at"]) if events else None

    def handler(route):
        request = route.request
        if request.method != "POST" or request.url != url:
            return route.continue_()
        try:
            body = json.loads(request.post_data or "{}")
        except ValueError:
            body = {}
        if not isinstance(body, dict):
            body = {}
        payload = body.get("payload") if isinstance(body.get("payload"), dict) else {}
        if body.get("action") != "telemetry.read" or payload.get("id") != state["target"]:
            return route.continue_()
        if state["forbidden"]:
            return route.fulfill(
                status=403,
                headers={"content-type": "application/json"},
                body=json.dumps({"data": None, "error": {"code": "forbidden", "message": "forbidden"}}),
            )
        try:
            response = route.fetch()
        except Exception:
            return route.continue_()
        try:
            envelope = response.json()
        except Exception:
            return route.fulfill(response=response)
        data = envelope.get("data") if isinstance(envelope, dict) else None
        if not isinstance(data, dict) or data.get("id") != state["target"]:
            return route.fulfill(response=response)
        history = data.get("history") if isinstance(data.get("history"), list) else []
        if state["requested"] is not None and state["applied"] is not None:
            requested, applied = state["requested"], state["applied"]
        else:
            requested, applied = versions_for(history)
        existing_times = [entry["at"] for entry in history
                          if isinstance(entry, dict) and isinstance(entry.get("at"), (int, float))
                          and not isinstance(entry.get("at"), bool)]
        floor = [int(time.time() * 1000)] + [int(value) + 1 for value in existing_times]
        if isinstance(state["lastAt"], int):
            floor.append(state["lastAt"] + 1)
        at = max(floor)
        data["history"] = history + [{
            "at": at, "event": "permissions-requested",
            "requestedVersion": requested, "appliedVersion": applied,
            "changedPermissions": ["desktop"],
        }]
        headers = {name: value for name, value in response.headers.items()
                   if name.lower() not in ("content-length", "content-encoding", "transfer-encoding")}
        route.fulfill(status=response.status, headers=headers, body=json.dumps(envelope))
        state["requested"] = requested
        state["applied"] = applied
        state["lastAt"] = at

    def verify_event(item, expected_title, requested, applied, context):
        expect(item).to_be_visible()
        text = item.inner_text()
        title_locator = item.locator(".rc-hist-text")
        require(title_locator.count() == 1,
                f"{context}: history item is missing its localized event title")
        title_text = (title_locator.first.inner_text() or "").strip()
        require(title_text == expected_title,
                f"{context}: history item title {title_text!r} does not match localized title {expected_title!r}")
        require("(desktop)" in text,
                f"{context}: history item is missing the desktop permission key as (desktop)")
        require(has_version_labels(text, requested, applied),
                f"{context}: history event does not label both requested and applied versions")

    page.goto(origin + "/#/console/devices")
    page.get_by_test_id("fleet-tab-all").click()
    selected = page.locator('.rc-fleet tbody .rc-dev[aria-pressed="true"]').first
    expect(selected).to_be_visible()
    target = selected.get_attribute("data-device-id")
    require(bool(target), "selected device row is missing data-device-id")
    state["target"] = target
    page.route(url, handler)
    try:
        with page.expect_response(is_telemetry_read) as initial_read:
            page.reload()
        response = initial_read.value
        require(200 <= response.status < 300,
                f"initial telemetry read failed with status {response.status}")
        initial_event = latest_permissions_event(history_of(response))
        require(initial_event is not None,
                "initial telemetry read did not include a permissions-requested event")
        first_at = int(initial_event["at"])
        requested = initial_event["requestedVersion"]
        applied = initial_event["appliedVersion"]
        require(requested != applied,
                "permissions event does not use distinct requested and applied versions")

        page.locator(".rc-inspector .rc-tabs [role=tab]").nth(1).click()
        lang = (page.locator("html").get_attribute("lang") or "").strip().lower()
        require(lang.startswith("ko") or lang.startswith("en"),
                f"unexpected document language for history title check: {lang!r}")
        expected_title = "권한 요청됨" if lang.startswith("ko") else "Permissions requested"
        version_pattern = re.compile(rf"(?<!\d){requested}(?!\d)")
        section = page.locator(".rc-inspector .rc-hist-section")
        expect(section).to_be_visible()
        select = section.locator(".rc-hist-filter-select")
        expect(select).to_have_count(1)
        expect(select).to_be_visible()
        default_checked = select.locator("option:checked")
        require(default_checked.count() == 1, "history filter has no initial option selected")
        default_value = select.input_value()
        default_label = (default_checked.first.inner_text() or "").strip()
        event_option = select.locator(f'option[value="{event_filter}"]')
        expect(event_option).to_have_count(1)
        select.select_option(value=event_filter)
        expect(select).to_have_value(event_filter)
        matches = section.locator("li").filter(has_text=version_pattern)
        expect(matches).to_have_count(1)
        verify_event(matches.first, expected_title, requested, applied, "initial")

        recheck = page.locator(
            '.rc-inspector .rc-refresh, '
            '.rc-inspector button[aria-label="Recheck"], '
            '.rc-inspector button[aria-label="다시 확인"]'
        ).first
        require(recheck.count() == 1, "device inspector is missing its recheck action")
        expect(recheck).to_be_visible()
        with page.expect_response(is_telemetry_read) as recheck_read:
            recheck.click()
        response = recheck_read.value
        require(200 <= response.status < 300,
                f"recheck telemetry read failed with status {response.status}")
        reloaded_event = latest_permissions_event(history_of(response))
        require(reloaded_event is not None,
                "recheck telemetry read did not include a permissions-requested event")
        reloaded_at = int(reloaded_event["at"])
        require(reloaded_at > first_at,
                "recheck telemetry read did not return a fresh permissions event timestamp")
        require(reloaded_event["requestedVersion"] == requested
                and reloaded_event["appliedVersion"] == applied,
                "recheck permissions event changed the requested or applied version")
        fresh_datetime = iso_from_ms(reloaded_at)

        section = page.locator(".rc-inspector .rc-hist-section")
        expect(section).to_be_visible()
        select = section.locator(".rc-hist-filter-select")
        expect(select).to_have_count(1)
        expect(select).to_be_visible()
        expect(select).to_have_value(event_filter)
        reloaded = section.locator("li").filter(
            has=page.locator(f'time[datetime="{fresh_datetime}"]'))
        expect(reloaded).to_have_count(1)
        reloaded_item = reloaded.first
        verify_event(reloaded_item, expected_title, requested, applied, "reloaded")
        expect(reloaded_item.locator(f'time[datetime="{fresh_datetime}"]')).to_have_count(1)

        state["forbidden"] = True
        with page.expect_response(is_telemetry_read) as forbidden_read:
            recheck.click()
        forbidden = forbidden_read.value
        require(forbidden.status == 403,
                f"simulated forbidden telemetry read returned {forbidden.status}")
        expect(page.locator(".rc-inspector .rc-hist-section li").filter(
            has=page.locator(f'time[datetime="{fresh_datetime}"]'))).to_have_count(0)

        state["forbidden"] = False
        with page.expect_response(is_telemetry_read) as restored_read:
            recheck.click()
        restored = restored_read.value
        require(200 <= restored.status < 300,
                f"restored telemetry read failed with status {restored.status}")
        select = page.locator(".rc-inspector .rc-hist-filter-select")
        expect(select).to_have_count(1)
        expect(select).to_be_visible()
        expect(select).to_have_value(default_value)
        restored_checked = select.locator("option:checked")
        require(restored_checked.count() == 1,
                "restored history filter has no selected option")
        require((restored_checked.first.inner_text() or "").strip() == default_label,
                "restored telemetry did not show the default All history option")
    finally:
        try:
            page.unroute(url, handler)
        except Exception:
            pass
