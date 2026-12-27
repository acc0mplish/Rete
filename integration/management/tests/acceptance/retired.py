#!/usr/bin/env python3
"""Prepare and verify PRD-20 against the local setup.py HTTPS/OIDC fixture."""

import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import subprocess

from check import API, DEVICES, api, inventory, require, sign_in, spki_pin


ORIGIN = "https://console.localhost:9443"
ISSUER = "https://localhost:9445"
ORGANIZATION = "/#/manage/organization"
RETIRED = "/retired"
SITES = ("s1", "s2")
SYNTHETIC = {
    f"prd20-retired-{index:02d}": SITES[index % len(SITES)] for index in range(21)
}


def fixture(path):
    config = json.loads(path.read_text(encoding="utf-8"))
    devices = config["devices"]
    require(
        path.name == "server.json"
        and config["origin"] == ORIGIN
        and config["oidc"]["issuer"] == ISSUER
        and config["db"] == str(path.with_name("fleet.sqlite"))
        and {site["id"] for site in config["sites"]} == set(SITES)
        and len(devices) == len(DEVICES)
        and {device["id"]: device["name"] for device in devices} == DEVICES
        and all(
            device["site"] == site and device["generation"] == 1
            for device, site in zip(devices, SITES)
        ),
        "use a local setup.py server.json fixture",
    )
    return config


