#!/usr/bin/env python3
"""Check PRD-25 policy observation on a fresh HTTPS, OIDC and mTLS fixture."""

import argparse
import json
from pathlib import Path

from check import DEVICES, api, inventory, require, sign_in, spki_pin
from fleet import detail, target
from organization import expect_rows
from policy_preview import PREVIEW, select_devices
from report_control import DEVICE, VIEWPORT, post_control
from reports import REPORTS, check_history, send_report


HEADER = "X-Rete-Policy-Observation"
TERMINAL = "terminal"
CLIPBOARD = "clipboard.text-image"
OBSERVED = {"version": 25, "local": "allow", "effective": "approval_required"}


def request_preview(page, scope, draft, expected, *, opt_in):
    headers = {"Content-Type": "application/json", "X-Rete-Scope-Revision": scope}
    if opt_in:
        headers[HEADER] = "1"
    status, body = page.evaluate(
        """async ([url, headers, draft]) => {
            const response = await fetch(url, {
                method: "POST", headers, body: JSON.stringify(draft),
            });
            return [response.status, await response.json()];
        }""",
        [PREVIEW, headers, draft],
    )
    require(status == expected, f"Policy preview HTTP {status}, expected {expected}")
    return body


def check_no_observation(value):
    if isinstance(value, dict):
        require(not {"policyObservation", "observation", "local", "effective"}.intersection(value),
                "An ordinary inventory projection exposed policy observation fields")
        for child in value.values():
            check_no_observation(child)
    elif isinstance(value, list):
        for child in value:
            check_no_observation(child)


def compare(page, origin, scope, device, module, proposed, expect, *, received_at=None,
            comparison="미확인"):
    draft = {
        "module": module, "organization": proposed,
        "group": None, "device": None, "targets": [target(device)],
    }
    results = page.get_by_test_id("policy-results")
    expect(results).to_have_count(0)
    with page.expect_response(lambda response: response.url == origin + PREVIEW
                              and response.request.method == "POST") as pending:
        page.get_by_test_id("policy-submit").click()
    response = pending.value
    require(response.status == 200, f"Browser preview returned HTTP {response.status}")
    require(response.request.header_value(HEADER) == "1", "Browser preview did not opt in")
    require(response.request.post_data_json == draft, "Browser preview changed the draft payload")

    item = {
        "id": DEVICE, "generation": device["enrollment"]["generation"],
        "groupId": (device["group"] or {}).get("id"), "organization": proposed,
        "group": None, "device": None, "proposed": proposed, "conflict": False,
        "local": "unknown", "effective": "unknown",
    }
    if received_at is not None:
        require(received_at.endswith("Z"), "Report receipt timestamp is not UTC")
        item.update(
            local=OBSERVED["local"], effective=OBSERVED["effective"],
            observation={"version": OBSERVED["version"], "receivedAt": received_at},
        )
    require(response.json() == {"scopeRevision": scope, "module": module, "items": [item]},
            f"Unexpected opt-in preview response for {module} ({comparison})")

    rows = results.get_by_test_id("policy-row")
    expect(rows).to_have_count(1)
    counts = {"일치": 0, "차이": 0, "미확인": 0}
    counts[comparison] = 1
    expect(results.locator('p[aria-label="초안 비교 요약"]')).to_have_text(
        f"초안 대비 일치 {counts['일치']}대 · 차이 {counts['차이']}대 · 미확인 {counts['미확인']}대"
    )
    observation = rows.get_by_test_id("policy-observation")
    if received_at is None:
        expect(observation).to_have_count(0)
        expect(rows.get_by_test_id("policy-comparison")).to_have_count(0)
        fields = {"로컬 정책": "미확인", "실제 적용": "미확인"}
    else:
        expect(results).to_contain_text("기기 보고 기준으로 대조합니다.")
        expect(observation.get_by_test_id("policy-comparison")).to_have_text(comparison)
        expect(observation.locator("time")).to_have_attribute("datetime", received_at)
        fields = {
            "기기 보고 로컬 정책": "허용", "기기 보고 유효값": "승인 필요",
            "정책 버전": str(OBSERVED["version"]), "서버 수신 시각": received_at,
        }
    for label, value in fields.items():
        field = rows.get_by_text(label, exact=True).locator("xpath=following-sibling::dd[1]")
        expect(field).to_have_text(value)

    require(results.evaluate("""element => {
        const root = document.documentElement;
        const bounds = element.getBoundingClientRect();
        return innerWidth === 390 && root.scrollWidth <= root.clientWidth
            && bounds.left >= -1 && bounds.right <= root.clientWidth + 1
            && [element, ...element.querySelectorAll(
                '[data-testid="policy-row"], [data-testid="policy-observation"]'
            )].every(node => node.scrollWidth <= node.clientWidth + 1);
    }"""), "Policy preview overflows the 390px viewport")
    return draft, item


