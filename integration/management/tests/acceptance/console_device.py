#!/usr/bin/env python3
"""Check console device telemetry, shell contract and nonadmin refusal."""

import argparse, json, re, ssl, tempfile, time, urllib.error, urllib.request
from pathlib import Path
from check import DEVICES, require, sign_in, spki_pin, wait_for_console

FLEET = "#/console/devices"
CONSOLE = "/api/management/console"
CODE = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
SHELL_KEYS = {
    "organization", "destinations", "notifications", "unread",
    "badges", "settings", "revision",
}
SETTINGS = {
    "theme": {"light", "dark", "system"},
    "language": {"ko", "en", "system"},
    "preset": {"classic", "royal-blue", "ink", "forest", "royal", "mono", "amber"},
    "surface": {"solid", "glass"},
    "font": {"system", "sans", "mono"},
    "density": {"compact", "normal", "comfortable"},
    "radius": {"square", "normal", "round"},
    "motion": {"system", "reduced", "full"},
    "idleMinutes": {0, 5, 15, 30, 60},
}
DEFAULT_SETTINGS = {
    "theme": "system",
    "language": "system",
    "preset": "classic",
    "surface": "solid",
    "font": "system",
    "density": "normal",
    "radius": "normal",
    "motion": "system",
    "idleMinutes": 0,
}
TELEMETRY_KEYS = {
    "id", "generation", "observedAt", "stale", "disk", "route", "rttMs",
    "pairing", "auth", "error", "version", "permissions", "appliedVersion",
    "history",
}
HISTORY_KEYS = {
    "at", "event", "requestedVersion", "appliedVersion", "changedPermissions",
}
PERMISSION_KEYS = {
    "desktop", "virtualDisplay", "window", "terminal",
    "fileTransfer", "privacy", "requireOtp",
}
ERROR_CODES = {
    None, "update-failed", "policy-mismatch", "permission-required", "disk-low",
}


def is_int(value):
    return isinstance(value, int) and not isinstance(value, bool)


def require_code(body):
    require(
        isinstance(body, dict) and isinstance(body.get("code"), str)
        and CODE.fullmatch(body["code"]),
        "error response must contain a kebab-case code",
    )
    return body["code"]


def require_settings(settings):
    require(isinstance(settings, dict) and set(settings) == set(SETTINGS), "settings shape mismatch")
    for key, allowed in SETTINGS.items():
        value = settings[key]
        if key == "idleMinutes":
            require(is_int(value) and value in allowed, f"invalid {key}")
        else:
            require(isinstance(value, str) and value in allowed, f"invalid {key}")


def require_shell(data):
    require(isinstance(data, dict) and set(data) == SHELL_KEYS, "shell response shape mismatch")
    organization = data["organization"]
    require(
        isinstance(organization, dict)
        and set(organization) == {"id", "label"}
        and isinstance(organization["id"], str) and organization["id"]
        and isinstance(organization["label"], str) and organization["label"],
        "organization shape mismatch",
    )
    destinations = data["destinations"]
    require(
        isinstance(destinations, dict)
        and set(destinations) <= {"app", "web", "support", "customer"}
        and all(isinstance(value, str) for value in destinations.values()),
        "destinations shape mismatch",
    )
    notifications = data["notifications"]
    require(isinstance(notifications, list), "notifications must be a list")
    unread = 0
    for item in notifications:
        require(
            isinstance(item, dict) and set(item) == {"id", "title", "at", "read"}
            and isinstance(item["id"], str) and item["id"]
            and isinstance(item["title"], str)
            and is_int(item["at"]) and item["at"] >= 0
            and isinstance(item["read"], bool),
            "notification shape mismatch",
        )
        unread += 0 if item["read"] else 1
    require(is_int(data["unread"]) and data["unread"] == unread, "unread count mismatch")
    badges = data["badges"]
    require(
        isinstance(badges, dict)
        and all(isinstance(key, str) and is_int(value) and value >= 0 for key, value in badges.items()),
        "badges shape mismatch",
    )
    require_settings(data["settings"])
    require(is_int(data["revision"]) and data["revision"] >= 0, "shell revision mismatch")


