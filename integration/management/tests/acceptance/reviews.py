#!/usr/bin/env python3
"""Check PRD-15 against a fresh, running fleet.py --prepare HTTPS/OIDC fixture."""

import argparse
from contextlib import contextmanager
from datetime import datetime, timedelta
import json
from pathlib import Path
import re

from check import API, require, spki_pin
from outage import sign_in_scope
from reports import send_report


REVIEW_URL = API + "/site-reviews/czE"  # Unpadded base64url for s1.
ACTION_FIELDS = ("acknowledgedBy", "acknowledgedAt", "owner", "claimedAt")
MOBILE = {"width": 390, "height": 844}


@contextmanager
def observe_reviews(page):
    # Observe the real response without consuming the application's body. Drop a
    # successful POST only after the server has committed and returned its result.
    page.evaluate("""path => {
        const nativeFetch = window.fetch;
        const state = window.reviewFixture = {calls: [], dropNextPost: false};
        state.restore = () => { window.fetch = nativeFetch; };
        window.fetch = async (input, init) => {
            const request = new Request(input, init);
            const url = new URL(request.url);
            if (url.origin !== location.origin || url.pathname !== path) {
                return nativeFetch(input, init);
            }
            const call = {method: request.method};
            state.calls.push(call);
            const drop = state.dropNextPost && call.method === "POST";
            if (drop) state.dropNextPost = false;
            if (call.method === "POST") call.request = await request.clone().json();
            const response = await nativeFetch(input, init);
            call.status = response.status;
            call.body = await response.clone().json();
            if (drop && response.ok) {
                call.dropped = true;
                throw new TypeError("Fixture dropped a committed review response");
            }
            return response;
        };
    }""", REVIEW_URL)
    try:
        yield
    finally:
        page.evaluate("""() => {
            window.reviewFixture.restore();
            delete window.reviewFixture;
        }""")


def observed(page, index, method, status):
    page.wait_for_function(
        "index => window.reviewFixture.calls[index]?.body !== undefined", arg=index,
    )
    calls = page.evaluate("() => window.reviewFixture.calls")
    require(len(calls) == index + 1, f"Unexpected additional review requests: {calls}")
    call = calls[index]
    require((call["method"], call["status"]) == (method, status),
            f"Expected review {method} HTTP {status}, received {call}")
    return call


def check_review(body, affected, *, acknowledged=False, claimed=False):
    require(set(body) == {"siteId", "cause", "affected", "revision", *ACTION_FIELDS}
            and (body["siteId"], body["cause"], body["affected"]) == ("s1", "report-delay", affected)
            and re.fullmatch(r"[0-9a-f]{64}", body["revision"]),
            f"Unexpected site review: {body}")
    for actor, timestamp, expected in (
        ("acknowledgedBy", "acknowledgedAt", acknowledged),
        ("owner", "claimedAt", claimed),
    ):
        require(body[actor] == ("m1" if expected else None), f"Unexpected {actor}: {body}")
        if expected:
            value = datetime.fromisoformat(body[timestamp].replace("Z", "+00:00"))
            require(value.utcoffset() == timedelta(0), f"{timestamp} must be UTC")
        else:
            require(body[timestamp] is None, f"Unexpected {timestamp}: {body}")
    return body


def check_viewer(page, origin, expect):
    revision = sign_in_scope(page, origin, "u2", "viewer", {"s1"})
    page.get_by_test_id("toggle-diagnostics").click()
    expect(page.locator('[data-testid="diagnostic-site"][data-site-id="s1"]')).to_be_visible()
    for test_id in ("open-site-review", "site-review", "acknowledge-site", "claim-site"):
        expect(page.get_by_test_id(test_id)).to_have_count(0)

    results = page.evaluate("""async ([path, revision]) => {
        const headers = {"X-Rete-Scope-Revision": revision, "Content-Type": "application/json"};
        const get = await fetch(path, {headers, cache: "no-store"});
        const post = await fetch(path, {method: "POST", headers, body: JSON.stringify({
            action: "acknowledge", revision: "0".repeat(64),
        })});
        return [[get.status, await get.clone().json()], [post.status, await post.clone().json()]];
    }""", [REVIEW_URL, revision])
    require(results == [[403, {"code": "forbidden"}]] * 2,
            f"Viewer review access was not denied: {results}")


def select_device(page, name, expect):
    page.get_by_test_id("search").fill(name)
    expect(page.get_by_test_id("site-review")).to_have_count(0)
    row = page.get_by_test_id("device-row")
    expect(row).to_have_count(1)
    expect(row).to_contain_text(name)
    page.get_by_test_id("toggle-diagnostics").click()
    return page.locator('[data-testid="diagnostic-site"][data-site-id="s1"]')


def check_failure(page, expect):
    reload_review = page.get_by_test_id("reload-site-review")
    expect(reload_review).to_be_visible()
    for action in ("acknowledge-site", "claim-site"):
        expect(page.get_by_test_id(action).filter(visible=True)).to_have_count(0)
    return reload_review


def report_normal(reporter, directory, device):
    if device == "pc3":
        reporter = {**reporter, "id": "pc3", "cert": str(directory / "other.pem"),
                    "key": str(directory / "other.key")}
    send_report(reporter, {"sequence": 1, "os": "linux", "version": "1.0.0"})


