"""Check another administrator's enrollment hold changes against an open review."""

from urllib.parse import quote, urlsplit


def _require(condition, message):
    if not condition:
        raise RuntimeError(message)


def _get(page, path, button):
    target = "/api/management/" + path
    with page.expect_response(
        lambda response: response.request.method == "GET"
        and urlsplit(response.url).path == target
    ) as pending:
        button.click()
    response = pending.value
    _require(response.status == 200, "Management GET failed for " + path.split("/")[0])
    return response.json()


def _hold(page, expect, paused, approved):
    panel = page.get_by_test_id("enrollment-hold")
    body = _get(page, "enrollment-hold", panel.get_by_test_id("hold-load"))
    _require(body["paused"] is paused and body["approved"] == approved,
             "Unexpected hold state or approval count")
    expect(panel.get_by_test_id("hold-state")).to_have_text("정지 중" if paused else "등록 가능")
    expect(panel.get_by_test_id("hold-load")).to_be_enabled()
    return body["sequence"]


def _open_review(page, expect, asset=None):
    toggle = page.get_by_test_id("onboarding-toggle")
    if toggle.get_attribute("aria-expanded") == "false":
        _get(page, "onboarding", toggle)
    expect(toggle).to_have_attribute("aria-expanded", "true")
    page.get_by_test_id("onboarding-stage").select_option("planned")
    state = "approved" if asset is None else "pending"
    label = "사전 승인됨" if asset is None else "사전 승인 대기"
    page.get_by_test_id("onboarding-review").select_option(state)
    page.get_by_test_id("onboarding-search").fill(asset or "")
    body = _get(page, "onboarding", page.get_by_test_id("onboarding-apply"))
    items = body["items"]
    if asset is None:
        _require(body["total"] == len(items) == 20, "Expected 20 approved candidates")
        asset = items[0]["id"]
    _require(any(item["id"] == asset and item["reviewState"] == state for item in items),
             "Expected the same planned candidate in the requested review state")
    states = page.get_by_test_id("onboarding-review-state")
    expect(states).to_have_count(len(items))
    expect(states.filter(has_text=label)).to_have_count(len(items))
    row = page.get_by_test_id("onboarding-row").filter(
        has=page.get_by_text("기기 ID " + asset, exact=True))
    expect(row.get_by_test_id("onboarding-review-state")).to_contain_text(label)
    detail = _get(page, "enrollment-reviews/" + quote(asset, safe=""),
                  row.get_by_test_id("enrollment-toggle"))
    _require(detail["id"] == asset and detail["state"] == state,
             "Unexpected candidate detail after opening review")
    expect(row.get_by_test_id("enrollment-state")).to_have_text(label)
    return asset


def _check(page, other, pause_then_resume, first_get):
    from playwright.sync_api import expect

    toggle = page.get_by_test_id("onboarding-toggle")
    expect(toggle).to_have_attribute("aria-expanded", "false")
    expect(page.get_by_test_id("hold-close")).to_have_count(0)
    asset = _open_review(page, expect)
    if not first_get:
        sequence = _hold(page, expect, False, 20)
        if page.get_by_test_id("enrollment-state").count() == 0:
            _require(_open_review(page, expect) == asset, "Initial candidate changed")

    def check_snapshot():
        expect(page.get_by_test_id("enrollment-state")).to_have_text("사전 승인됨")
        expect(page.get_by_test_id("enrollment-revoke")).to_be_visible()
        expect(page.get_by_test_id("onboarding-review-state").filter(
            has_text="사전 승인됨")).to_have_count(20)

    check_snapshot()
    other("pause")
    if pause_then_resume:
        other("resume")
    check_snapshot()
    current = _hold(page, expect, not pause_then_resume, 0)
    if not first_get:
        _require(current == sequence + (2 if pause_then_resume else 1),
                 "Hold GET did not observe the expected transitions")

    expect(page.get_by_role("region", name="공개키 사전 승인", include_hidden=True)).to_have_count(0)
    expect(page.get_by_test_id("enrollment-state")).to_have_count(0)
    expect(page.get_by_test_id("enrollment-revoke")).to_have_count(0)
    expect(page.get_by_test_id("onboarding-review-state").filter(
        has_text="사전 승인됨")).to_have_count(0)
    _open_review(page, expect, asset)


def check_stale_hold(page, other, pause_then_resume=False):
    """Read active hold, change it externally, then explicitly refresh the open panel."""
    _check(page, other, pause_then_resume, first_get=False)


def check_first_stale_hold(page, other, pause_then_resume=False):
    """Use a fresh page and fixture. Change hold externally before the first hold GET."""
    _check(page, other, pause_then_resume, first_get=True)