def require_telemetry(data):
    require(isinstance(data, dict) and set(data) == TELEMETRY_KEYS, "telemetry response shape mismatch")
    require(isinstance(data["id"], str) and data["id"], "telemetry id mismatch")
    require(is_int(data["generation"]) and data["generation"] >= 1, "telemetry generation mismatch")
    require(
        data["observedAt"] is None or (is_int(data["observedAt"]) and data["observedAt"] >= 0),
        "telemetry observedAt mismatch",
    )
    require(isinstance(data["stale"], bool), "telemetry stale mismatch")
    disk = data["disk"]
    if disk is not None:
        require(
            isinstance(disk, dict) and set(disk) == {"totalBytes", "freeBytes"}
            and is_int(disk["totalBytes"]) and disk["totalBytes"] >= 0
            and is_int(disk["freeBytes"]) and 0 <= disk["freeBytes"] <= disk["totalBytes"],
            "telemetry disk mismatch",
        )
    require(data["route"] in {None, "direct", "relay"}, "telemetry route mismatch")
    require(
        data["rttMs"] is None
        or (isinstance(data["rttMs"], (int, float)) and not isinstance(data["rttMs"], bool)
            and data["rttMs"] >= 0),
        "telemetry rtt mismatch",
    )
    require(data["pairing"] in {None, "paired", "unpaired"}, "telemetry pairing mismatch")
    require(data["auth"] in {None, "verified", "expired", "pending"}, "telemetry auth mismatch")
    require(data["error"] in ERROR_CODES, "telemetry error mismatch")
    require(is_int(data["version"]) and data["version"] >= 0, "telemetry version mismatch")
    permissions = data["permissions"]
    if permissions is not None:
        require(
            isinstance(permissions, dict) and set(permissions) == PERMISSION_KEYS
            and all(isinstance(value, bool) for value in permissions.values()),
            "telemetry permissions mismatch",
        )
    require(
        data["appliedVersion"] is None or (is_int(data["appliedVersion"]) and data["appliedVersion"] >= 0),
        "telemetry appliedVersion mismatch",
    )
    history = data["history"]
    require(isinstance(history, list), "telemetry history mismatch")
    for item in history:
        require(
            isinstance(item, dict)
            and {"at", "event"} <= set(item) <= HISTORY_KEYS
            and is_int(item["at"]) and item["at"] >= 0
            and isinstance(item["event"], str) and item["event"],
            "telemetry history item mismatch",
        )


def raw_action(page, state, action, payload):
    return page.evaluate(
        """async ([action, payload, scope, session]) => {
            const response = await fetch('/api/management/console', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-Rete-Scope-Revision': scope,
                    'X-Rete-Session-Revision': session,
                },
                body: JSON.stringify({action, payload}),
                cache: 'no-store',
            });
            let body = null;
            try { body = await response.json(); } catch (error) { body = null; }
            return {
                status: response.status,
                headers: Object.fromEntries(response.headers.entries()),
                body,
            };
        }""",
        [action, payload, state["scope"], state["session"]],
    )


def headers_of(result):
    return {str(key).lower(): str(value) for key, value in (result.get("headers") or {}).items()}


def console_action(page, state, action, payload, expected=200):
    result = raw_action(page, state, action, payload)
    headers = headers_of(result)
    if "x-rete-session-revision" in headers:
        state["session"] = headers["x-rete-session-revision"]
    status = result["status"]
    body = result["body"]
    expected_set = {expected} if isinstance(expected, int) else set(expected)
    require(status in expected_set, f"{action} HTTP {status} (expected {sorted(expected_set)})")
    if 200 <= status < 300:
        require(
            isinstance(body, dict) and set(body) == {"scopeRevision", "data"},
            f"{action} response shape mismatch",
        )
        require(
            isinstance(body["scopeRevision"], str) and body["scopeRevision"] == state["scope"],
            f"{action} revision mismatch",
        )
        if "x-rete-scope-revision" in headers:
            require(
                body["scopeRevision"] == headers["x-rete-scope-revision"],
                f"{action} scope revision header mismatch",
            )
        state["scope"] = body["scopeRevision"]
        return body["data"]
    require_code(body)
    return body


