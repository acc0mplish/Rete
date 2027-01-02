"""Synthetic approval pagination regression checks for the disposable console (#202)."""
import json
import re

ORIGIN = "https://console.localhost:30443"
CONSOLE_API = "/api/management/console"
PAGE_SIZE = 100
NEXT_HISTORY = "live-099"
NEXT_PENDING = "pend-099"
RAW_MARKERS = (
    "RAW_SENTINEL",
    "client-secret",
    "TypeError",
    "SyntaxError",
    "Unexpected token",
    "Unexpected end",
)


def _item(now, index, active=False):
    return {
        "requestId": ("live-" if active else "pend-") + f"{index:03d}",
        "id": "pc1",
        "generation": 1,
        "mode": "desktop",
        "client": "web",
        "state": "approved" if active else "pending",
        "consent": "pending",
        "approval": "approved" if active else "pending",
        "issuedAt": now - 30000 + index,
        "expiresAt": now + 60000,
        "reason": None,
        "own": True,
        "requester": ("History QA " if active else "Request QA ") + str(index),
        "target": "Synthetic Lab",
        "canDecide": False,
        "canReject": False,
        "canRevoke": False,
    }


def check_approval_pages(page, origin, expect):
    assert origin == ORIGIN, "unexpected disposable console origin"
    endpoint = origin + CONSOLE_API
    calls = []
    writes = []
    state = {"malformed": False}

    def intercept(route):
        request = route.request
        if request.url != endpoint or request.method != "POST":
            return route.continue_()
        data = request.post_data_json
        if not isinstance(data, dict):
            return route.continue_()
        action = data.get("action")
        if action in ("approval.decide", "approval.revoke"):
            writes.append(action)
            return route.fulfill(status=409, json={"code": "conflict"})
        if action != "approval.list":
            return route.continue_()
        payload = data.get("payload") or {}
        assert isinstance(payload, dict) and set(payload) <= {"after", "historyAfter"}, \
            "unexpected approval.list request fields"
        after = payload.get("after")
        history_after = payload.get("historyAfter")
        calls.append((after, history_after))
        if history_after is not None:
            assert history_after == NEXT_HISTORY, "stale or malformed history cursor"
        if after is not None:
            assert after == NEXT_PENDING, "stale or malformed request cursor"
        response = route.fetch(post_data=json.dumps({"action": "approval.list", "payload": {}}))
        raw = response.json()
        view = raw["data"]
        now = view["now"]
        if state["malformed"]:
            state["malformed"] = False
            return route.fulfill(
                response=response,
                body='{"data":{"error":"RAW_SENTINEL TypeError","clientInfo":"client-secret 42"',
            )
        view.pop("nextAfter", None)
        view.pop("nextHistoryAfter", None)
        view["items"] = [_item(now, PAGE_SIZE)] if after else [
            _item(now, index) for index in range(PAGE_SIZE)]
        view["history"] = [_item(now, PAGE_SIZE, True)] if history_after else [
            _item(now, index, True) for index in range(PAGE_SIZE)]
        if not after:
            view["nextAfter"] = NEXT_PENDING
        if not history_after:
            view["nextHistoryAfter"] = NEXT_HISTORY
        return route.fulfill(response=response, json=raw)

    def focus_preserved():
        try:
            page.wait_for_function(
                "() => { const el = document.activeElement;"
                " return !!el && el !== document.body && el !== document.documentElement; }",
                timeout=2000,
            )
        except Exception:
            raise AssertionError("approval paging did not preserve keyboard focus") from None

    page.route("**" + CONSOLE_API, intercept)
    page.goto(origin + "/#/console/approval")
    expect(page.locator(".rp-approval")).to_be_visible()
    history = page.locator(".rp-approval__history")
    history_rows = history.locator(".rp-approval__row--history")
    pending_next = page.locator(
        'button[aria-label="Next page"],button[aria-label="다음 페이지"]')

    def history_pager(next_page):
        label = "Next|다음" if next_page else "Prev|이전"
        return history.get_by_role("button", name=re.compile(label, re.IGNORECASE))

    expect(history_rows).to_have_count(PAGE_SIZE)
    assert history_pager(True).count() == 1, \
        "100 active rows with continuation must offer history paging"

    history_pager(True).click()
    expect(history_rows).to_have_count(1)
    expect(history).to_contain_text("History QA 100")
    focus_preserved()

    pending_next.first.click()
    expect(page.get_by_text("Request QA 100", exact=True)).to_be_visible()
    expect(history).to_contain_text("History QA 100")
    focus_preserved()

    history_pager(False).click()
    expect(history_rows).to_have_count(PAGE_SIZE)
    expect(page.get_by_text("Request QA 100", exact=True)).to_be_visible()
    focus_preserved()

    assert not writes, "approval pagination must not mutate approvals"
    assert calls[-3:] == [
        (None, NEXT_HISTORY),
        (NEXT_PENDING, NEXT_HISTORY),
        (NEXT_PENDING, None),
    ], "history and pending cursors must page independently"

    # A malformed response is rejected without replacing the current page or leaking raw detail.
    alert = page.locator(".rp-approval__alert[role=alert]")
    retry = page.locator(".rp-approval__alert[role=alert] > button")
    state["malformed"] = True
    history_pager(True).click()
    expect(alert).to_be_visible()
    expect(history_pager(True)).to_be_disabled()
    expect(page.locator(".rp-approval")).to_be_visible()
    expect(history_rows).to_have_count(PAGE_SIZE)
    expect(history).to_contain_text("History QA 0")
    expect(history).not_to_contain_text("History QA 100")
    body_text = page.locator("body").inner_text()
    for marker in RAW_MARKERS:
        assert marker not in body_text, f"approval page leaked raw error detail: {marker}"
    assert history_pager(True).count() == 1, "malformed response must preserve the history cursor"
    assert calls[-1] == (NEXT_PENDING, NEXT_HISTORY), "malformed request used a stale cursor"
    failed_call = calls[-1]
    focus_preserved()

    expect(retry).to_be_visible()
    with page.expect_response(
        lambda response: response.url == endpoint and response.request.method == "POST"
    ):
        retry.click()
    expect(history_rows).to_have_count(1)
    expect(history).to_contain_text("History QA 100")
    assert calls[-2:] == [failed_call, failed_call], \
        "retry did not resend the failed history cursor"
    focus_preserved()
    assert not writes, "approval pagination must not mutate approvals"
