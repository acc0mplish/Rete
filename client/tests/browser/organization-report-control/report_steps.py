"""Steps for explicit report inspection, confirmation and writes."""

import re

from playwright.sync_api import expect

from journey import device_post
from report_wire import check_wire, parse_observation, report_response

EFFECT = (
    "상태 보고에만 적용됩니다. 네트워크 연결, 원격 서비스, 기기 전원은 그대로 유지됩니다."
)


def binding_for(scope_revision):
    return {
        "organizationId": "synthetic-org", "deviceId": "alpha", "scopeRevision": scope_revision,
    }


def expect_actions(actions, expected):
    assert actions == expected, "Report check: unexpected report request sequence"


def expect_state(page, suspended, generation):
    get = page.get_by_test_id
    state = get("report-state")
    expect(state).to_be_visible()
    expect(state).to_have_attribute("data-suspended", "true" if suspended else "false")
    expect(state).to_contain_text("보고 일시정지" if suspended else "보고 사용 중")
    expect(state).to_contain_text("등록 세대")
    expect(state).to_contain_text(str(generation))
    action = "report-resume" if suspended else "report-suspend"
    other = "report-suspend" if suspended else "report-resume"
    expect(get(action)).to_be_visible()
    expect(get(action)).to_have_accessible_name(re.compile(r"\S"))
    expect(get(other)).to_have_count(0)
    expect(get("scoped-detail")).to_contain_text(EFFECT)


def expect_confirmation(page):
    get = page.get_by_test_id
    confirm = get("report-confirm")
    expect(confirm).to_be_visible()
    expect(confirm).to_have_accessible_name(re.compile(r"\S"))
    expect(confirm).to_have_accessible_description(re.compile(r"\S"))
    expect(get("report-cancel")).to_be_visible()
    expect(get("scoped-detail")).to_contain_text("서울 업무 PC")


def double_click_selection(page, action, actions, expected):
    selection = page.get_by_test_id(f"report-{action}")
    expect(selection).to_be_enabled()
    selection.scroll_into_view_if_needed()
    box = selection.bounding_box()
    assert box, "Report check: missing selection bounds"
    page.mouse.dblclick(box["x"] + 12, box["y"] + box["height"] / 2, delay=80)
    expect_confirmation(page)
    expect(selection).to_be_disabled()
    expect(page.get_by_test_id("report-cancel")).to_be_enabled()
    expect_actions(actions, expected)


def inspect(page, binding, actions, expected, *, suspended, generation=None):
    with page.expect_response(report_response(page, "inspect")) as pending:
        page.get_by_test_id("report-review").click()
    check_wire(page, pending.value, binding, "inspect")
    observation = parse_observation(
        pending.value, binding, suspended=suspended, generation=generation
    )
    expect_actions(actions, expected)
    return observation


def confirm_write(page, binding, action, prior, actions, expected):
    with page.expect_response(device_post("detail", id="alpha")) as refreshed:
        with page.expect_response(report_response(page, action)) as pending:
            page.get_by_test_id("report-confirm").click()
    check_wire(page, pending.value, binding, action, revision=prior["revision"])
    observation = parse_observation(
        pending.value, binding, suspended=(action == "suspend"),
        generation=prior["generation"], previous=prior,
    )
    expect_actions(actions, expected)
    return observation, refreshed.value