def bootstrap(page):
    result = page.evaluate(
        """async () => {
            const response = await fetch('/api/management/me', {cache: 'no-store'});
            let body = null;
            try { body = await response.json(); } catch (error) { body = null; }
            return {
                status: response.status,
                headers: Object.fromEntries(response.headers.entries()),
                body,
            };
        }"""
    )
    require(result["status"] == 200, f"session HTTP {result['status']}")
    body = result["body"]
    require(isinstance(body, dict), "session body mismatch")
    headers = headers_of(result)
    scope = headers.get("x-rete-scope-revision", body.get("scopeRevision"))
    session = headers.get("x-rete-session-revision", body.get("sessionRevision"))
    require(scope is not None and session is not None, "session revisions unavailable")
    return body, {"scope": str(scope), "session": str(session)}


def device_post(config_path, config, path, payload):
    ca = config_path.with_name("ca.pem").resolve(strict=True)
    cert = config_path.with_name("pc1.pem").resolve(strict=True)
    key = config_path.with_name("pc1.key").resolve(strict=True)
    context = ssl.create_default_context(cafile=str(ca))
    context.load_cert_chain(certfile=str(cert), keyfile=str(key))
    url = f"https://127.0.0.1:{int(config['reportPort'])}{path}"
    request = urllib.request.Request(
        url,
        data=json.dumps(payload, separators=(",", ":")).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, context=context, timeout=20) as response:
            status, raw = response.status, response.read()
    except urllib.error.HTTPError as error:
        status, raw = error.code, error.read()
    body = None
    if raw:
        try:
            body = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            body = raw.decode("utf-8", "replace")
    return status, body


def refresh_telemetry(page, state):
    current = console_action(page, state, "telemetry.read", {"id": "pc1"})
    require_telemetry(current)
    require(current["id"] == "pc1", "telemetry id mismatch")
    return current


def verify_ui(admin, origin, session, output, expect):
    admin.goto(origin + "/" + FLEET)
    expect(admin.locator(".rete-portal")).to_be_visible()
    panel = admin.locator(".rc-fleet").first
    expect(panel).to_be_visible()
    admin.get_by_test_id("fleet-tab-all").click()
    row = panel.locator('[data-device-id="pc1"]').first
    expect(row).to_be_visible()
    expect(row).to_contain_text(DEVICES["pc1"])
    row.click()
    heading = admin.get_by_role("heading", name=re.compile(re.escape(DEVICES["pc1"]))).or_(
        admin.locator("h2").filter(has_text=DEVICES["pc1"])
    ).first
    expect(heading).to_be_visible()
    body = admin.locator(".rc-route-host__body").first
    expect(body).to_be_visible()
    expect(body).to_contain_text(re.compile(r"15\s*ms", re.I))
    text = body.inner_text()
    require("0.5.7" in text, "device report version is not visible")
    require(
        re.search(r"disk[- ]?low|low disk|5,000,000|5000000|5(?:\.0)? ?MB|4\.8|5%|디스크", text, re.I),
        "device disk state is not visible",
    )
    unassigned = re.search(r"\bunassigned\b|미할당|소유자 없음", text, re.I)
    principal = session.get("principal")
    owner_id = principal.get("id") if isinstance(principal, dict) else None
    actual_owner = (
        isinstance(owner_id, str)
        and bool(owner_id)
        and re.search(rf"(?<![A-Za-z0-9_-]){re.escape(owner_id)}(?![A-Za-z0-9_-])", text)
    )
    require(
        unassigned or actual_owner,
        "device owner is neither unassigned nor the actual owner",
    )
    require(
        re.search(r"ready|disk[- ]?low|low disk|paired|verified|정상|준비|오류", text, re.I),
        "device status is not visible",
    )
    admin.screenshot(path=output / "console-device.png")


