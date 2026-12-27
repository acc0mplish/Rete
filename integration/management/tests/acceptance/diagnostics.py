#!/usr/bin/env python3
"""Prepare and check the PRD-13 HTTPS/OIDC fixture against a running console."""

import argparse
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from check import API, api, require, spki_pin
from outage import sign_in_scope
from reports import send_report


SITE_IDS = [f"s{index}" for index in range(1, 7)]
OUTAGE_COUNT = 51
COLLECTION_WARNING = "일부 사업장의 보고 수집이 지연되고 있습니다"
MISSING_SEARCH = "diagnostics-no-matches"


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def prepare(path, config):
    config["sites"].extend(
        {"id": site, "label": "공용 사업장" if site in {"s3", "s4"} else f"진단 {site}"}
        for site in SITE_IDS[2:]
    )
    admin = next(member for member in config["members"] if member["subject"] == "u1")
    admin["sites"].extend(SITE_IDS[2:])
    additions = ["s1"] * (OUTAGE_COUNT - 1) + SITE_IDS[1:]
    for index, site in enumerate(additions, start=1):
        device = f"diagnostics-{index:02d}"
        config["devices"].append({
            "id": device, "name": f"Diagnostic Unit {index:02d}", "site": site,
            "generation": 1, "fingerprint": hashlib.sha256(device.encode()).hexdigest(),
        })
    config["collectionOutages"] = [{"site": "s1", "lastConfirmedAt": None}]
    config["db"] = str(path.with_name("fleet-diagnostics.sqlite"))
    output = path.with_name("server-diagnostics.json")
    descriptor = os.open(output, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "w", encoding="utf-8") as file:
        json.dump(config, file, ensure_ascii=False, indent=2)
        file.write("\n")
    print(output)


def listing_response(response, *, cursor=None, status=200):
    url = urlsplit(response.url)
    return (
        url.path == API + "/clients" and response.request.method == "GET"
        and (status is None or response.status == status)
        and (cursor is None or ("cursor" in parse_qs(url.query)) == cursor)
    )


def check_listing(page, revision, sites, *, recovered=False):
    result = api(page, "/clients", revision=revision)
    diagnostics = result["siteDiagnostics"]
    require([entry["site"]["id"] for entry in diagnostics] == sites,
            "진단 사업장 범위 또는 정렬 불일치")
    for entry in diagnostics:
        site = entry["site"]["id"]
        outage = site == "s1"
        registered = OUTAGE_COUNT if outage else 2 if site == "s2" else 1
        never = registered - int(site == "s2" and recovered)
        require(entry["registered"] == registered
                and entry["affected"] == (registered if outage else never)
                and entry["cause"] == ("collection-outage" if outage else "report-delay")
                and entry["lastConfirmedAt"] is None
                and entry["delayed"] == (None if outage else 0)
                and entry["longUnreported"] == (None if outage else 0)
                and entry["neverReported"] == (None if outage else never),
                f"{site} 진단 집계 불일치")
    return result


def assert_sites(page, expect, sites):
    rows = page.get_by_test_id("diagnostic-site")
    expect(rows).to_have_count(len(sites))
    for index, site in enumerate(sites):
        row = rows.nth(index)
        expect(row).to_have_attribute("data-site-id", site)
        expect(row).to_be_visible()


@contextmanager
def hold_listing(page, query, *, fail=False):
    # Buffer a real HTTPS response in-page. No Playwright route waits for another action.
    page.evaluate("""({path, query, fail}) => {
        const fetch = window.fetch;
        const gate = {};
        const released = new Promise(resolve => { gate.release = resolve; });
        window.diagnosticsGate = gate;
        gate.restore = () => { window.fetch = fetch; gate.release(); };
        window.fetch = async (input, init) => {
            const url = new URL(input instanceof Request ? input.url : input, location.href);
            if (gate.matched || url.pathname !== path || (url.searchParams.get("q") ?? "") !== query) {
                return fetch(input, init);
            }
            gate.matched = true;
            try {
                const response = await fetch(input, init);
                const body = await response.json();
                gate.ready = response.ok && Array.isArray(body.siteDiagnostics);
                await released;
                if (fail) throw new TypeError("Fixture refresh failed");
                return new Response(JSON.stringify(body), {
                    status: response.status,
                    headers: {"content-type": "application/json"},
                });
            } finally {
                gate.finished = true;
            }
        };
    }""", {"path": API + "/clients", "query": query, "fail": fail})
    try:
        yield
    finally:
        page.evaluate("""() => {
            window.diagnosticsGate.restore();
            delete window.diagnosticsGate;
        }""")


