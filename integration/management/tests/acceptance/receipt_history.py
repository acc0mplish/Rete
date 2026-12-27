#!/usr/bin/env python3
"""Verify PRD-26 against a fresh setup.py HTTPS/OIDC fixture."""

import argparse
from datetime import datetime
import hashlib
import json
from pathlib import Path
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

from check import API, api, require, sign_in, spki_pin
from fleet import detail, target
from receipts import replay


HISTORY = "/assignment-receipts"
ORGANIZATION = "/#/manage/organization"
DEVICES = ("pc1", "pc2")
MOBILE = {"width": 390, "height": 844}


def seed_receipts(page, revision, generations):
    originals = {}
    require(api(page, HISTORY, revision=revision)["total"] == 0,
            "Use a fresh setup.py fixture with no existing receipts")
    for index in range(21):
        device_id = DEVICES[index % len(DEVICES)]
        operation_id = str(uuid4())
        device = detail(page, revision, device_id)
        # The last operation leaves the device unchanged.
        owner = device["owner"] if index == 20 else f"PRD-26 owner {index}"
        updated = int(index != 20)
        payload = json.dumps({"targets": [target(device)], "changes": {"owner": owner}})
        require(replay(page, revision, operation_id, payload, 200) == {"updated": updated},
                f"Unexpected assignment result for operation {operation_id}")
        original = api(page, f"{HISTORY}/{operation_id}", revision=revision)
        generation = generations[device_id]
        encoded_targets = json.dumps([[device_id, generation]], separators=(",", ":"))
        require(original == {
            "operationId": operation_id,
            "completedAt": original["completedAt"],
            "updated": updated,
            "snapshotHash": hashlib.sha256(encoded_targets.encode("utf-8")).hexdigest(),
            "targets": [{
                "id": device_id,
                "generation": generation,
                "outcome": "updated" if updated else "unchanged",
            }],
        }, f"Original receipt does not match assignment {operation_id}")
        originals[operation_id] = original
    return originals


def classification(page, revision):
    keys = ("alias", "group", "owner", "tags", "editVersion")
    snapshot = {}
    for device_id in DEVICES:
        device = detail(page, revision, device_id)
        history = device["history"].copy()
        observed_at = history.pop("observedAt")
        instant = datetime.strptime(observed_at, "%Y-%m-%dT%H:%M:%S.%fZ")
        require(instant.isoformat(timespec="milliseconds") + "Z" == observed_at,
                f"Invalid history.observedAt for {device_id}")
        snapshot[device_id] = {key: device[key] for key in keys}
        snapshot[device_id]["history"] = history
    return snapshot


def receipt_summary(receipt):
    return {
        "operationId": receipt["operationId"],
        "completedAt": receipt["completedAt"],
        "targetCount": len(receipt["targets"]),
        "updated": receipt["updated"],
        "snapshotHash": receipt["snapshotHash"],
    }


def check_width(page):
    require(page.evaluate("""() => window.innerWidth === 390 &&
        document.documentElement.scrollWidth <= window.innerWidth + 1"""),
            "History UI causes horizontal overflow at 390px")


def check_detail(page, expect, origin, opener, receipt):
    operation_id = receipt["operationId"]
    endpoint = origin + API + HISTORY + "/" + operation_id
    with page.expect_response(lambda response: response.url == endpoint
                              and response.request.method == "GET") as result:
        opener.press("Enter")
    response = result.value
    require(response.status == 200 and response.json() == receipt,
            f"Reopened result differs from original operation {operation_id}")

    panel = page.get_by_test_id("assignment-receipt")
    expect(panel).to_be_visible()
    expect(panel.locator("time")).to_have_attribute("datetime", receipt["completedAt"])
    expect(panel.get_by_test_id("receipt-hash")).to_have_text(receipt["snapshotHash"])
    updated = receipt["updated"]
    targets = receipt["targets"]
    expect(panel.get_by_role("status")).to_have_text(f"{updated}대 변경 · {len(targets) - updated}대 동일")
    rows = panel.get_by_test_id("receipt-target")
    expect(rows).to_have_count(len(targets))
    for index, entry in enumerate(targets):
        row = rows.nth(index)
        expect(row.get_by_role("rowheader")).to_have_text(entry["id"])
        expect(row.get_by_role("cell")).to_have_text([
            str(entry["generation"]), "변경" if entry["outcome"] == "updated" else "동일",
        ])
    check_width(page)