def check_admin(page, origin, reporter, directory, expect):
    sign_in_scope(page, origin, "u1", "admin", {"s1", "s2"})
    expect(page.get_by_test_id("device-row")).to_have_count(3)
    site = select_device(page, "Office-One", expect)
    expect(site).to_contain_text("영향 기기 1대")
    panel = page.get_by_test_id("site-review")
    acknowledge = page.get_by_test_id("acknowledge-site")
    claim = page.get_by_test_id("claim-site")

    with observe_reviews(page):
        opener = site.get_by_test_id("open-site-review")
        opener.focus()
        page.keyboard.press("Enter")
        expect(panel).to_be_visible()
        expect(panel).to_contain_text("보고 지연")
        expect(panel).to_contain_text("검색 조건과 무관한 사업장 전체 집계")
        expect(panel).to_contain_text("영향 기기 2대")
        expect(panel).to_contain_text("미확인")
        expect(panel).to_contain_text("미지정")
        expect(acknowledge).to_be_enabled()
        expect(page.locator('[data-testid="claim-site"]:visible:enabled')).to_have_count(0)
        initial = check_review(observed(page, 0, "GET", 200)["body"], 2)
        require(panel.evaluate("""element => {
            const root = document.documentElement;
            const bounds = element.getBoundingClientRect();
            return innerWidth === 390 && root.scrollWidth <= root.clientWidth
                && bounds.left >= -1 && bounds.right <= root.clientWidth + 1
                && element.scrollWidth <= element.clientWidth + 1;
        }"""), "390px review panel overflows")

        report_normal(reporter, directory, "pc1")
        acknowledge.click()
        reload_review = check_failure(page, expect)
        expect(panel.get_by_role("alert")).to_contain_text("진단 상태가 변경되었습니다.")
        stale = observed(page, 1, "POST", 409)
        require(stale["request"] == {"action": "acknowledge", "revision": initial["revision"]}
                and stale["body"] == {"code": "stale-review"}, f"Unexpected stale write: {stale}")

        reload_review.click()
        expect(acknowledge).to_be_enabled()
        expect(panel).to_contain_text("1대")
        fresh = check_review(observed(page, 2, "GET", 200)["body"], 1)
        require(fresh["revision"] != initial["revision"], "Recovery did not change the revision")

        page.evaluate("() => { window.reviewFixture.dropNextPost = true; }")
        acknowledge.click()
        reload_review = check_failure(page, expect)
        expect(panel.get_by_role("alert")).to_contain_text("진단 상태를 확인하지 못했습니다.")
        lost = observed(page, 3, "POST", 200)
        require(lost.get("dropped") and
                lost["request"] == {"action": "acknowledge", "revision": fresh["revision"]},
                f"Expected a committed acknowledgment with a dropped response: {lost}")
        saved = check_review(lost["body"], 1, acknowledged=True)
        require(saved["revision"] != fresh["revision"], "Acknowledgment did not change revision")

        reload_review.click()
        expect(claim).to_be_enabled()
        require(observed(page, 4, "GET", 200)["body"] == saved,
                "GET did not recover the committed acknowledgment")

        expect(panel.locator("time")).to_have_attribute("datetime", saved["acknowledgedAt"])
        claim.click()
        expect(panel.locator("time")).to_have_count(2)
        claimed = observed(page, 5, "POST", 200)
        require(claimed["request"] == {"action": "claim", "revision": saved["revision"]},
                f"Claim used the wrong revision: {claimed}")
        result = check_review(claimed["body"], 1, acknowledged=True, claimed=True)
        require(result["revision"] != saved["revision"]
                and result["acknowledgedAt"] == saved["acknowledgedAt"],
                "Claim did not advance the revision or changed the original acknowledgment")
        expect(panel.locator("time").nth(1)).to_have_attribute("datetime", result["claimedAt"])

        site = select_device(page, "Office-Three", expect)
        expect(site).to_contain_text("영향 기기 1대")
        report_normal(reporter, directory, "pc3")
        site.get_by_test_id("open-site-review").click()
        check_failure(page, expect)
        expect(panel.get_by_role("alert")).to_contain_text("현재 사업장 전체 진단을 찾을 수 없습니다.")
        require(observed(page, 6, "GET", 404)["body"] == {"code": "not-found"},
                "Recovered site review did not return not-found")
        page.get_by_test_id("refresh").click()
        expect(page.get_by_test_id("site-review")).to_have_count(0)
        expect(page.get_by_test_id("device-row")).to_contain_text("보고 정상")
        expect(page.get_by_test_id("toggle-diagnostics")).to_have_count(0)
        observed(page, 6, "GET", 404)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True, help="Fresh server-fleet.json")
    parser.add_argument("--chrome", action="store_true", help="Use installed Chrome")
    args = parser.parse_args()

    from playwright.sync_api import expect, sync_playwright

    path = args.config.resolve(strict=True)
    config = json.loads(path.read_text(encoding="utf-8"))
    provider = json.loads(path.with_name("provider.json").read_text(encoding="utf-8"))
    reporter = json.loads(path.with_name("report.json").read_text(encoding="utf-8"))
    pins = ",".join(spki_pin(cert) for cert in (config["tls"]["cert"], provider["cert"]))
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(
            channel="chrome" if args.chrome else "chromium",
            args=[f"--ignore-certificate-errors-spki-list={pins}"],
        )
        try:
            check_viewer(browser.new_page(viewport=MOBILE), config["origin"], expect)
            check_admin(browser.new_page(viewport=MOBILE), config["origin"], reporter, path.parent, expect)
        finally:
            browser.close()
    print("PASS PRD-15 HTTPS/OIDC at 390px, stale review, dropped response, claim and recovery")


if __name__ == "__main__":
    main()