def release_listing(page):
    page.evaluate("() => window.diagnosticsGate.release()")
    page.wait_for_function("() => window.diagnosticsGate.finished")
    page.evaluate("() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))")


def check_display(page, revision, expect):
    section = page.get_by_test_id("site-diagnostics")
    toggle = page.get_by_test_id("toggle-diagnostics")
    more = page.get_by_test_id("more-diagnostics")
    search = page.get_by_test_id("search")
    expect(toggle).to_contain_text("영향 사업장 6곳 · 영향 기기 57대")
    expect(section).to_have_js_property("open", False)
    toggle.focus()
    expect(toggle).to_be_focused()
    page.keyboard.press("Enter")
    expect(section.get_by_text("집계 기준 · 보고 상태 필터 제외", exact=True)).to_be_visible()
    assert_sites(page, expect, SITE_IDS[:5])
    more.focus()
    expect(more).to_be_focused()
    page.keyboard.press("Space")
    assert_sites(page, expect, SITE_IDS)
    expect(more).to_have_count(0)
    expect(page.get_by_test_id("diagnostic-site").last).to_be_focused()
    outage = section.locator('[data-site-id="s1"]')
    expect(outage).to_contain_text("수집 장애 · 영향 기기 51대")
    expect(outage).to_contain_text("최근 확인 기록 없음")
    delayed = section.locator('[data-site-id="s2"]')
    expect(delayed).to_contain_text("보고 지연 · 영향 기기 2대")
    expect(delayed).to_contain_text("개별 클라이언트의 마지막 보고 시각")
    for site in ("s3", "s4"):
        expect(page.locator(f'[data-testid="diagnostic-site"][data-site-id="{site}"]')).to_contain_text(site)

    page.get_by_test_id("status-normal").click()
    expect(page.get_by_test_id("device-row")).to_have_count(0)
    expect(section).to_have_js_property("open", False)
    toggle.click()
    assert_sites(page, expect, SITE_IDS[:5])
    filtered = api(page, "/clients?status=normal", revision=revision)
    require(filtered["total"] == 0 and
            [entry["site"]["id"] for entry in filtered["siteDiagnostics"]] == SITE_IDS,
            "보고 상태 필터가 진단 집계를 변경함")
    page.get_by_role("button", name="전체 등록").click()
    expect(toggle).to_be_visible()

    with hold_listing(page, "Diagnostic"):
        search.fill("Diagnostic")
        page.wait_for_function("() => window.diagnosticsGate.ready === true")
        expect(section).to_have_count(0)
        with page.expect_response(lambda response: listing_response(response, status=None)
                                  and parse_qs(urlsplit(response.url).query).get("q") == [MISSING_SEARCH]) as missing:
            search.fill(MISSING_SEARCH)
        require(missing.value.status == 200, "검색 결과 목록 요청 실패")
        expect(page.get_by_text("조건에 맞는 클라이언트가 없습니다", exact=True)).to_be_visible()
        expect(page.get_by_role("status").filter(has_text=COLLECTION_WARNING)).to_be_visible()
        expect(section).to_have_count(0)
        release_listing(page)
        expect(section).to_have_count(0)
    empty = api(page, f"/clients?q={MISSING_SEARCH}", revision=revision)
    require(empty["total"] == 0 and empty["siteDiagnostics"] == []
            and [outage["site"]["id"] for outage in empty["collection"]] == ["s1"],
            "검색 0건에서 진단 또는 기존 장애 경고 불일치")
    search.fill("")
    expect(section).to_have_js_property("open", False)
    toggle.click()
    assert_sites(page, expect, SITE_IDS[:5])


