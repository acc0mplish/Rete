#!/usr/bin/env python3
"""Check the initial PRD-7 outage against a running HTTPS test fixture."""

import argparse
import json
from pathlib import Path

from check import DEVICES, api, require, sign_in, spki_pin, unreported


OUTAGE = {"site": {"id": "s1", "label": "서울"}, "lastConfirmedAt": None}


def listing(page, revision, states, collection, query=""):
    result = api(page, "/clients" + query, revision=revision)
    counts = {
        state: list(states.values()).count(state)
        for state in ("normal", "delayed", "long-unreported", "never-reported", "pending")
    }
    rows = {row["id"]: row for row in result["items"]}
    require(
        result["scopeRevision"] == revision
        and result["total"] == len(result["items"]) == len(states)
        and rows.keys() == states.keys()
        and result["counts"] == counts
        and result["collection"] == collection,
        f"/clients{query} scope, counts or collection mismatch",
    )
    for device_id, state in states.items():
        row = rows[device_id]
        require(
            row["name"] == DEVICES[device_id] and row["reportState"] == state
            and row["lastReportAt"] is None and row["os"] == "unknown",
            f"{device_id} initial report state mismatch",
        )


def sign_in_scope(page, origin, subject, role, sites):
    sign_in(page, origin, subject)
    session = api(page, "/me")
    require(
        session["principal"]["role"] == role
        and {site["id"] for site in session["scope"]["sites"]} == sites,
        f"{subject} role or site scope mismatch",
    )
    return session["scopeRevision"]


def check_outage(admin, viewer, origin, expect):
    affected = {"pc1": "pending"}
    unaffected = {"pc2": "never-reported"}
    revision = sign_in_scope(admin, origin, "u1", "admin", {"s1", "s2"})
    listing(admin, revision, affected | unaffected, [OUTAGE])
    listing(admin, revision, affected, [OUTAGE], "?site=s1")
    listing(admin, revision, unaffected, [], "?site=s2")

    pc1 = api(admin, "/clients/pc1", revision=revision)["device"]
    require(
        pc1["id"] == "pc1" and pc1["site"] == OUTAGE["site"]
        and pc1["collectionOutage"] == OUTAGE
        and pc1["reportState"] == "pending" and pc1["lastReportAt"] is None,
        "pc1 detail outage mismatch",
    )
    pc2 = api(admin, "/clients/pc2", revision=revision)["device"]
    unreported(pc2)
    require(pc2["collectionOutage"] is None, "pc2 detail unexpectedly has an outage")

    warning = admin.get_by_role("status").filter(
        has_text="일부 사업장의 보고 수집이 지연되고 있습니다"
    )
    expect(warning.get_by_role("listitem")).to_have_text(["서울 · 마지막 확인 기록 없음"])
    rows = admin.get_by_test_id("device-row")
    expect(rows).to_have_count(2)
    first = rows.filter(has_text=DEVICES["pc1"])
    second = rows.filter(has_text=DEVICES["pc2"])
    expect(first.get_by_text("판정 보류", exact=True)).to_be_visible()
    expect(second.get_by_text("최초 미보고", exact=True)).to_be_visible()
    first.get_by_test_id("open-device").click()
    detail = admin.get_by_test_id("detail")
    expect(detail.get_by_role("heading", name=DEVICES["pc1"])).to_be_visible()
    expect(detail.get_by_text("서울 보고 수집 장애", exact=True)).to_be_visible()
    expect(detail.get_by_text("수집 마지막 확인 · 기록 없음", exact=True)).to_be_visible()
    expect(detail.get_by_text("판정 보류", exact=True)).to_be_visible()

    revision = sign_in_scope(viewer, origin, "u2", "viewer", {"s1"})
    listing(viewer, revision, affected, [OUTAGE])
    listing(viewer, revision, {}, [], "?site=s2")
    require(
        api(viewer, "/clients/pc2", 404, revision) == {"code": "not-found"},
        "viewer can distinguish an out-of-scope device",
    )
    viewer_rows = viewer.get_by_test_id("device-row")
    expect(viewer_rows).to_have_count(1)
    expect(viewer_rows.filter(has_text=DEVICES["pc1"]).get_by_text("판정 보류", exact=True)).to_be_visible()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True, help="Fixture server-outage.json")
    parser.add_argument("--chrome", action="store_true", help="Use installed Chrome")
    args = parser.parse_args()

    try:
        from playwright.sync_api import expect, sync_playwright

        path = args.config.resolve(strict=True)
        config = json.loads(path.read_text(encoding="utf-8"))
        pins = ",".join(spki_pin(cert) for cert in (config["tls"]["cert"], path.with_name("provider.pem")))
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(
                channel="chrome" if args.chrome else "chromium",
                args=[f"--ignore-certificate-errors-spki-list={pins}"],
            )
            try:
                admin = browser.new_page()
                viewer = browser.new_page()
                check_outage(admin, viewer, config["origin"], expect)
            finally:
                browser.close()
    except Exception as error:
        print(f"FAIL {error}")
        return 1

    print("PASS PRD-7 initial outage, mixed inventory and viewer isolation")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