def open_preview(page, expect):
    page.reload()
    expect_rows(page, expect, DEVICES)
    rows = page.get_by_test_id("device-row")
    rows.filter(has_text=DEVICES[DEVICE]).get_by_role("checkbox").check()
    expect(rows.get_by_role("checkbox", checked=True)).to_have_count(1)
    page.get_by_test_id("policy-open").click()


def check_policy_observation(admin, viewer, origin, reporter, expect):
    sign_in(admin, origin, "u1")
    session = api(admin, "/me")
    require(session["principal"]["role"] == "admin", "u1 must be admin")
    scope = session["scopeRevision"]
    fresh = detail(admin, scope, DEVICE)
    require(reporter["id"] == DEVICE and fresh["recentReports"] == []
            and fresh["enrollment"]["generation"] == reporter["generation"]
            and not fresh["reportControl"]["suspended"], "Expected a fresh pc1 fixture")

    first, next_report = REPORTS[:2]
    send_report(reporter, {**first, "policyObservation": {TERMINAL: OBSERVED}})
    baseline = detail(admin, scope, DEVICE)
    received_at = check_history(baseline, [first])[0]["receivedAt"]
    check_no_observation(baseline)
    check_no_observation(inventory(admin, scope, DEVICES))

    open_preview(admin, expect)
    draft, observed_item = compare(admin, origin, scope, baseline, TERMINAL, "deny", expect,
                                   received_at=received_at, comparison="차이")
    legacy_item = {key: value for key, value in observed_item.items() if key != "observation"}
    legacy_item.update(local="unknown", effective="unknown")
    require(request_preview(admin, scope, draft, 200, opt_in=False) == {
        "scopeRevision": scope, "module": TERMINAL, "items": [legacy_item],
    }, "Identical draft without the opt-in header did not preserve the legacy response")

    admin.get_by_test_id("policy-organization").select_option("approval_required")
    compare(admin, origin, scope, baseline, TERMINAL, "approval_required", expect,
            received_at=received_at, comparison="일치")
    module = admin.get_by_test_id("policy-module")
    module.select_option(CLIPBOARD)
    compare(admin, origin, scope, baseline, CLIPBOARD, "approval_required", expect)

    invalid = {**OBSERVED, "version": 26, "local": "deny"}
    send_report(reporter, {**next_report, "policyObservation": {TERMINAL: invalid}},
                status=400, result={"code": "invalid-report"})
    unchanged = detail(admin, scope, DEVICE)
    require(check_history(unchanged, [first]) == baseline["recentReports"],
            "Rejected report changed report history")
    module.select_option(TERMINAL)
    compare(admin, origin, scope, unchanged, TERMINAL, "approval_required", expect,
            received_at=received_at, comparison="일치")

    sign_in(viewer, origin, "u2")
    viewer_session = api(viewer, "/me")
    require(viewer_session["principal"]["role"] == "viewer", "u2 must be viewer")
    viewer_scope = viewer_session["scopeRevision"]
    check_no_observation(inventory(viewer, viewer_scope, [DEVICE]))
    check_no_observation(detail(viewer, viewer_scope, DEVICE))
    require(api(viewer, "/clients/pc2", expected=404, revision=viewer_scope) == {"code": "not-found"},
            "Viewer could access a device outside its scope")
    select_devices(viewer, expect, [DEVICE])
    expect(viewer.get_by_test_id("policy-open")).to_have_count(0)
    require(request_preview(viewer, viewer_scope, draft, 403, opt_in=True) == {"code": "forbidden"},
            "Viewer could request policy observations")

    control = post_control(admin, scope, "suspend", unchanged["reportControl"]["revision"], 200)
    require(control["suspended"] is True, "Report control did not suspend reporting")
    open_preview(admin, expect)
    suspended = detail(admin, scope, DEVICE)
    compare(admin, origin, scope, suspended, TERMINAL, "deny", expect)

    control = post_control(admin, scope, "resume", control["revision"], 200)
    require(control["suspended"] is False, "Report control did not resume reporting")
    open_preview(admin, expect)
    resumed = detail(admin, scope, DEVICE)
    compare(admin, origin, scope, resumed, TERMINAL, "deny", expect,
            received_at=received_at, comparison="차이")

    send_report(reporter, next_report)
    current = detail(admin, scope, DEVICE)
    check_history(current, [first, next_report])
    open_preview(admin, expect)
    compare(admin, origin, scope, current, TERMINAL, "deny", expect)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True, help="Fresh fixture server.json")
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
            admin = browser.new_page(viewport=VIEWPORT)
            viewer = browser.new_page(viewport=VIEWPORT)
            check_policy_observation(admin, viewer, config["origin"], reporter, expect)
        finally:
            browser.close()
    print("PASS PRD-25 OIDC/mTLS policy observation, opt-in and legacy responses, viewer scope and 390px")


if __name__ == "__main__":
    main()