def check_refresh(page, expect):
    section = page.get_by_test_id("site-diagnostics")
    toggle = page.get_by_test_id("toggle-diagnostics")

    page.evaluate("""path => {
        const fetch = window.fetch;
        const state = window.diagnosticsOmission = {restore: () => { window.fetch = fetch; }};
        window.fetch = async (input, init) => {
            const url = new URL(input instanceof Request ? input.url : input, location.href);
            const method = init?.method ?? (input instanceof Request ? input.method : "GET");
            if (state.matched || url.origin !== location.origin || url.pathname !== path
                    || method.toUpperCase() !== "GET") {
                return fetch(input, init);
            }
            state.matched = true;
            try {
                const response = await fetch(input, init);
                state.status = response.status;
                if (!response.ok) return response;
                const body = await response.json();
                if (!Array.isArray(body?.siteDiagnostics)) throw new TypeError("Missing diagnostics");
                delete body.siteDiagnostics;
                const result = new Response(JSON.stringify(body), {
                    status: response.status,
                    headers: {"content-type": "application/json"},
                });
                state.omitted = !Object.hasOwn(body, "siteDiagnostics");
                return result;
            } finally {
                state.finished = true;
            }
        };
    }""", API + "/clients")
    try:
        page.get_by_test_id("refresh").click()
        page.wait_for_function("() => window.diagnosticsOmission.finished")
        require(page.evaluate("() => window.diagnosticsOmission.status === 200"),
                "필드 누락 시험의 원본 목록 요청 실패")
        require(page.evaluate("() => window.diagnosticsOmission.omitted === true"),
                "호환성 응답에서 필드가 제거되지 않음")
        expect(page.get_by_test_id("next")).to_be_enabled()
        expect(page.get_by_text("갱신 중", exact=True)).to_have_count(0)
        expect(section).to_have_count(0)
    finally:
        page.evaluate("""() => {
            window.diagnosticsOmission.restore();
            delete window.diagnosticsOmission;
        }""")

    page.get_by_test_id("refresh").click()
    expect(toggle).to_be_visible()
    with hold_listing(page, "", fail=True):
        page.get_by_test_id("refresh").click()
        page.wait_for_function("() => window.diagnosticsGate.ready === true")
        expect(section).to_have_count(0)
        release_listing(page)
        retry = page.get_by_test_id("retry-list")
        expect(retry).to_be_visible()
        expect(section).to_have_count(0)
    retry.click()
    expect(toggle).to_be_visible()


def check_cursor(page, revision, path, expect):
    next_page = page.get_by_test_id("next")
    expect(next_page).to_be_enabled()
    next_page.click()
    expect(page.get_by_test_id("previous")).to_be_enabled()
    expect(page.get_by_test_id("device-row")).to_have_count(7)
    page.get_by_test_id("previous").click()
    expect(page.get_by_test_id("previous")).to_be_disabled()
    expect(page.get_by_test_id("device-row")).to_have_count(50)
    report = read_json(path.with_name("report.json"))
    send_report({
        **report, "id": "pc2", "cert": str(path.with_name("pc2.pem")),
        "key": str(path.with_name("pc2.key")),
    }, {"sequence": 1, "os": "linux", "version": "1.0.0"})
    with page.expect_response(lambda response: listing_response(response, cursor=False, status=None)) as recovered:
        with page.expect_response(lambda response: listing_response(response, cursor=True, status=400)) as expired:
            next_page.click()
    require(recovered.value.status == 200, "커서 만료 후 첫 페이지 요청 실패")
    require(expired.value.json() == {"code": "cursor-expired"}, "서버가 만료 커서를 반환하지 않음")
    expect(page.get_by_test_id("previous")).to_be_disabled()
    expect(next_page).to_be_enabled()
    expect(page.get_by_test_id("device-row")).to_have_count(50)
    expect(page.get_by_test_id("toggle-diagnostics")).to_be_visible()
    check_listing(page, revision, SITE_IDS, recovered=True)