def check_shell(page, state, expect):
    shell = console_action(page, state, "shell.read", {})
    require_shell(shell)
    require(shell["settings"] == DEFAULT_SETTINGS, "fresh shell settings are not default")
    require(shell["organization"]["label"], "organization label missing")

    notifications = shell["notifications"]
    require(notifications, "no notification available to acknowledge after permissions write")
    pending = [item for item in notifications if not item["read"]]
    target = pending[0] if pending else notifications[0]
    ack_id = target["id"]
    before_unread = shell["unread"]
    acked = console_action(page, state, "shell.ack", {"id": ack_id})
    require_shell(acked)
    matched = [item for item in acked["notifications"] if item["id"] == ack_id]
    require(matched, "acknowledged notification is missing")
    require(matched[0]["read"] is True, "acknowledged notification was not marked read")
    if not target["read"]:
        require(acked["unread"] == before_unread - 1, "acknowledged notification did not reduce unread")
    else:
        require(acked["unread"] == before_unread, "acknowledging a read notification changed unread")

    current = console_action(page, state, "shell.read", {})
    require_shell(current)
    base = current["settings"]
    fresh = {
        "theme": "dark" if base["theme"] != "dark" else "light",
        "idleMinutes": 15 if base["idleMinutes"] != 15 else 30,
    }
    partial = console_action(
        page, state, "shell.save", {"revision": current["revision"], "settings": fresh}
    )
    require_shell(partial)
    expected = dict(base)
    expected.update(fresh)
    require(partial["settings"] == expected, "partial shell save did not merge settings")
    require(partial["revision"] > current["revision"], "shell save did not advance revision")

    console_action(
        page, state, "shell.save",
        {"revision": current["revision"], "settings": {"theme": base["theme"]}},
        expected=409,
    )
    console_action(
        page, state, "shell.save",
        {"revision": partial["revision"], "settings": {"preset": "neon"}},
        expected=(400, 422),
    )
    unchanged = console_action(page, state, "shell.read", {})
    require_shell(unchanged)
    require(unchanged["settings"] == expected, "rejected shell save changed settings")

    restored = console_action(
        page, state, "shell.save",
        {"revision": unchanged["revision"], "settings": base},
    )
    require_shell(restored)
    require(restored["settings"] == base, "shell settings were not restored")
    final = console_action(page, state, "shell.read", {})
    require_shell(final)
    require(final["settings"] == DEFAULT_SETTINGS, "restored shell settings are not default")


