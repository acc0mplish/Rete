#!/usr/bin/env python3
"""Check the redesigned management console shell on an HTTPS/OIDC fixture."""

import argparse, json, re, tempfile, time
from pathlib import Path
from check import DEVICES, api, require, sign_in, spki_pin

FLEET = "#/console/devices"
MONITORING = "#/console/monitoring"
ROOMS = "#/console/rooms"
ORGANIZATION = "#/manage/organization"


def fleet(page):
    return page.locator(".rc-fleet")


def verify_rows(page, expect, ids):
    panel = fleet(page)
    expect(panel).to_be_visible()
    page.get_by_test_id("fleet-tab-all").click()
    for device_id in ids:
        row = panel.locator(f'[data-device-id="{device_id}"]').first
        expect(row).to_be_visible()
        expect(row).to_contain_text(DEVICES[device_id])


def visit(page, expect, origin, href, heading):
    link = page.locator(f'a[href="{href}"]').first
    expect(link).to_be_visible()
    link.click()
    expect(page).to_have_url(origin + "/" + href)
    visible_heading = page.get_by_role("heading", name=heading).or_(
        page.locator("h2").filter(has_text=heading)
    ).first
    expect(visible_heading).to_be_visible()


def check_tickets(page, session, expect):
    state = {"owner": session["principal"]["id"], "status": 200}

    def ticket():
        now = int(time.time() * 1000)
        return {
            "id": "sample",
            "topic": "apple",
            "state": "assigned",
            "ownerId": state["owner"],
            "version": 1,
            "createdAt": now,
            "expiresAt": now + 60000,
            "code": "12345678",
            "codeExpiresAt": now + 60000,
            "permissions": {"allowViewScreen": False},
            "name": "TestOwner",
        }

    def capabilities(route):
        route.fulfill(
            status=200,
            content_type="application/json",
            body=json.dumps({"enabled": True}),
        )

    def tickets(route):
        if route.request.method != "POST":
            route.continue_()
            return
        if state["status"] != 200:
            route.fulfill(
                status=state["status"],
                content_type="application/json",
                body=json.dumps({"code": "forbidden"}),
            )
            return
        row = ticket()
        route.fulfill(
            status=200,
            content_type="application/json",
            body=json.dumps({
                "items": [row],
                "total": 1,
                "scopeRevision": session.get("scopeRevision"),
            }),
        )

    def refreshed(response):
        return (
            response.request.method == "POST"
            and response.url.split("?", 1)[0].endswith("/api/management/support-tickets")
        )

    page.route("**/api/support/capabilities", capabilities)
    page.route("**/api/management/support-tickets", tickets)
    try:
        link = page.locator('a[href="#/console/support"]').first
        expect(link).to_be_visible()
        link.click()
        expect(page.get_by_test_id("ticket-owner-details-sample")).to_be_visible()
        expect(page.get_by_test_id("ticket-start")).to_have_count(0)
        page.locator('[data-filter="assigned"]').click()
        expect(page.get_by_test_id("ticket-row-sample")).to_be_visible()

        state["owner"] = "other-user"
        blank = page.context.new_page()
        try:
            blank.bring_to_front()
            with page.expect_response(refreshed) as checked:
                page.bring_to_front()
                page.evaluate("() => window.dispatchEvent(new Event('focus'))")
            require(checked.value.status == 200, "focus ticket list refresh failed")
        finally:
            blank.close()
        expect(page.get_by_test_id("ticket-row-sample")).to_be_visible()
        expect(page.get_by_test_id("ticket-owner-details-sample")).to_have_count(0)

        state["status"] = 403
        with page.expect_response(refreshed) as denied:
            page.get_by_test_id("ticket-refresh").click()
        require(denied.value.status == 403, "ticket refresh did not receive 403")
        expect(page.get_by_test_id("ticket-list-error")).to_be_visible()
        expect(page.get_by_test_id("ticket-row-sample")).to_have_count(0)
    finally:
        page.unroute("**/api/support/capabilities", capabilities)
        page.unroute("**/api/management/support-tickets", tickets)


