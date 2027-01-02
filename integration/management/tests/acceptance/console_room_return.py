#!/usr/bin/env python3
"""Verify a live room is restored and revalidated after browser history back on the local fixture."""

import argparse, json, tempfile, uuid
from pathlib import Path
from check import api, require, sign_in, spki_pin
from console_navigation import FLEET, ROOMS, click_nav


def check_room_return(page, origin, expect):
    page.set_viewport_size({"width": 1280, "height": 720})
    title = f"Return check {uuid.uuid4().hex[:12]}"
    first, second = "before return", "after return"
    click_nav(page, expect, origin, ROOMS)
    expect(page.get_by_test_id("live-rooms")).to_be_visible()
    expect(page.get_by_test_id("room-loading")).to_have_count(0)
    expect(page.get_by_test_id("room-title")).to_be_visible()
    page.get_by_test_id("room-title").fill(title)
    page.get_by_test_id("room-create").click()
    active = page.get_by_test_id("room-active")
    expect(active).to_be_visible()
    expect(active.locator(".live-rooms-room-title")).to_have_text(title)
    page.get_by_test_id("room-text").fill(first)
    page.get_by_test_id("room-send").click()
    expect(active.get_by_text(first, exact=True)).to_be_visible()

    click_nav(page, expect, origin, FLEET)
    expect(page.locator(".rc-fleet")).to_be_visible()
    with page.expect_response(
        lambda r: r.request.method == "GET"
        and r.url.split("?", 1)[0].endswith("/api/management/me")
    ) as me:
        page.go_back()
    require(me.value.status == 200, "/api/management/me did not return 200 after history back")
    expect(page).to_have_url(origin + "/" + ROOMS)
    expect(page.get_by_test_id("live-rooms")).to_be_visible()
    item = page.locator(".live-rooms-list-item").filter(has_text=title)
    expect(item).to_be_visible()
    expect(item.locator(".live-rooms-room-name")).to_have_text(title)
    open_button = item.get_by_test_id("room-open")
    expect(open_button).to_be_visible()
    with page.expect_response(
        lambda r: r.request.method == "POST"
        and r.url.split("?", 1)[0].endswith("/api/management/rooms")
    ) as listed:
        open_button.click()
    require(listed.value.status == 200, "room list revalidation did not return 200")
    active = page.get_by_test_id("room-active")
    expect(active).to_be_visible()
    expect(active.locator(".live-rooms-room-title")).to_have_text(title)
    expect(active.get_by_text(first, exact=True)).to_be_visible()
    page.get_by_test_id("room-text").fill(second)
    page.get_by_test_id("room-send").click()
    expect(active.get_by_text(second, exact=True)).to_be_visible()
    page.get_by_test_id("room-end").click()
    expect(active).to_have_count(0)
    expect(item).to_have_count(0)
    expect(page.get_by_test_id("room-error")).to_have_count(0)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True, help="server.json path")
    parser.add_argument("--output", type=Path, help="optional screenshot directory")
    parser.add_argument("--chrome", action="store_true", help="Use installed Chrome")
    args = parser.parse_args()
    from playwright.sync_api import expect, sync_playwright
    config_path = args.config.resolve(strict=True)
    config = json.loads(config_path.read_text(encoding="utf-8"))
    provider = json.loads(config_path.with_name("provider.json").read_text(encoding="utf-8"))
    pins = ",".join(spki_pin(cert) for cert in (config["tls"]["cert"], provider["cert"]))
    if args.output:
        args.output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="rete-room-return-") as profile, sync_playwright() as playwright:
        browser = playwright.chromium.launch_persistent_context(
            profile,
            channel="chrome" if args.chrome else "chromium",
            args=[f"--ignore-certificate-errors-spki-list={pins}"],
            viewport={"width": 1280, "height": 720},
        )
        try:
            admin = browser.pages[0]
            origin = config["origin"]
            sign_in(admin, origin, "u1")
            session = api(admin, "/me")
            require(session["principal"]["role"] == "admin", "u1 is not an administrator")
            expect(admin.locator(".rete-portal")).to_be_visible()
            check_room_return(admin, origin, expect)
            if args.output:
                admin.screenshot(path=args.output / "console-room-return-admin.png")
        finally:
            browser.close()
    print("PASS room return restores the active room, revalidates it, accepts chat and ends it")


if __name__ == "__main__":
    raise SystemExit(main())