def check(browser, config_path, config, output, expect):
    origin = config["origin"]
    admin = browser.pages[0]
    page = admin
    sign_in(admin, origin, "u1")
    session, state = bootstrap(admin)
    require(session["principal"]["role"] == "admin", "u1 is not an administrator")
    expect(admin.locator(".rete-portal")).to_be_visible()

    report = {
        "id": "pc1", "generation": 1, "sequence": 1,
        "os": "macos", "version": "0.5.7",
    }
    status, _ = device_post(config_path, config, "/api/management/reports", report)
    require(status in (200, 201, 204), f"report upload HTTP {status}")

    observed = int(time.time() * 1000)
    telemetry = {
        "id": "pc1", "generation": 1, "sequence": 1,
        "observedAt": observed,
        "disk": {"totalBytes": 100000000, "freeBytes": 5000000},
        "route": "direct", "rttMs": 15, "pairing": "paired",
        "auth": "verified", "error": "disk-low", "appliedVersion": None,
    }
    status, _ = device_post(config_path, config, CONSOLE + "/telemetry", telemetry)
    require(status in (200, 201, 204), f"telemetry upload HTTP {status}")

    current = refresh_telemetry(page, state)
    require(current["generation"] == 1 and current["observedAt"] == observed, "fresh telemetry mismatch")
    require(current["stale"] is False, "fresh telemetry marked stale")
    require(current["disk"] == telemetry["disk"], "telemetry disk mismatch")
    require(current["route"] == "direct" and current["rttMs"] == 15, "telemetry route mismatch")
    require(current["pairing"] == "paired" and current["auth"] == "verified", "telemetry link mismatch")
    require(current["error"] == "disk-low", "telemetry error mismatch")
    require(current["appliedVersion"] is None, "applied version inferred from requested report")
    require(current["permissions"] is None, "permissions present without evidence")
    require(current["version"] == 0, "first telemetry without policy must have version 0")

    second = dict(report, sequence=2)
    status, _ = device_post(config_path, config, "/api/management/reports", second)
    require(status in (200, 201, 204), f"second report upload HTTP {status}")
    after_report = refresh_telemetry(page, state)
    require(after_report["stale"] is True, "telemetry not stale after report without fresh telemetry")

    stale_observed = int(time.time() * 1000) - 86_400_000
    stale_payload = dict(
        telemetry, sequence=2, observedAt=stale_observed, error=None,
    )
    status, body = device_post(config_path, config, CONSOLE + "/telemetry", stale_payload)
    require(status == 409, f"older telemetry upload HTTP {status} (expected 409)")
    require_code(body)

    restore_payload = dict(telemetry, sequence=2, observedAt=int(time.time() * 1000))
    status, _ = device_post(config_path, config, CONSOLE + "/telemetry", restore_payload)
    require(status in (200, 201, 204), f"restored telemetry upload HTTP {status}")
    restored = refresh_telemetry(page, state)
    require(restored["stale"] is False, "fresh telemetry not restored")

    unsupported = dict(telemetry, sequence=3, observedAt=int(time.time() * 1000), error="unsupported")
    status, body = device_post(config_path, config, CONSOLE + "/telemetry", unsupported)
    require(status == 400, f"unsupported telemetry HTTP {status} (expected 400)")
    require_code(body)

    permissions = {
        "desktop": True, "virtualDisplay": False, "window": True,
        "terminal": False, "fileTransfer": True, "privacy": False,
        "requireOtp": True,
    }
    updated = console_action(
        page, state, "telemetry.permissions",
        {
            "id": "pc1", "generation": restored["generation"],
            "version": restored["version"], "permissions": permissions,
        },
    )
    require_telemetry(updated)
    require(updated["permissions"] == permissions, "telemetry permissions mismatch")
    require(updated["version"] > restored["version"], "telemetry permissions did not advance version")
    reread = refresh_telemetry(page, state)
    require(reread["permissions"] == permissions, "telemetry permissions not persisted")
    require(reread["version"] == updated["version"], "telemetry version mismatch after permissions")

    console_action(
        page, state, "telemetry.permissions",
        {
            "id": "pc1", "generation": restored["generation"],
            "version": restored["version"], "permissions": permissions,
        },
        expected=409,
    )
    console_action(
        page, state, "telemetry.permissions",
        {
            "id": "pc1", "generation": restored["generation"],
            "version": updated["version"],
            "permissions": {"desktop": True, "camera": True},
        },
        expected=(400, 422),
    )

    jobs = console_action(page, state, "jobs.read", {"deviceId": "pc1"})
    require(isinstance(jobs, dict), "jobs response shape mismatch")
    require(jobs.get("status") == "idle", "initial job status is not idle")
    require(is_int(jobs.get("generation")) and jobs["generation"] == 1, "initial job generation mismatch")
    require("watch" in jobs and jobs["watch"] is None, "initial job watch is not null")

    check_shell(page, state, expect)
    verify_ui(admin, origin, session, output, expect)

    viewer = browser.new_page()
    try:
        viewer.goto(origin + "/auth/login")
        viewer.locator('button[data-subject="u2"]').click()
        wait_for_console(viewer, origin)
        viewer_session, viewer_state = bootstrap(viewer)
        require(viewer_session["principal"]["role"] != "admin", "u2 is an administrator")
        console_action(
            viewer, viewer_state, "telemetry.permissions",
            {
                "id": "pc1", "generation": restored["generation"],
                "version": updated["version"], "permissions": permissions,
            },
            expected=403,
        )
    finally:
        viewer.close()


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
    with tempfile.TemporaryDirectory(prefix="rete-acceptance-") as profile, sync_playwright() as playwright:
        browser = playwright.chromium.launch_persistent_context(
            profile,
            channel="chrome" if args.chrome else "chromium",
            args=[f"--ignore-certificate-errors-spki-list={pins}"],
        )
        try:
            check(browser, config_path, config, args.output, expect)
        finally:
            browser.close()
    print("PASS console device telemetry, shell contract and nonadmin refusal")


if __name__ == "__main__":
    raise SystemExit(main())
