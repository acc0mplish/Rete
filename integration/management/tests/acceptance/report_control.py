#!/usr/bin/env python3
"""Check PRD-22 against a fresh HTTPS, OIDC and mTLS setup.py fixture."""

import argparse
from datetime import datetime, timedelta
import json
from pathlib import Path
import re

from check import API, DEVICES, api, inventory, require, sign_in, spki_pin
from fleet import detail
from reports import REPORTS, check_history, send_report


DEVICE = "pc1"
CONTROL_PATH = f"{API}/report-controls/{DEVICE}"
VIEWPORT = {"width": 390, "height": 844}
LABELS = {"suspend": "관리 보고 정지", "resume": "관리 보고 재개"}


def is_control_post(request):
    return request.url.endswith(CONTROL_PATH) and request.method == "POST"


def post_control(page, scope, action, revision, expected):
    status, body = page.evaluate(
        """async ([url, scope, action, revision]) => {
            const response = await fetch(url, {
                method: "POST",
                headers: {"Content-Type": "application/json", "X-Rete-Scope-Revision": scope},
                body: JSON.stringify({action, revision}),
            });
            return [response.status, await response.json()];
        }""",
        [CONTROL_PATH, scope, action, revision],
    )
    require(status == expected, f"Report control HTTP {status}, expected {expected}")
    return body


def device_row(page):
    return page.get_by_test_id("device-row").filter(has_text=DEVICES[DEVICE])


def open_control(page, expect):
    device_row(page).get_by_test_id("open-device").click()
    panel = page.get_by_test_id("report-control")
    expect(panel).to_be_visible()
    return panel


def request_control(panel, action, generation, expect):
    button = panel.get_by_test_id(f"request-{action}")
    expect(button).to_have_text(LABELS[action])
    button.click()
    question = {"suspend": "정지할까요?", "resume": "재개할까요?"}[action]
    expect(panel.get_by_role("status")).to_have_text(
        f"기기 {DEVICE}(등록 세대 {generation})의 관리 보고 수락을 {question} 기기 등록은 유지됩니다."
    )


def confirm_control(page, panel, action, generation, revision, expected, expect):
    request_control(panel, action, generation, expect)
    with page.expect_response(lambda response: is_control_post(response.request)) as pending:
        panel.get_by_test_id("confirm-control").click()
    response = pending.value
    require(response.status == expected, f"{action} returned HTTP {response.status}, expected {expected}")
    require(response.request.post_data_json == {"action": action, "revision": revision},
            f"{action} sent an unexpected control body")
    if expected == 200:
        expect(panel.get_by_test_id("request-resume" if action == "suspend" else "request-suspend")).to_be_visible()
        return response.json()


def check_control(control, generation, suspended, actions, actor):
    require(set(control) == {"id", "generation", "suspended", "revision", "events"}
            and control["id"] == DEVICE and control["generation"] == generation
            and control["suspended"] is suspended
            and re.fullmatch("[0-9a-f]{64}", control["revision"]),
            f"Unexpected control DTO for {DEVICE}")
    events = control["events"]
    require([event["action"] for event in events] == actions, "Unexpected control event order")
    timestamps = []
    for event in events:
        require(set(event) == {"action", "actor", "recordedAt"} and event["actor"] == actor,
                "Unexpected control event actor or fields")
        timestamp = datetime.fromisoformat(event["recordedAt"].replace("Z", "+00:00"))
        require(timestamp.utcoffset() == timedelta(0), "Control event time is not UTC")
        timestamps.append(timestamp)
    require(timestamps == sorted(timestamps, reverse=True), "Control events are not newest first")


def check_event_ui(panel, events, expect):
    entries = panel.get_by_role("listitem")
    expect(entries).to_have_count(len(events))
    for index, event in enumerate(events):
        entry = entries.nth(index)
        expect(entry).to_contain_text(LABELS[event["action"]])
        expect(entry).to_contain_text(event["actor"])
        time = entry.locator("time")
        expect(time).to_have_attribute("datetime", event["recordedAt"])
        expect(time).to_contain_text("KST")


def check_mobile(panel):
    fits = panel.evaluate("""panel => {
        const root = document.documentElement;
        const bounds = panel.getBoundingClientRect();
        return window.innerWidth === 390 && root.scrollWidth <= root.clientWidth
            && bounds.left >= -1 && bounds.right <= root.clientWidth + 1
            && panel.scrollWidth <= panel.clientWidth + 1;
    }""")
    require(fits, "Report control overflows the 390px viewport")


def check_projection(page, scope, suspended, baseline, *, admin, expect):
    current = detail(page, scope, DEVICE)
    for field in ("lastReportAt", "reportState", "os", "version", "recentReports", "profile", "capabilities"):
        require(current[field] == baseline[field], f"Report control changed {field}")
    rows = inventory(page, scope, DEVICES if admin else {DEVICE})
    require(all("reportControl" not in row for row in rows.values()), "List exposed control data")
    require(rows[DEVICE]["lastReportAt"] == baseline["lastReportAt"]
            and rows[DEVICE]["reportState"] == baseline["reportState"], "List lost prior report status")
    for projection in (current, rows[DEVICE]):
        require((projection.get("reportSuspended") is True) if suspended
                else ("reportSuspended" not in projection), "Incorrect reportSuspended projection")
    detail_view = page.get_by_test_id("detail")
    notice = detail_view.get_by_test_id("report-suspended-detail")
    marker = device_row(page).get_by_test_id("report-suspended-row")
    if suspended:
        expect(notice).to_contain_text("관리 보고 정지")
        expect(notice).to_contain_text("마지막으로 수락한 보고 기준")
        expect(notice).to_contain_text("판정")
        expect(marker).to_have_text("관리 보고 정지")
    else:
        expect(notice).to_have_count(0)
        expect(marker).to_have_count(0)
    expect(detail_view.locator(f'time[datetime="{baseline["lastReportAt"]}"]').first).to_be_visible()
    return current


