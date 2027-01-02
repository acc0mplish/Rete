"""Regression checks for console fleet reselection and unknown approval counts (#194, #193)."""
from urllib.parse import urlsplit
from check import require
FLEET = "#/console/devices"
LIST_PATH = "/api/management/clients"
CONSOLE_PATH = "/api/management/console"
LIST_ROUTE = "**/api/management/clients*"
CONSOLE_ROUTE = "**/api/management/console"
ROWS = ".rc-fleet tbody .rc-dev"
ALERT = ".rc-fleet-state[role=alert]"
def _same_origin(url, origin):
    left, right = urlsplit(url), urlsplit(origin)
    return (left.scheme, left.netloc) == (right.scheme, right.netloc)
def _listing_request(request, origin):
    return (request.method == "GET" and _same_origin(request.url, origin)
            and urlsplit(request.url).path == LIST_PATH)
def _shell_read(request, origin):
    if (request.method != "POST" or not _same_origin(request.url, origin)
            or urlsplit(request.url).path != CONSOLE_PATH): return False
    try: body = request.post_data_json
    except Exception: return False
    return isinstance(body, dict) and body.get("action") == "shell.read"
def _wait(page, predicate, timeout_ms=5000):
    waited = 0
    while waited < timeout_ms and not predicate():
        page.wait_for_timeout(25); waited += 25
    return predicate()
def check_reselection(page, origin, expect):
    page.set_viewport_size({"width": 1280, "height": 720})
    page.goto(origin + "/" + FLEET)
    expect(page.locator(".rc-fleet-stage[aria-busy=false]")).to_be_visible()
    page.get_by_test_id("fleet-tab-all").click()
    selected = page.locator('.rc-fleet tbody .rc-dev[aria-pressed="true"]')
    expect(selected.first).to_be_visible()
    detail = page.locator(".rc-fleet-inspector .rc-inspector")
    expect(detail).to_be_visible()
    rows = page.locator(ROWS)
    state = {"claimed": False, "done": False, "url": None, "status": None}
    def handler(route):
        request = route.request
        if state["claimed"] or not _listing_request(request, origin):
            route.continue_(); return
        state["claimed"] = True; state["url"] = request.url
        actual = route.fetch(timeout=5000)
        state["status"] = actual.status
        route.fulfill(response=actual, status=503, json={"code": "unavailable"})
        state["done"] = True
    page.route(LIST_ROUTE, handler)
    try:
        selected.first.click()
        require(_wait(page, lambda: state["claimed"]),
                "device reselection did not request the fleet listing")
        require(_wait(page, lambda: state["done"]),
                "listing interception did not finish")
        require(state["status"] == 200, "fleet listing baseline was not 200")
        require(_same_origin(state["url"], origin)
                and urlsplit(state["url"]).path == LIST_PATH,
                "intercepted reselection URL is not the exact fleet listing path")
        alert = page.locator(ALERT)
        expect(alert).to_be_visible()
        expect(rows).to_have_count(0); expect(detail).to_be_hidden()
        retry = alert.locator("button")
        expect(retry).to_be_visible(); expect(retry).to_be_enabled()
    finally:
        page.unroute(LIST_ROUTE, handler)
    with page.expect_response(
        lambda response: _listing_request(response.request, origin), timeout=7500
    ) as recovered:
        retry.click()
    require(recovered.value.status == 200, "fleet listing retry did not recover")
    expect(alert).to_be_hidden(); expect(rows.first).to_be_visible()
def _mutate_shell(body, mode):
    require(isinstance(body, dict) and set(body) == {"scopeRevision", "data"}, "shell.read response shape mismatch")
    data = body["data"]
    organization = data.get("organization") if isinstance(data, dict) else None
    require(isinstance(organization, dict) and isinstance(organization.get("id"), str), "shell.read tenant missing")
    badges = data.get("badges")
    require(isinstance(badges, dict), "shell.read badges missing")
    original = badges.get("approval")
    require(type(original) is int and original >= 0, "approval badge count invalid")
    if mode == "zero": badges["approval"] = 0
    else: del badges["approval"]
    return {"tenant": organization["id"], "original": original}
def check_approval_unknown(page, origin, expect):
    infos = []
    for mode, expected in (("zero", "0"), ("missing", "—")):
        page.goto(origin + "/" + FLEET)
        state = {"claimed": False, "done": False, "info": None}
        def handler(route):
            request = route.request
            if state["claimed"] or not _shell_read(request, origin):
                route.continue_(); return
            state["claimed"] = True
            fetched = route.fetch(timeout=5000); body = fetched.json()
            state["info"] = _mutate_shell(body, mode)
            route.fulfill(response=fetched, json=body)
            state["done"] = True
        page.route(CONSOLE_ROUTE, handler)
        try:
            page.reload()
            require(_wait(page, lambda: state["done"], 8000), "fresh devices reload did not intercept shell.read")
            expect(page.locator(ROWS).first).to_be_visible()
            chip = page.locator(".rc-approval-chip")
            count = page.locator(".rc-approval-chip .rc-approval-count")
            expect(chip).to_be_visible(); expect(count).to_be_visible()
            expect(count).to_have_text(expected)
            actual = count.inner_text().strip()
            require(actual == expected, f"approval count rendered {actual!r}, expected {expected!r}")
            if mode == "missing":
                require(actual != "0", "missing approval count was coerced to zero")
            infos.append(state["info"])
        finally:
            page.unroute(CONSOLE_ROUTE, handler)
    zero, missing = infos
    require(zero["tenant"] == missing["tenant"], "approval checks used different tenants")
