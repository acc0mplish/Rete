#!/usr/bin/env python3
"""Disposable local approved duty access lifecycle regression (#198 #203 #206)."""
import argparse, json, time, traceback
from pathlib import Path
from check import require, sign_in, spki_pin
from console_device import bootstrap, console_action
ORIGIN = "https://console.localhost:30443"
ISSUER = "https://localhost:30449"
CALLBACK = ORIGIN + "/auth/callback"
ADMIN, MEMBER, DEVICE, SITE = "m1", "m2", "pc1", "s1"
LOCAL = (ORIGIN, ISSUER)
REVOCATION_EVENT_KEYS = {"at", "cause", "version", "siteCount", "deviceCount", "grantCount"}


def is_int(value):
    return isinstance(value, int) and not isinstance(value, bool)


def audit_query():
    return {"from": 0, "to": int(time.time() * 1000) + 120000,
            "limit": 100, "event": "access.set"}


def member_from(data):
    require(isinstance(data, dict) and isinstance(data.get("members"), list),
            "access.list members missing")
    entries = [member for member in data["members"]
               if isinstance(member, dict) and member.get("id") == MEMBER]
    require(len(entries) == 1, "m2 access record missing or duplicated")
    return entries[0]


def check(browser, expect):
    contexts, external = [], []

    def guarded():
        context = browser.new_context()
        contexts.append(context)
        def on_route(route):
            url = route.request.url
            if url in LOCAL or url.startswith((ORIGIN + "/", ISSUER + "/", "data:", "blob:")):
                route.continue_()
            else:
                external.append(True); route.abort()
        context.route("**/*", on_route)
        page = context.new_page()
        page.set_default_timeout(15000)
        return page

    def me_status(page):
        return page.evaluate("async () => (await fetch('/api/management/me', {cache: 'no-store'})).status")
    try:
        admin = guarded()
        sign_in(admin, ORIGIN, "u1")
        admin_session, state = bootstrap(admin)
        require(admin_session["principal"]["id"] == ADMIN
                and admin_session["principal"]["role"] == "admin", "u1 must be local admin m1")
        old = guarded()
        sign_in(old, ORIGIN, "u2")
        viewer, _ = bootstrap(old)
        require(viewer["principal"]["id"] == MEMBER and viewer["principal"].get("role") == "viewer"
                and (viewer.get("duty") or {}).get("role", "viewer") == "viewer",
                "u2 must start as viewer m2")

        def api(action, payload={}, expected=200):
            return console_action(admin, state, action, payload, expected)
        def current_member():
            entry = member_from(api("access.list"))
            require(is_int(entry.get("version")), "m2 access record or version missing")
            return entry
        initial = current_member()
        require(initial.get("role") == "viewer" and initial["version"] == 0, "fresh m2 must be viewer version 0")
        api("access.set", {"id": MEMBER, "role": "employee", "sites": [SITE], "grants": [], "until": None,
                           "devices": [{"id": DEVICE, "generation": 1}], "version": initial["version"]})
        assigned = current_member()
        require(assigned.get("role") == "employee" and assigned["version"] > initial["version"],
                "m2 employee assignment did not advance version")
        assigned_version = assigned["version"]
        require(me_status(old) == 401, "earlier u2 session must be invalidated by assignment")

        employee = guarded()
        sign_in(employee, ORIGIN, "u2")
        session, employee_state = bootstrap(employee)
        duty = session.get("duty")
        require(session["principal"]["id"] == MEMBER and isinstance(duty, dict)
                and duty.get("role") == "employee", "new u2 session must have employee duty")
        t = employee.get_by_test_id
        employee.goto(ORIGIN + "/#/console/devices")
        device = t("employee-device")
        expect(device).to_have_count(1)
        expect(device.first).to_be_visible()
        expect(device.first).to_have_attribute("data-device-id", DEVICE)
        device.first.click()
        details = t("employee-device-details")
        expect(details).to_be_visible()
        expect(details).to_contain_text(DEVICE)
        employee.goto(ORIGIN + "/#/console/members")
        expect(t("console-forbidden")).to_be_visible()
        console_action(employee, employee_state, "access.list", {}, 403)
        employee.goto(ORIGIN + "/#/console/devices")
        expect(t("employee-device")).to_have_count(1)
        t("employee-device").first.click()
        expect(t("employee-device-details")).to_be_visible()
        require(len(employee.context.pages) == 1, "employee device view must stay in the active tab")

        latest = current_member()
        baseline_audit = api("audit.list", audit_query())
        require(isinstance(baseline_audit, dict) and isinstance(baseline_audit.get("items"), list),
                "audit.list items missing")
        baseline_items = baseline_audit["items"]
        require(all(isinstance(item, dict) and is_int(item.get("id")) for item in baseline_items),
                "pre-disable audit items or ids missing")
        pre_audit_max = max((item["id"] for item in baseline_items), default=None)
        require(pre_audit_max is not None, "pre-disable audit max id missing")
        api("access.set", {"id": MEMBER, "role": "disabled", "sites": [], "devices": [],
                           "grants": [], "until": None, "version": latest["version"]})
        after = api("access.list")
        final = member_from(after)
        require(
            is_int(final.get("version"))
            and final["version"] > assigned_version
            and final.get("role") == "disabled"
            and final.get("pendingRevocation") is True
            and final.get("sites") == []
            and final.get("devices") == []
            and final.get("grants") == []
            and "until" in final and final["until"] is None,
            "access.list must show newer disabled pendingRevocation with no active scope")
        events = final.get("revocationEvents")
        require(isinstance(events, list) and events, "revocationEvents missing")
        require(all(isinstance(event, dict) and set(event) == REVOCATION_EVENT_KEYS
                    for event in events), "revocation events must match bounded contract")
        latest_event = events[0]
        require(is_int(latest_event.get("version"))
                and latest_event["version"] == final["version"]
                and latest_event.get("cause") == "assignment-change"
                and latest_event.get("deviceCount") == 1
                and latest_event.get("siteCount") == 0,
                "latest revocation event does not match disable")

        require(me_status(employee) == 401, "employee session must be invalidated by disable")
        reload = t("employee-reload")
        expect(reload).to_be_visible()
        reload.click()
        expect(t("employee-device")).to_have_count(0)
        expect(t("employee-device-details")).to_have_count(0)
        audit = api("audit.list", audit_query())
        require(isinstance(audit, dict) and isinstance(audit.get("items"), list),
                "audit.list items missing")
        fresh = [item for item in audit["items"]
                 if isinstance(item, dict) and is_int(item.get("id"))
                 and item["id"] > pre_audit_max]
        require(any(item.get("event") == "access.set"
                    and item.get("target") == "console-access" for item in fresh),
                "fresh access.set audit event for console-access missing")
        remaining = current_member()
        require(remaining.get("role") == "disabled"
                and remaining.get("pendingRevocation") is True
                and remaining.get("sites") == []
                and remaining.get("devices") == []
                and remaining.get("grants") == []
                and "until" in remaining and remaining["until"] is None,
                "m2 must remain disabled without access restore")
        require(not external, "console attempted a request outside the local origins")
    finally:
        for context in contexts:
            context.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    for flag in ("--chrome", "--disposable-fixture"):
        parser.add_argument(flag, action="store_true")
    args = parser.parse_args()
    try:
        require(args.disposable_fixture, "--disposable-fixture is required")
        from playwright.sync_api import expect, sync_playwright
        config_path = args.config.resolve(strict=True)
        config = json.loads(config_path.read_text(encoding="utf-8"))
        require(config.get("origin") == ORIGIN, "config origin is not the disposable console origin")
        oidc = config.get("oidc")
        require(isinstance(oidc, dict) and oidc.get("issuer") == ISSUER, "config OIDC issuer mismatch")
        provider = json.loads(config_path.with_name("provider.json").read_text(encoding="utf-8"))
        require(isinstance(provider, dict) and provider.get("issuer") == ISSUER
                and provider.get("redirectUri") == CALLBACK
                and provider.get("testConsoleFixture") is True,
                "provider is not the disposable local console fixture")
        pins = ",".join(spki_pin(cert) for cert in (config["tls"]["cert"], provider["cert"]))
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(channel="chrome" if args.chrome else "chromium",
                headless=True, args=[f"--ignore-certificate-errors-spki-list={pins}"])
            try:
                check(browser, expect)
            finally:
                browser.close()
    except Exception as exc:
        frames = [frame for frame in traceback.extract_tb(exc.__traceback__) if frame.filename == __file__]
        where = f"{frames[-1].name}:{frames[-1].lineno}" if frames else "setup"
        print(f"FAIL console duty access lifecycle at {where}")
        return 1
    print("PASS console duty access lifecycle on disposable local fixture (m2 left disabled; no restore)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