def check_report_control(admin, viewer, origin, reporter, expect):
    sign_in(admin, origin, "u1")
    session = api(admin, "/me")
    require(session["principal"]["role"] == "admin", "u1 must be admin")
    scope = session["scopeRevision"]
    actor = session["principal"]["id"]
    generation = reporter["generation"]
    fresh = detail(admin, scope, DEVICE)
    require(reporter["id"] == DEVICE and fresh["recentReports"] == []
            and fresh["enrollment"]["generation"] == generation, "Expected fresh pc1 fixture")
    initial = fresh["reportControl"]
    check_control(initial, generation, False, [], actor)

    first, next_report = REPORTS[:2]
    send_report(reporter, first)
    baseline = detail(admin, scope, DEVICE)
    check_history(baseline, [first])
    panel = open_control(admin, expect)
    expect(panel).to_contain_text(DEVICE)
    expect(panel).to_contain_text(f"등록 세대 {generation}")
    expect(panel).to_contain_text("원격 접속과 네트워크는 차단하지 않습니다.")
    posts = []
    admin.on("request", lambda request: posts.append(request) if is_control_post(request) else None)

    request_control(panel, "suspend", generation, expect)
    panel.get_by_test_id("cancel-control").click()
    expect(panel.get_by_test_id("request-suspend")).to_be_visible()
    expect(panel.get_by_test_id("confirm-control")).to_have_count(0)
    require(detail(admin, scope, DEVICE)["reportControl"] == initial and not posts,
            "Cancel submitted a report control change")

    suspended = confirm_control(admin, panel, "suspend", generation, initial["revision"], 200, expect)
    check_control(suspended, generation, True, ["suspend"], actor)
    require(suspended["revision"] != initial["revision"], "Suspend did not rotate revision")
    check_event_ui(panel, suspended["events"], expect)
    check_mobile(panel)

    send_report(reporter, next_report, status=403, result={"code": "forbidden"})
    current = check_projection(admin, scope, True, baseline, admin=True, expect=expect)
    require(current["reportControl"] == suspended, "Rejected report changed the control state")

    sign_in(viewer, origin, "u2")
    viewer_session = api(viewer, "/me")
    require(viewer_session["principal"]["role"] == "viewer", "u2 must be viewer")
    viewer_scope = viewer_session["scopeRevision"]
    device_row(viewer).get_by_test_id("open-device").click()
    viewer_detail = check_projection(viewer, viewer_scope, True, baseline, admin=False, expect=expect)
    require("reportControl" not in viewer_detail, "Viewer detail exposed control data")
    expect(viewer.get_by_test_id("report-control")).to_have_count(0)
    require(post_control(viewer, viewer_scope, "resume", suspended["revision"], 403)
            == {"code": "forbidden"}, "Viewer control request was not forbidden")

    resumed = confirm_control(admin, panel, "resume", generation, suspended["revision"], 200, expect)
    check_control(resumed, generation, False, ["resume", "suspend"], actor)
    require(resumed["revision"] != suspended["revision"], "Resume did not rotate revision")
    check_event_ui(panel, resumed["events"], expect)
    current = check_projection(admin, scope, False, baseline, admin=True, expect=expect)
    require(current["reportControl"] == resumed, "Resume projection disagrees with response")
    send_report(reporter, next_report)
    accepted = detail(admin, scope, DEVICE)
    check_history(accepted, [first, next_report])

    # Change the real server state while the open panel still holds its previous revision.
    latest = post_control(admin, scope, "suspend", resumed["revision"], 200)
    require(post_control(admin, scope, "resume", resumed["revision"], 409)
            == {"code": "stale-control"}, "A valid action accepted an outdated revision")
    confirm_control(admin, panel, "suspend", generation, resumed["revision"], 409, expect)
    expect(panel.get_by_role("alert")).to_contain_text("요청 결과를 확인하지 못했습니다")
    expect(panel.get_by_test_id("request-suspend")).to_have_count(0)
    expect(panel.get_by_test_id("request-resume")).to_have_count(0)
    require(detail(admin, scope, DEVICE)["reportControl"] == latest, "Stale request changed control data")
    panel.get_by_test_id("reload-control").click()
    expect(panel.get_by_test_id("request-resume")).to_be_visible()
    expect(panel.get_by_role("alert")).to_have_count(0)
    check_event_ui(panel, latest["events"], expect)
    check_projection(admin, scope, True, accepted, admin=True, expect=expect)
    require(len(posts) == 5, "Cancel, successful transitions or 409 refresh issued unexpected POSTs")

    restored = confirm_control(admin, panel, "resume", generation, latest["revision"], 200, expect)
    check_control(restored, generation, False, ["resume", "suspend", "resume", "suspend"], actor)
    check_event_ui(panel, restored["events"], expect)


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
            check_report_control(admin, viewer, config["origin"], reporter, expect)
        finally:
            browser.close()
    print("PASS PRD-22 OIDC report control, mTLS rejection and replay, viewer scope, 409 reload and 390px layout")


if __name__ == "__main__":
    main()