def check_history(page, origin, revision, originals, expect):
    # Stable sort preserves operation ID order when completion times tie.
    ordered = sorted(
        sorted(originals),
        key=lambda operation_id: datetime.fromisoformat(
            originals[operation_id]["completedAt"].replace("Z", "+00:00")
        ),
        reverse=True,
    )
    first, second = ordered[:20], ordered[20:]
    endpoint = origin + API + HISTORY
    panel = page.get_by_role("region", name="내 분류 작업")
    rows = page.get_by_test_id("history-row")
    device = page.get_by_test_id("history-device")
    operation = page.get_by_test_id("history-operation")
    apply = page.get_by_test_id("history-apply")
    prev = page.get_by_test_id("history-prev")
    next_page = page.get_by_test_id("history-next")

    def show(button, ids, total, query, *, page_number=1, has_next=False):
        with page.expect_response(lambda response: response.url.split("?", 1)[0] == endpoint
                                  and response.request.method == "GET") as result:
            button.press("Enter")
        response = result.value
        require(parse_qs(urlsplit(response.url).query, keep_blank_values=True) == query,
                "History request has incorrect query parameters")
        require(response.status == 200, f"History HTTP {response.status}")
        body = response.json()
        require(body["scopeRevision"] == revision and body["total"] == total
                and body["items"] == [receipt_summary(originals[operation_id]) for operation_id in ids],
                "History response has incorrect totals, ordering or receipts")
        cursor = body["nextCursor"]
        require((isinstance(cursor, str) and bool(cursor)) if has_next else cursor is None,
                "Unexpected next cursor")
        expect(panel.get_by_role("status")).to_contain_text(f"총 {total}건 · {page_number}페이지")
        expect(rows).to_have_count(len(ids))
        for index, operation_id in enumerate(ids):
            row = rows.nth(index)
            receipt = originals[operation_id]
            updated = receipt["updated"]
            expect(row).to_contain_text(operation_id)
            expect(row.locator("time")).to_have_attribute("datetime", receipt["completedAt"])
            expect(row).to_contain_text(f"{updated}대 변경 · {len(receipt['targets']) - updated}대 동일")
        check_width(page)
        return cursor

    page.get_by_test_id("nav-organization").click()
    expect(page).to_have_url(origin + ORGANIZATION)
    cursor = show(page.get_by_test_id("history-toggle"), first, 21, {}, has_next=True)
    show(next_page, second, 21, {"cursor": [cursor]}, page_number=2)
    old_id = second[0]
    check_detail(page, expect, origin, rows.get_by_test_id("history-open"), originals[old_id])
    show(prev, first, 21, {}, has_next=True)

    device_id = originals[old_id]["targets"][0]["id"]
    matching = [item for item in ordered if originals[item]["targets"][0]["id"] == device_id]
    device.fill(device_id)
    show(apply, matching, len(matching), {"device": [device_id]})
    operation.fill(old_id)
    show(apply, [old_id], 1, {"device": [device_id], "operationId": [old_id]})
    other_device = next(item for item in DEVICES if item != device_id)
    device.fill(other_device)
    show(apply, [], 0, {"device": [other_device], "operationId": [old_id]})

    device.fill("")
    show(apply, [old_id], 1, {"operationId": [old_id]})
    show(page.get_by_test_id("history-reset"), first, 21, {}, has_next=True)
    expect(device).to_have_value("")
    expect(operation).to_have_value("")


def check_denial(viewer, anonymous, origin, revision, operation_id, expect):
    sign_in(viewer, origin, "u2")
    session = api(viewer, "/me")
    require(session["principal"]["role"] == "viewer", "u2 must be a viewer")
    anonymous.goto(origin)
    for path in (HISTORY, f"{HISTORY}/{operation_id}"):
        require(api(viewer, path, 403, session["scopeRevision"]) == {"code": "forbidden"},
                f"Viewer denial for {path} returned unexpected data")
        require(api(anonymous, path, 401, revision) == {"code": "unauthenticated"},
                f"Anonymous denial for {path} returned unexpected data")

    viewer.goto(origin + ORGANIZATION)
    expect(viewer.get_by_text("접근 권한이 없습니다", exact=True)).to_be_visible()
    anonymous.goto(origin + ORGANIZATION)
    expect(anonymous.get_by_test_id("sign-in")).to_be_visible()
    for page in (viewer, anonymous):
        for test_id in ("history-toggle", "history-row", "assignment-receipt"):
            expect(page.get_by_test_id(test_id)).to_have_count(0)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True, help="Fresh setup.py server.json")
    parser.add_argument("--chrome", action="store_true", help="Use installed Chrome")
    args = parser.parse_args()

    from playwright.sync_api import expect, sync_playwright

    config_path = args.config.resolve(strict=True)
    config = json.loads(config_path.read_text(encoding="utf-8"))
    provider = json.loads(config_path.with_name("provider.json").read_text(encoding="utf-8"))
    generations = {device["id"]: device["generation"] for device in config["devices"]}
    require(generations.keys() == set(DEVICES), "Use the default setup.py two-device fixture")
    origin = config["origin"]
    require(origin == "https://console.localhost:9443", "Use the local synthetic setup.py fixture")
    pins = ",".join(spki_pin(cert) for cert in (config["tls"]["cert"], provider["cert"]))
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(
            channel="chrome" if args.chrome else "chromium",
            args=[f"--ignore-certificate-errors-spki-list={pins}"],
        )
        try:
            with browser.new_context(viewport=MOBILE) as writer:
                page = writer.new_page()
                sign_in(page, origin, "u1")
                session = api(page, "/me")
                require(session["principal"]["role"] == "admin", "u1 must be an admin")
                revision = session["scopeRevision"]
                originals = seed_receipts(page, revision, generations)
                before = classification(page, revision)

            # Drop browser state and create a second session through OIDC.
            admin, viewer, anonymous = [browser.new_context(viewport=MOBILE).new_page() for _ in range(3)]
            sign_in(admin, origin, "u1")
            revision = api(admin, "/me")["scopeRevision"]
            check_history(admin, origin, revision, originals, expect)
            check_denial(viewer, anonymous, origin, revision, next(iter(originals)), expect)
            require(classification(admin, revision) == before,
                    "History reads changed classification, edit versions or change history")
        finally:
            browser.close()
    print("PASS PRD-26 OIDC relogin, 20+1 receipts, filters, original detail, access and 390px layout")


if __name__ == "__main__":
    main()