def check_viewer(page, origin, expect):
    revision = sign_in_scope(page, origin, "u2", "viewer", {"s1"})
    check_listing(page, revision, ["s1"])
    toggle = page.get_by_test_id("toggle-diagnostics")
    toggle.focus()
    page.keyboard.press("Space")
    assert_sites(page, expect, ["s1"])
    section = page.get_by_test_id("site-diagnostics")
    require(section.evaluate("""element => {
        const root = document.documentElement;
        const bounds = element.getBoundingClientRect();
        return window.innerWidth === 390 && root.scrollWidth <= root.clientWidth
            && bounds.left >= 0 && bounds.right <= root.clientWidth
            && element.scrollWidth <= element.clientWidth;
    }"""), "390px 진단 영역에 가로 넘침 발생")


def check_unauthenticated(page, expect):
    page.bring_to_front()
    section = page.get_by_test_id("site-diagnostics")
    expect(section).to_be_visible()
    page.context.clear_cookies()
    with page.expect_response(lambda response: listing_response(response, status=None)) as unauthenticated:
        page.get_by_test_id("search").fill("Office")
    require(unauthenticated.value.status == 401, "세션 만료 후 목록 요청이 거부되지 않음")
    expect(page.get_by_test_id("sign-in")).to_be_visible()
    expect(section).to_have_count(0)


def check_scope_change(page, viewer, origin, expect):
    page.bring_to_front()
    section = page.get_by_test_id("site-diagnostics")
    toggle = page.get_by_test_id("toggle-diagnostics")
    expect(toggle).to_be_visible()
    page.context.clear_cookies()
    # Use the independently issued viewer cookie without reloading the old admin tab.
    page.context.add_cookies(viewer.context.cookies(origin))
    with page.expect_response(lambda response: listing_response(response, status=403)) as denied:
        page.get_by_test_id("search").fill("Diagnostic")
    require(denied.value.json() == {"code": "forbidden"}, "이전 권한 리비전이 허용됨")
    expect(page.get_by_role("heading", name="접근 권한이 없습니다")).to_be_visible()
    expect(section).to_have_count(0)
    page.get_by_test_id("retry").click()
    expect(toggle).to_be_visible()
    expect(section).to_have_js_property("open", False)
    toggle.click()
    assert_sites(page, expect, ["s1"])
    session = api(page, "/me")
    require(session["principal"]["role"] == "viewer", "이전 관리자 탭의 조회자 전환 실패")
    check_listing(page, session["scopeRevision"], ["s1"])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--prepare", action="store_true", help="Generate private server-diagnostics.json")
    modes.add_argument("--chrome", action="store_true", help="Use installed Chrome")
    args = parser.parse_args()
    path = args.config.resolve(strict=True)
    config = read_json(path)
    if args.prepare:
        prepare(path, config)
        return

    from playwright.sync_api import expect, sync_playwright

    provider = read_json(path.with_name("provider.json"))
    pins = ",".join(spki_pin(cert) for cert in (config["tls"]["cert"], provider["cert"]))
    origin = config["origin"]
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(
            channel="chrome" if args.chrome else "chromium",
            args=[f"--ignore-certificate-errors-spki-list={pins}"],
        )
        try:
            admin = browser.new_page()
            revision = sign_in_scope(admin, origin, "u1", "admin", set(SITE_IDS))
            check_listing(admin, revision, SITE_IDS)
            check_display(admin, revision, expect)
            check_refresh(admin, expect)
            check_cursor(admin, revision, path, expect)
            viewer = browser.new_page(viewport={"width": 390, "height": 844})
            check_viewer(viewer, origin, expect)
            check_scope_change(admin, viewer, origin, expect)
            check_unauthenticated(viewer, expect)
        finally:
            browser.close()
    print("PASS PRD-13 HTTPS/OIDC diagnostics, filters, recovery, scope and mobile keyboard")


if __name__ == "__main__":
    main()