def check(browser, origin, output, expect):
    admin = browser.pages[0]
    sign_in(admin, origin, "u1")
    session = api(admin, "/me")
    require(session["principal"]["role"] == "admin", "u1 is not an administrator")
    expect(admin.locator(".rete-portal")).to_be_visible()
    verify_rows(admin, expect, ("pc1", "pc2"))
    fleet(admin).locator('[data-device-id="pc2"]').first.click()
    office_one = re.compile(rf"\b{re.escape(DEVICES['pc1'])}\b")
    office_two = re.compile(rf"\b{re.escape(DEVICES['pc2'])}\b")
    expect(admin.get_by_role("heading", name=office_two).first).to_be_visible()
    expect(admin.get_by_role("heading", name=office_one)).to_have_count(0)
    admin.screenshot(path=output / "console-pc2.png")

    blank = browser.new_page()
    blank.bring_to_front()
    with admin.expect_response(lambda r: r.url.split("?", 1)[0].endswith("/me") and r.status == 200) as checked:
        admin.bring_to_front()
        admin.evaluate("() => window.dispatchEvent(new Event('focus'))")
    require(checked.value.ok, "focus session revalidation failed")
    blank.close()
    expect(admin.locator(".rete-portal")).to_be_visible()
    admin.get_by_test_id("fleet-tab-all").click()
    expect(admin.get_by_role("heading", name=office_two).first).to_be_visible()
    expect(admin.get_by_role("heading", name=office_one)).to_have_count(0)

    monitoring = re.compile(r"실시간 모니터링|Live monitoring", re.I)
    monitoring_unavailable = re.compile(
        r"^(실시간 모니터링을 사용할 수 없습니다\.|Live monitoring is unavailable\.)$"
    )
    rooms = re.compile(r"실시간 협업 룸|Live collaboration rooms", re.I)
    org_label = re.compile(rf"^{re.escape(session['organization']['label'])}$")
    visit(admin, expect, origin, MONITORING, monitoring_unavailable)
    visit(admin, expect, origin, ROOMS, rooms)
    visit(admin, expect, origin, ORGANIZATION, org_label)
    check_tickets(admin, session, expect)

    admin.goto(origin + "/" + FLEET)
    verify_rows(admin, expect, ("pc1", "pc2"))
    fleet(admin).locator('[data-device-id="pc2"]').first.click()
    expect(admin.get_by_role("heading", name=office_two).first).to_be_visible()

    second = browser.new_page()
    second.goto(origin + "/auth/login")
    second.locator('button[data-subject="u2"]').click()
    expect(second.locator(".rete-portal")).to_be_visible()
    viewer = api(second, "/me")
    require(viewer["principal"]["role"] == "viewer" and not viewer["permissions"]["organization"],
            "u2 is not a scoped viewer")
    verify_rows(second, expect, ("pc1",))
    expect(fleet(second).locator('[data-device-id="pc2"]')).to_have_count(0)
    expect(fleet(second)).not_to_contain_text(DEVICES["pc2"])

    admin.get_by_test_id("fleet-tab-all").click()
    previous = fleet(admin)
    expect(previous.locator('[data-device-id="pc2"]')).to_have_count(0)
    expect(previous.get_by_text(DEVICES["pc2"], exact=True)).to_have_count(0)
    expect(admin.get_by_role("heading", name=office_two)).to_have_count(0)
    expect(previous.locator('[data-device-id="pc1"]').first).to_contain_text(DEVICES["pc1"])

    forbidden = re.compile(r"^(접근 권한이 없습니다|Access denied)$")
    body = second.locator(".rc-route-host__body")
    second.goto(origin + "/" + MONITORING)
    expect(body.get_by_role("heading", name=forbidden)).to_be_visible()
    expect(body.get_by_role("heading", name=monitoring)).to_have_count(0)
    expect(body.locator(".rm-monitoring")).to_have_count(0)
    second.screenshot(path=output / "console-viewer-monitoring.png")
    second.goto(origin + "/" + ORGANIZATION)
    expect(body.get_by_role("heading", name=forbidden)).to_be_visible()
    expect(body.get_by_role("heading", name=org_label)).to_have_count(0)
    expect(body.locator('[data-testid="organization"]')).to_have_count(0)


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
            check(browser, config["origin"], args.output, expect)
        finally:
            browser.close()
    print("PASS console redesign shell, viewer scope, monitoring, rooms and organization")


if __name__ == "__main__":
    raise SystemExit(main())
