#!/usr/bin/env python3
"""History-traversal session gate and quick-search stale-replay checks for the management console."""

import re
from contextlib import suppress
from urllib.parse import urlsplit

from check import api, require

SETTINGS = "#/console/settings"
DEVICES = "#/console/devices"
FOCUS_JS = "() => document.activeElement ? document.activeElement.getAttribute('data-testid') : null"

def _is_me(request, origin):
    parsed = urlsplit(request.url)
    return (request.method == "GET" and f"{parsed.scheme}://{parsed.netloc}" == origin
            and parsed.path == "/api/management/me")
def _sidebar(page, href):
    return page.locator(f'.rc-sidebar a[href="{href}"]').first

def _quiet(page, timeout=3000):
    try:
        page.wait_for_load_state("networkidle", timeout=timeout)
    except Exception:
        page.wait_for_timeout(200)

def _assert_settings(page, expect, origin):
    expect(page.locator(".rc-shell")).to_be_visible()
    expect(page).to_have_url(origin + "/" + SETTINGS)
    expect(page.get_by_test_id("console-settings")).to_be_visible()
    expect(_sidebar(page, SETTINGS)).to_have_attribute("aria-current", "page")

def _settings(page, expect, origin):
    page.set_viewport_size({"width": 1280, "height": 720})
    page.goto(origin + "/" + SETTINGS, wait_until="load")
    page.reload(wait_until="load")
    _assert_settings(page, expect, origin)
    _quiet(page)

def _devices(page, expect, origin):
    expect(page).to_have_url(origin + "/" + DEVICES)
    expect(page.locator(".rc-fleet")).to_be_visible()
    page.get_by_test_id("fleet-tab-all").click()
    expect(page.locator('.rc-fleet-stage[aria-busy="false"] [data-device-id]').first).to_be_visible()
    _quiet(page)

def _session(session, baseline=None):
    require(isinstance(session, dict), "session body missing")
    principal, org = session.get("principal"), session.get("organization")
    require(isinstance(principal, dict) and principal.get("id"), "session principal missing")
    require(principal.get("role") == "admin", "console session is not an administrator")
    require(isinstance(org, dict) and org.get("label"), "session organization scope missing")
    if baseline is not None:
        require((principal["id"], org.get("label"))
                == (baseline["principal"].get("id"), baseline["organization"].get("label")),
                "resumed session changed scope")

def check_history(page, origin, expect):
    _settings(page, expect, origin)
    baseline = api(page, "/me")
    _session(baseline)
    _sidebar(page, DEVICES).click()
    _devices(page, expect, origin)
    pattern = re.compile(r"^" + re.escape(origin) + r"/api/management/me(?:\?[^#]*)?$")
    held, seen = [], []
    def on_response(response):
        if _is_me(response.request, origin) and response.status == 200:
            seen.append(response)
    def handle(route):
        if route.request.method != "GET" or held:
            route.continue_()
            return
        held.append(route)
    try:
        page.on("response", on_response)
        page.route(pattern, handle)
        page.go_back(wait_until="commit")
        for _ in range(240):
            if held:
                break
            page.wait_for_timeout(25)
        require(bool(held), "history traversal did not send a fresh GET /api/management/me")
        expect(page.locator(".rc-shell")).to_be_hidden(timeout=6000)
        pending = held.pop()
        with page.expect_response(lambda r: _is_me(r.request, origin) and r.status == 200,
                                  timeout=8000) as info:
            pending.continue_()
        _session(info.value.json(), baseline)
        _assert_settings(page, expect, origin)
        page.wait_for_timeout(50)
        require(len(seen) >= 1, "history traversal produced no fresh 200 session response")
    finally:
        with suppress(Exception):
            page.unroute(pattern, handle)
        with suppress(Exception):
            page.remove_listener("response", on_response)
        while held:
            with suppress(Exception):
                held.pop().continue_()

def check_quick_search(page, origin, expect):
    _settings(page, expect, origin)
    search = page.get_by_test_id("fleet-search-input")
    page.keyboard.press("Control+k")
    expect(search).to_be_visible()
    expect(search).to_be_focused()
    expect(page).to_have_url(origin + "/" + DEVICES)
    search.press("Escape")
    expect(search).to_have_count(0)
    expect(page.get_by_test_id("fleet-search-toggle")).to_be_focused()
    _sidebar(page, SETTINGS).click()
    _assert_settings(page, expect, origin)
    _quiet(page)
    expect(search).to_have_count(0)
    _sidebar(page, DEVICES).click()
    _devices(page, expect, origin)
    page.wait_for_timeout(400)
    require(search.count() == 0, "quick search reopened after ordinary route change")
    require(page.evaluate(FOCUS_JS) != "fleet-search-input", "quick search refocused on route change")
