"""Check signed synthetic team changes through the real organization panel."""

import argparse
import os
from datetime import datetime, timezone

if not __debug__ or "PYTHONOPTIMIZE" in os.environ:
    raise SystemExit("Assertions required. Remove -O/-OO and unset PYTHONOPTIMIZE.")

from playwright.sync_api import expect, sync_playwright

from organization_team_transport import ORIGIN, assets, dialogue, install_routes


def check_panel(page, exchange, events, initial):
    get = page.get_by_test_id
    row = get("team-row-viewer")
    choice = get("team-choice-viewer")
    alias = get("team-alias-viewer")
    status = get("team-status")
    confirm = get("team-confirm")
    reload = get("team-reload")

    expect(get("organization")).to_be_visible()
    expect(row).to_be_visible()
    expect(choice).to_have_value("")
    expect(alias).to_have_value("")
    expect(get("team-panel").locator("li")).to_have_count(1)
    expect(choice.locator("option")).to_have_count(3)
    expect(choice.locator('option[value="outside"], option[value="other-group"]')).to_have_count(0)
    assert events == [("read", 200), ("read", 200)]

    choice.select_option("inside")
    get("team-assign-viewer").click()
    expect(confirm).to_be_visible()
    assert events == [("read", 200), ("read", 200)]
    confirm.click()
    expect(status).to_have_text("Changes saved.")
    expect(row).to_contain_text("Inside (inside)")
    assert events[-1] == ("change", 200)

    alias.fill("Sample alias")
    get("team-edit-viewer").click()
    expect(confirm).to_be_visible()
    assert events.count(("change", 200)) == 1
    confirm.click()
    expect(status).to_have_text("Changes saved.")
    expect(row.get_by_text("Sample alias", exact=True)).to_be_visible()
    assert events == [("read", 200), ("read", 200), ("change", 200), ("change", 200)]

    reload.click()
    expect(status).to_have_text("")
    expect(choice).to_have_value("inside")
    expect(alias).to_have_value("Sample alias")
    expect(row.get_by_text("Sample alias", exact=True)).to_be_visible()
    assert events[4:] == [("read", 200)]
    persisted = exchange({"op": "read"})
    assert persisted["status"] == 200
    assert persisted["body"]["version"] != initial["version"]
    assert persisted["body"]["scopeRevision"] == initial["scopeRevision"]
    assert persisted["body"]["rows"][0]["teamId"] == "inside"
    assert persisted["body"]["rows"][0]["alias"] == "Sample alias"

    revoked = exchange({"op": "revoke"})
    assert revoked == {"status": 204}
    reload.click()
    expect(row).to_have_count(0)
    expect(choice).to_have_count(0)
    expect(alias).to_have_count(0)
    expect(get("team-search")).to_have_count(0)
    expect(reload).to_have_count(0)
    assert len(events) == 6 and events[-1] in (("read", 401), ("read", 403))
    expect(status).to_have_text({
        401: "Session expired. Sign in again.",
        403: "Access to the team directory was denied.",
    }[events[-1][1]])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--chrome", action="store_true", help="use installed Google Chrome")
    args = parser.parse_args()
    resources = assets()
    events, blocked, errors = [], [], []
    with dialogue() as exchange, sync_playwright() as playwright:
        response = exchange({"op": "read"})
        assert response["status"] == 200
        initial = response["body"]
        previous_scope = {
            "organizationId": initial["organizationId"], "principalId": initial["principalId"],
            "scopeRevision": "previous-synthetic-scope", "version": initial["version"],
            "memberId": "viewer", "action": "assign", "teamId": "inside",
        }
        rejected = exchange({"op": "change", "command": previous_scope})
        assert rejected == {"status": 400}
        current = exchange({"op": "read"})
        assert current == response
        clock = datetime.fromtimestamp(initial["checkedAt"] / 1000, tz=timezone.utc)
        browser = playwright.chromium.launch(
            channel="chrome" if args.chrome else None, timeout=15000, args=[
                "--disable-background-networking", "--disable-component-update",
                "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND",
            ],
        )
        try:
            context = browser.new_context(locale="en-US", service_workers="block")
            try:
                context.set_default_timeout(5000)
                install_routes(context, resources, exchange, events, blocked)
                page = context.new_page()
                page.on("pageerror", lambda error: errors.append(type(error).__name__))
                page.clock.set_fixed_time(clock)
                page.goto(f"{ORIGIN}/")
                check_panel(page, exchange, events, initial)
            finally:
                context.close()
        finally:
            browser.close()
    assert not blocked, "Unexpected synthetic browser request"
    assert not errors, "Synthetic browser page error"
    print("Signed team assignment, alias persistence, and revocation verified")


if __name__ == "__main__":
    main()
