"""Exercise bulk-recheck identity guard across prefetch, confirm, cancel, and retry."""

import re
from urllib.parse import urlsplit

from check import require

CONSOLE_PATH = "/api/management/console"
ROUTE = "**/api/management/console"
FLEET = "/#/console/devices"
JOB_WRITES = frozenset(("jobs.start", "jobs.retry", "jobs.cancel"))
WATCH_OPERATION_IDS = (
    "3f6c2a1e-7b4d-4f5a-9c8e-1d2b3a4c5d6e",
    "8a1d4e7b-2c5f-4b9a-8e3d-6f7a8b9c0d1e",
)
CANCEL_PLAN = tuple(
    (WATCH_OPERATION_IDS[index], "pending", False) for index in (0, 0, 1)
)
RETRY_PLAN = (
    (WATCH_OPERATION_IDS[0], "failed", True),
    (WATCH_OPERATION_IDS[1], "failed", True),
)

def same_origin(url, origin):
    left, right = urlsplit(url), urlsplit(origin)
    return (left.scheme, left.netloc) == (right.scheme, right.netloc)

def action_of(request, origin):
    if request.method != "POST" or not same_origin(request.url, origin):
        return None
    if urlsplit(request.url).path != CONSOLE_PATH:
        return None
    body = request.post_data_json
    action = body.get("action") if isinstance(body, dict) else None
    return action if isinstance(action, str) else None

def check_bulk_identity(page, origin, expect):
    require(WATCH_OPERATION_IDS[0] != WATCH_OPERATION_IDS[1],
            "distinct watch jobs required")
    run_scenario(page, origin, expect, "cancel", CANCEL_PLAN)
    run_scenario(page, origin, expect, "retry", RETRY_PLAN)

def run_scenario(page, origin, expect, mode, plan):
    page.goto(origin.rstrip("/") + FLEET)
    # Navigating to the same hash keeps the previous document (and its opened
    # panel) alive; reload to start every scenario from a fresh document.
    page.reload(wait_until="load")
    expect(page.locator(".rete-portal")).to_be_visible()
    trigger = page.locator(".rc-recheck-trigger")
    primary = page.locator(".rc-recheck-primary")
    panel = page.locator(".rc-recheck-panel")
    boxes = page.locator("tbody .rc-cb")
    expect(boxes.first).to_be_visible()
    expect(boxes.nth(1)).to_be_visible()
    require(boxes.count() >= 2, "two fresh devices required")
    boxes.first.check()
    expect(trigger).to_be_visible()
    expect(trigger).to_be_enabled()
    expect(panel).to_be_hidden()

    writes, read_operations = [], []
    reads = 0
    device_identity = None

    def assert_no_writes():
        require(not writes, "wrong-job-write")

    def handler(route):
        nonlocal reads, device_identity
        request = route.request
        action = action_of(request, origin)
        if action in JOB_WRITES:
            writes.append(action)
            route.fulfill(status=409, json={"code": "conflict"})
            return
        if not same_origin(request.url, origin) or urlsplit(request.url).path != CONSOLE_PATH:
            route.continue_()
            return
        real = route.fetch()
        if action != "jobs.read":
            route.fulfill(response=real)
            return
        raw = real.json()
        require(isinstance(raw, dict) and isinstance(raw.get("data"), dict),
                "jobs.read shape mismatch")
        data = raw["data"]
        require(isinstance(data.get("deviceId"), str) and bool(data["deviceId"])
                and isinstance(data.get("generation"), int)
                and not isinstance(data.get("generation"), bool)
                and isinstance(data.get("revision"), str) and bool(data["revision"])
                and "editVersion" in data, "jobs.read identity fields missing")
        current = (data["deviceId"], data["generation"], data["editVersion"], data["revision"])
        if device_identity is None:
            device_identity = current
        else:
            require(current == device_identity, "device identity changed between reads")
        step = plan[reads] if reads < len(plan) else plan[-1]
        operation_id, status, retryable = step
        reads += 1
        read_operations.append(operation_id)
        job = dict(data)
        failed = status == "failed"
        job.update({
            "status": status, "retryable": retryable, "preflightFresh": False,
            "watch": {
                "operationId": operation_id,
                "state": "expired" if failed else "waiting",
                "canCancel": not failed,
            },
        })
        raw["data"] = job
        headers = {k: v for k, v in real.headers.items()
                   if k.lower() not in ("content-length", "content-encoding", "transfer-encoding")}
        route.fulfill(status=real.status, headers=headers, json=raw)

    page.route(ROUTE, handler)
    try:
        with page.expect_response(lambda r: action_of(r.request, origin) == "jobs.read"):
            trigger.click()
        expect(panel).to_be_visible()
        expect(panel).to_have_attribute("aria-busy", "false")
        expect(primary).to_be_visible()
        expect(primary).to_be_enabled()
        require(reads == 1, "expected exactly one prefetch read before confirm")
        require(read_operations == [plan[0][0]], "prefetch used wrong job")
        assert_no_writes()

        with page.expect_response(lambda r: action_of(r.request, origin) == "jobs.read"):
            primary.click()
        expect(panel).to_have_attribute("aria-busy", "false")
        if mode == "cancel":
            cancel = page.locator(".rc-recheck-item-actions button").first
            expect(cancel).to_be_visible()
            expect(cancel).to_be_enabled()
            expect(cancel).to_have_text(re.compile(r"^(?:Cancel job|작업 취소)$"))
            require(reads == 2, "expected exactly one confirm read before cancel")
            require(read_operations == [plan[0][0], plan[1][0]],
                    "confirm read used wrong job")
            assert_no_writes()

            with page.expect_response(lambda r: action_of(r.request, origin) == "jobs.read"):
                cancel.click()
            expect(panel).to_have_attribute("aria-busy", "false")
        item = page.locator(".rc-recheck-item.is-blocked")
        expect(item).to_be_visible()
        expect(item).to_contain_text(
            re.compile(r"Job state changed\. Refresh status\.|작업 상태가 변경되었습니다\. 새로고침하세요\.")
        )
        require(reads == len(plan), "unexpected read count")
        require(read_operations == [step[0] for step in plan],
                "read used wrong job")
        require(device_identity is not None, "device identity missing")
        assert_no_writes()
    finally:
        try:
            page.unroute(ROUTE, handler)
        except Exception:
            pass
