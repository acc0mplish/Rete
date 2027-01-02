#!/usr/bin/env python3
"""Disposable local console audit authority regression for #200 and #206."""
import argparse, json, time, traceback
from pathlib import Path
from urllib.parse import urlsplit

from check import require, sign_in, spki_pin
from console_device import bootstrap, console_action

ORIGIN = "https://console.localhost:30443"
ISSUER = "https://localhost:30449"
CONSOLE_PATH = "/api/management/console"
ME_PATH = "/api/management/me"
DEVICE_FILTER = "qa-device-one"
GROUP_FILTER = "qa-group-two"
FILTER_INPUTS = '.ins-filters input[type="text"]'
SUBMIT = ".ins-filters__submit"
CSV = ".ins-btn--primary"
ROWS = ".ins-root tbody tr:has(td:not(.ins-empty))"
ROUTE = "**/api/management/console"
RETRY_MS = 1350
AUDIT_EVENT = "shell.settings.save"
AUDIT_TARGET = "console-settings"
AUDIT_LIMIT = 100
AUDIT_MARGIN_MS = 300000
# action, status, code, clear UI, minimum calls, maximum calls, expected /me responses
CASES = (
    ("audit.list", 403, "forbidden", True, 1, 1, 1),
    ("audit.export", 403, "forbidden", True, 1, 1, 1),
    ("audit.list", 409, "stale-session", True, 1, 2, 1),
    ("audit.export", 409, "stale-session", True, 1, 2, 1),
    ("audit.list", 409, "stale-scope", True, 1, 2, 1),
    ("audit.list", 409, "conflict", False, 1, 2, 0),
    ("audit.export", 409, "conflict", False, 1, 1, 0),
)

def issuer_values(value):
    if isinstance(value, dict):
        for key, item in value.items():
            if key == "issuer" and isinstance(item, str):
                yield item
            else:
                yield from issuer_values(item)
    elif isinstance(value, list):
        yield from (x for item in value for x in issuer_values(item))

def same_origin(url, origin):
    left, right = urlsplit(url), urlsplit(origin)
    return (left.scheme, left.netloc) == (right.scheme, right.netloc)

def console_action_name(request, origin):
    if request.method != "POST" or not same_origin(request.url, origin):
        return None
    if urlsplit(request.url).path != CONSOLE_PATH:
        return None
    body = request.post_data_json
    action = body.get("action") if isinstance(body, dict) else None
    return action if isinstance(action, str) else None

def assert_audit_payload(body, action, label):
    require(isinstance(body, dict) and set(body) == {"action", "payload"}
            and body.get("action") == action, f"{label} request shape mismatch")
    payload = body.get("payload")
    require(isinstance(payload, dict), f"{label} payload shape mismatch")
    start, end = payload.get("from"), payload.get("to")
    require(type(start) is int and type(end) is int, f"{label} minute bounds missing")
    require(start < end and start % 60000 == 0 and end % 60000 == 59999,
            f"{label} invalid minute bounds")