def prepare(config):
    synthetic = [
        {
            "id": device_id,
            "name": device_id,
            "site": site,
            "generation": 1,
            "fingerprint": sha256(device_id.encode("ascii")).hexdigest(),
        }
        for device_id, site in SYNTHETIC.items()
    ]
    # Claim a fresh database exclusively. SQLite initializes the empty file.
    descriptor = os.open(config["db"], os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    os.close(descriptor)
    subprocess.run(
        [
            "node", "--input-type=module", "-e",
            """
            import { readFileSync } from 'node:fs'
            import { createRegistry } from './registry.mjs'
            const { config, synthetic } = JSON.parse(readFileSync(0, 'utf8'))
            createRegistry({ ...config, devices: [...config.devices, ...synthetic] }).close()
            createRegistry(config).close()
            """,
        ],
        cwd=Path(__file__).resolve().parents[2],
        input=json.dumps({"config": config, "synthetic": synthetic}),
        text=True,
        check=True,
        timeout=30,
    )
    print("PASS prepared two active and 21 retired installations")


def expect_rows(page, expect, ids):
    rows = page.get_by_test_id("retired-row")
    expect(rows).to_have_count(len(ids))
    for device_id in ids:
        expect(rows.filter(has_text=device_id)).to_be_visible()
    return rows


def check_page(page, expect, action, allowed, size, has_next):
    with page.expect_response(
        lambda response: response.request.method == "GET"
        and response.url.split("?", 1)[0] == ORIGIN + API + RETIRED
    ) as pending:
        action()
    response = pending.value
    require(response.status == 200, f"retired inventory HTTP {response.status}")
    body = response.json()
    ids = [item["id"] for item in body["items"]]
    require(
        body["total"] == len(allowed) and len(ids) == len(set(ids)) == size
        and set(ids) <= allowed and bool(body["nextCursor"]) == has_next,
        "retired page returned incorrect total, rows or cursor",
    )
    expect_rows(page, expect, ids)
    expect(page.get_by_role("region", name="퇴역 기기").get_by_role("status")).to_contain_text(
        f"총 {len(allowed)}대"
    )
    return body["items"]


def check_width(page):
    require(
        page.evaluate("""() => {
            const root = document.documentElement;
            return window.innerWidth === 390 && root.scrollWidth <= root.clientWidth
                && document.body.scrollWidth <= root.clientWidth;
        }"""),
        "retired view has horizontal overflow at 390px",
    )


def check_admin(page, expect):
    sign_in(page, ORIGIN, "u1")
    session = api(page, "/me")
    require(session["principal"]["role"] == "admin", "u1 is not admin")
    revision = session["scopeRevision"]
    inventory(page, revision, DEVICES)
    active = api(page, "/clients/pc1", revision=revision)["device"]
    require(active["enrollment"]["events"][0]["kind"] == "registered",
            "admin could not read active installation enrollment history")
    expect(page.get_by_test_id("device-row")).to_have_count(2)

    page.get_by_test_id("nav-organization").click()
    all_ids = set(SYNTHETIC)
    first = check_page(
        page, expect, lambda: page.get_by_test_id("retired-toggle").press("Enter"),
        all_ids, 20, True,
    )
    check_width(page)
    second = check_page(page, expect, page.get_by_test_id("retired-next").click, all_ids, 1, False)
    first_ids = {item["id"] for item in first}
    require({second[0]["id"]} == all_ids - first_ids, "second page did not contain the remaining ID")
    previous = check_page(page, expect, page.get_by_test_id("retired-prev").click, all_ids, 20, True)
    require(previous == first, "previous page did not restore the first page")

    search = page.get_by_test_id("retired-search")
    site = page.get_by_test_id("retired-site")
    apply = page.get_by_test_id("retired-apply")
    reset = page.get_by_test_id("retired-reset")
    device_id = "prd20-retired-01"
    search.fill("RETIRED-01")
    filtered = check_page(page, expect, apply.click, {device_id}, 1, False)
    item = filtered[0]
    events = item["events"]
    require(
        item["siteId"] == SYNTHETIC[device_id] and item["generation"] == 1
        and [event["kind"] for event in events] == ["retired", "registered"]
        and events[0]["recordedAt"] == item["retiredAt"]
        and all(event["siteId"] == item["siteId"] and event["generation"] == 1 for event in events),
        "retired history did not retain registration and retirement",
    )
    row = page.get_by_test_id("retired-row").filter(has_text=device_id)
    history = row.get_by_test_id("retired-events")
    expect(history).to_have_attribute("aria-expanded", "false")
    history.press("Enter")
    expect(history).to_have_attribute("aria-expanded", "true")
    history_items = row.get_by_role("listitem")
    expect(history_items).to_have_count(2)
    expect(history_items.nth(0)).to_contain_text("퇴역")
    expect(history_items.nth(1)).to_contain_text("등록")
    check_width(page)

    search.fill("")
    site.select_option("s2")
    site_ids = {device_id for device_id, site_id in SYNTHETIC.items() if site_id == "s2"}
    check_page(page, expect, apply.click, site_ids, len(site_ids), False)
    check_page(page, expect, reset.click, all_ids, 20, True)
    expect(search).to_have_value("")
    expect(site).to_have_value("")
    check_width(page)

    api(page, f"/clients/{device_id}", 404, revision)
    page.get_by_test_id("nav-clients").click()
    expect(page.get_by_test_id("device-row")).to_have_count(2)
    for name in DEVICES.values():
        expect(page.get_by_test_id("device-row").filter(has_text=name)).to_be_visible()
    expect(page.get_by_test_id("retired-row")).to_have_count(0)
    inventory(page, revision, DEVICES)


def check_viewer(page, expect):
    page.goto(ORIGIN)
    api(page, RETIRED, 401)
    sign_in(page, ORIGIN, "u2")
    session = api(page, "/me")
    require(session["principal"]["role"] == "viewer", "u2 is not viewer")
    revision = session["scopeRevision"]
    api(page, RETIRED, 403, revision)
    detail = api(page, "/clients/pc1", revision=revision)["device"]
    require("enrollment" not in detail, "viewer received the existing enrollment history")
    page.get_by_test_id("open-device").click()
    expect(page.get_by_role("heading", name=DEVICES["pc1"], exact=True)).to_be_visible()
    expect(page.get_by_test_id("enrollment-history")).to_have_count(0)
    page.goto(ORIGIN + ORGANIZATION)
    expect(page.get_by_text("접근 권한이 없습니다", exact=True)).to_be_visible()
    expect(page.get_by_test_id("retired-toggle")).to_have_count(0)


def check_browser(path, config, chrome):
    from playwright.sync_api import expect, sync_playwright

    provider = json.loads(path.with_name("provider.json").read_text(encoding="utf-8"))
    pins = ",".join(spki_pin(cert) for cert in (config["tls"]["cert"], provider["cert"]))
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(
            channel="chrome" if chrome else "chromium",
            args=[f"--ignore-certificate-errors-spki-list={pins}"],
        )
        try:
            check_admin(browser.new_page(viewport={"width": 390, "height": 844}), expect)
            check_viewer(browser.new_page(viewport={"width": 390, "height": 844}), expect)
        finally:
            browser.close()
    print("PASS PRD-20 retired pagination, filters, history, mobile layout and access boundaries")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--prepare", action="store_true", help="seed a fresh database before server startup")
    mode.add_argument("--chrome", action="store_true", help="check using installed Chrome")
    args = parser.parse_args()
    path = args.config.resolve(strict=True)
    config = fixture(path)
    if args.prepare:
        prepare(config)
    else:
        check_browser(path, config, args.chrome)


if __name__ == "__main__":
    main()