def latest_save_query():
    now = int(time.time() * 1000)
    end = ((now + AUDIT_MARGIN_MS) // 60000) * 60000 + 59999
    return {"from": 0, "to": end, "event": AUDIT_EVENT, "limit": AUDIT_LIMIT}

def matching_save_ids(items):
    ids = []
    for row in items:
        if isinstance(row, dict) and row.get("event") == AUDIT_EVENT \
                and row.get("target") == AUDIT_TARGET:
            row_id = row.get("id")
            require(type(row_id) is int, "saved settings audit row id is not numeric")
            ids.append(row_id)
    return ids

def read_save_row_ids(page, state, query, label):
    assert_audit_payload({"action": "audit.list", "payload": query}, "audit.list", label)
    result = console_action(page, state, "audit.list", query)
    data = result
    if isinstance(result, dict) and set(result) == {"scopeRevision", "data"}:
        data = result["data"]
    require(isinstance(data, dict) and isinstance(data.get("items"), list),
            f"{label} data shape mismatch")
    return matching_save_ids(data["items"])

def check_audit_response(response, scope, label, saved_id=None, fresh_after=None):
    require(response.status == 200, f"{label} failed")
    body = response.json()
    require(isinstance(body, dict) and set(body) == {"scopeRevision", "data"}
            and type(body.get("scopeRevision")) is str and body["scopeRevision"] == scope,
            f"{label} wrapper shape mismatch")
    data = body["data"]
    require(isinstance(data, dict) and isinstance(data.get("items"), list),
            f"{label} data shape mismatch")
    if saved_id is not None or fresh_after is not None:
        ids = matching_save_ids(data["items"])
        if saved_id is not None:
            require(saved_id in ids, f"{label} missing fresh saved settings audit row")
        if fresh_after is not None:
            require(any(row_id > fresh_after for row_id in ids),
                    f"{label} saved settings audit row is not fresh")

def create_shell_audit_row(page, state):
    current = console_action(page, state, "shell.read", {})
    require(isinstance(current, dict) and type(current.get("revision")) is int, "shell.read payload mismatch")
    settings = current.get("settings")
    require(isinstance(settings, dict) and isinstance(settings.get("theme"), str), "shell.read settings mismatch")
    theme = settings["theme"]
    query = latest_save_query()
    baseline_ids = set(read_save_row_ids(page, state, query, "pre-save audit.list"))
    baseline_max = max(baseline_ids) if baseline_ids else None
    saved = console_action(page, state, "shell.save", {"revision": current["revision"], "settings": {"theme": theme}})
    require(isinstance(saved, dict) and type(saved.get("revision")) is int
            and saved["revision"] > current["revision"],
            "shell.save revision did not advance")
    post_ids = set(read_save_row_ids(page, state, query, "post-save audit.list"))
    fresh = [row_id for row_id in post_ids
             if row_id not in baseline_ids
             and (baseline_max is None or row_id > baseline_max)]
    require(fresh, "shell.save did not append a fresh saved settings audit row")
    return max(fresh), baseline_max

def run_case(browser, origin, case, expect):
    action, status, code, clear, low, high, me_count = case
    context = browser.new_context()
    try:
        page = context.new_page()
        page.set_default_timeout(7500)
        sign_in(page, origin, "u1")
        session, state = bootstrap(page)
        require(same_origin(page.url, origin), "sign-in left the disposable origin")
        require(isinstance(session, dict) and isinstance(session.get("principal"), dict)
                and session["principal"].get("role") == "admin", "u1 is not a disposable administrator")
        saved_id, baseline_max = create_shell_audit_row(page, state)
        page.goto(origin + "/#/console/audit")
        inputs, submit, rows = page.locator(FILTER_INPUTS), page.locator(SUBMIT), page.locator(ROWS)
        expect(inputs.first).to_be_visible(timeout=5000)
        require(inputs.count() >= 2, "audit filters missing")
        expect(inputs.nth(1)).to_be_visible(timeout=5000)
        expect(submit).to_be_enabled()
        with page.expect_response(
            lambda response: console_action_name(response.request, origin) == "audit.list",
            timeout=7500,
        ) as baseline_raw:
            submit.click()
        baseline = baseline_raw.value
        assert_audit_payload(baseline.request.post_data_json, "audit.list", "baseline audit.list")
        check_audit_response(baseline, state["scope"], "baseline audit.list", saved_id, baseline_max)
        expect(rows.first).to_be_visible(timeout=5000)
        baseline_rows = rows.count()
        require(baseline_rows > 0, "baseline private audit rows missing")
        inputs.nth(0).fill(DEVICE_FILTER); inputs.nth(1).fill(GROUP_FILTER)
        expect(inputs.nth(0)).to_have_value(DEVICE_FILTER); expect(inputs.nth(1)).to_have_value(GROUP_FILTER)
        expect(rows.first).to_be_visible()

        counts, payloads, me_statuses, downloads = {}, [], [], []

        def on_request(request):
            key = console_action_name(request, origin)
            if key is None:
                return
            counts[key] = counts.get(key, 0) + 1
            if key in ("audit.list", "audit.export"):
                payloads.append((request.post_data_json, key))

        def on_response(response):
            if same_origin(response.url, origin) and urlsplit(response.url).path == ME_PATH:
                me_statuses.append(response.status)

        page.on("request", on_request)
        page.on("response", on_response)
        page.on("download", lambda download: downloads.append(download))

        def handler(route):
            if console_action_name(route.request, origin) != action:
                route.continue_()
                return
            route.fulfill(status=status, json={"code": code})

        page.route(ROUTE, handler)
        trigger = submit if action == "audit.list" else page.locator(CSV).first
        expect(trigger).to_be_visible(timeout=5000)
        expect(trigger).to_be_enabled(timeout=5000)
        list_before = counts.get("audit.list", 0)
        with page.expect_response(
            lambda response: console_action_name(response.request, origin) == action,
            timeout=7500,
        ) as injected_raw:
            trigger.click()
        injected = injected_raw.value
        require(injected.status == status, "injected audit action status mismatch")
        assert_audit_payload(injected.request.post_data_json, action, f"injected {action}")
        expect(submit).to_be_enabled(timeout=5000)
        if clear:
            expect(inputs.nth(0)).to_have_value("", timeout=5000); expect(inputs.nth(1)).to_have_value("", timeout=5000)
            expect(rows).to_have_count(0, timeout=5000)
        page.wait_for_timeout(RETRY_MS)
        expected_values = ("", "") if clear else (DEVICE_FILTER, GROUP_FILTER)
        for index, value in enumerate(expected_values):
            expect(inputs.nth(index)).to_have_value(value, timeout=5000)
        if clear or action == "audit.list":
            expect(rows).to_have_count(0, timeout=5000)
        else:
            expect(rows).to_have_count(baseline_rows, timeout=5000)
            expect(rows.first).to_be_visible(timeout=5000)
        require(low <= counts.get(action, 0) <= high, "injected audit request count out of bounds")
        if action == "audit.export":
            require(not downloads, "failed audit export produced a download")
            if not clear:
                require(counts.get("audit.export", 0) == 1, "generic export conflict retried")
                require(counts.get("audit.list", 0) == list_before,
                        "generic export conflict triggered audit.list")
        require(len(me_statuses) == me_count, "/me refresh count mismatch")
        if me_count:
            require(all(value == 200 for value in me_statuses), "/me refresh failed")
        for body, key in payloads:
            assert_audit_payload(body, key, f"{key} request payload")

        page.unroute(ROUTE, handler)
        before = counts.get("audit.list", 0)
        expect(submit).to_be_enabled(timeout=5000)
        with page.expect_response(
            lambda response: console_action_name(response.request, origin) == "audit.list",
            timeout=7500,
        ) as recovery_raw:
            submit.click()
        recovery = recovery_raw.value
        assert_audit_payload(recovery.request.post_data_json, "audit.list", "recovery audit.list")
        check_audit_response(recovery, state["scope"], "manual audit.list recovery",
                             saved_id if clear else None, baseline_max if clear else None)
        if clear:
            expect(rows.first).to_be_visible(timeout=5000)
        page.wait_for_timeout(RETRY_MS)
        require(counts.get("audit.list", 0) == before + 1,
                "manual audit.list recovery was not a single request")
    finally:
        context.close()

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--chrome", action="store_true")
    parser.add_argument("--disposable-fixture", action="store_true")
    args = parser.parse_args()
    try:
        require(args.disposable_fixture, "--disposable-fixture is required")
        from playwright.sync_api import expect, sync_playwright
        config_path = args.config.resolve(strict=True)
        config = json.loads(config_path.read_text(encoding="utf-8"))
        provider = json.loads(config_path.with_name("provider.json").read_text(encoding="utf-8"))
        origin = config.get("origin")
        require(origin == ORIGIN, "config origin is not the exact disposable console origin")
        issuers = list(issuer_values(config)) + list(issuer_values(provider))
        require(issuers and all(value == ISSUER for value in issuers),
                "config issuer is not the local adjacent issuer")
        pins = ",".join(spki_pin(cert) for cert in (config["tls"]["cert"], provider["cert"]))
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(
                channel="chrome" if args.chrome else "chromium", headless=True,
                args=[f"--ignore-certificate-errors-spki-list={pins}"])
            try:
                for case in CASES:
                    run_case(browser, origin, case, expect)
            finally:
                browser.close()
    except Exception as exc:
        frames = [f for f in traceback.extract_tb(exc.__traceback__) if f.filename == __file__]
        where = f"{frames[-1].name}:{frames[-1].lineno}" if frames else "setup"
        print(f"FAIL console authority flow at {where} ({type(exc).__name__})")
        return 1
    print("PASS console authority flow on disposable local fixture")
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
