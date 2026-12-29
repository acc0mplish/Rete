"""Exercise PRD-572 with a fresh setup.py directory and the built management console."""
import argparse, http.client, json, os, select, signal, ssl, stat, subprocess, sys, tempfile
from contextlib import contextmanager
from pathlib import Path
sys.dont_write_bytecode = True
from check import API, require, sign_in, spki_pin
from device_audit import ORIGIN, check_response, local_only, matches_post
DEVICE, PENDING, PRODUCT, VERSION = "fixture-device", "fixture-pending", "fixture-editor", "1.2.0"
LIST, DETAIL, POSTURE = "/software-list", "/software-detail", "/software-posture"
PATCH = {"deviceId": DEVICE, "productId": PRODUCT}
FILTER = {"productId": PRODUCT, "version": VERSION}
QUERIES = ((LIST, {}), (LIST, FILTER), (DETAIL, {"deviceId": DEVICE}), (POSTURE, PATCH))
def assert_hidden(page, expect):
    expect(page.locator(".software-preview")).to_have_count(0)
    expect(page.get_by_test_id("software-preview-open")).to_have_count(0)
def assert_posture(body, device, observed_at, product=PRODUCT, unknown_reason="not-reported"):
    require(body == {
        "organizationId": "fixture-org", "scopeRevision": "fixture-scope",
        "approvalRevision": "fixture-baseline", "deviceId": device, "productId": product,
        "status": "compliant" if observed_at is not None else "unknown",
        "reason": "approved-version" if observed_at is not None else unknown_reason,
        "version": VERSION if observed_at is not None else None, "observedAt": observed_at,
        "failure": None, "recheck": "unknown", "reboot": "unknown", "activity": "unknown",
    }, "Unexpected posture envelope")
@contextmanager
def fixture(config, scratch, mode):
    launcher = Path(__file__).resolve().with_name("software_console_server.mjs")
    environment = {
        key: value for key, value in os.environ.items()
        if key.lower() not in {"http_proxy", "https_proxy", "all_proxy", "node_options", "node_use_env_proxy"}
    }
    with subprocess.Popen(
        ["node", str(launcher), str(config), str(scratch), mode],
        cwd=scratch, env=environment, stdin=subprocess.PIPE, stdout=subprocess.PIPE, start_new_session=True,
    ) as child:
        try:
            ready, _, _ = select.select([child.stdout], [], [], 30)
            require(ready, "Temporary fixture startup timed out")
            line = child.stdout.readline(4096)
            require(line.endswith(b"\n"), "Temporary fixture did not start")
            require(json.loads(line) == {"mode": mode}, "Unexpected fixture readiness marker")
            yield
        finally:
            child.stdin.close()
            try:
                child.wait(timeout=10)
            except subprocess.TimeoutExpired:
                os.killpg(child.pid, signal.SIGKILL)
                child.wait()
                raise RuntimeError("Temporary fixture shutdown timed out") from None
        require(child.returncode == 0, "Temporary fixture exited with an error")
def check_session(page, expect, subject, role, supported):
    sign_in(page, ORIGIN, subject)
    session, login = page.evaluate("""async path => {
        const r = await fetch(path, {cache: "no-store"});
        return [await r.json(), r.headers.get("X-Rete-Session-Revision")];
    }""", API + "/me")
    require(login and len(login) == 32, "Missing login revision")
    require(session["principal"]["role"] == role, "Unexpected console role")
    require((session.get("softwarePreviewSupported") is True) if supported else "softwarePreviewSupported" not in session, "Wrong capability")
    scope = session["scopeRevision"]
    require(isinstance(scope, str) and scope not in {"", "fixture-scope"}, "Invalid actual scope revision")
    page.get_by_test_id("nav-clients").click()
    page.wait_for_url(ORIGIN + "/#/manage/clients")
    expect(page.get_by_test_id("device-row").first).to_be_visible()
    return scope, login
def post(page, path, binding, payload):
    return page.evaluate("""async ([path, [scope, login], payload]) => {
        const r = await fetch(path, {method: "POST", body: JSON.stringify(payload), headers: {
            "Content-Type": "application/json", "X-Rete-Scope-Revision": scope, "X-Rete-Session-Revision": login}});
        return [r.status, r.headers.get("cache-control"), r.headers.get("content-type"), await r.json()];
    }""", [API + path, binding, payload])
def denied(page, path, scope, payload, expected, code):
    status, cache, content_type, body = post(page, path, scope, payload)
    require((status, cache, content_type, body) == (
        expected, "no-store", "application/json", {"code": code},
    ), f"{path} expected HTTP {expected} {code}, got {status}")
def check_enabled(page, expect):
    scope = check_session(page, expect, "u1", "admin", True)
    def read(path, payload, button):
        with page.expect_response(lambda response: matches_post(response, path)) as pending:
            button.click()
        response = pending.value
        request = response.request
        require(request.post_data_json == payload, f"{path} sent unexpected JSON")
        require(request.header_value("origin") == ORIGIN, f"{path} sent the wrong origin")
        require(request.header_value("content-type") == "application/json", f"{path} sent the wrong media type")
        require(not request.header_value("authorization"), f"{path} sent authorization credentials")
        require("__Host-rete-session=" in (request.header_value("cookie") or ""), f"{path} missing session cookie")
        require(request.header_value("x-rete-session-revision") == scope[1], "Wrong login revision")
        return check_response(response, scope[0])
    for path, payload in QUERIES: denied(page, path, ("fixture-scope", scope[1]), payload, 403, "forbidden")
    status, cache, content_type, pending_body = post(page, POSTURE, scope, {**PATCH, "deviceId": PENDING})
    require((status, cache, content_type) == (200, "no-store", "application/json"), "Pending posture failed")
    assert_posture(pending_body, PENDING, None)
    status, _, _, rejected = post(page, POSTURE, scope, {**PATCH, "productId": "fixture-denied"})
    require(status == 200, "Denied product did not produce posture")
    assert_posture(rejected, DEVICE, None, "fixture-denied", "not-allowed")
    inventory = page.get_by_role("region", name="소프트웨어 자산 조회", exact=True)
    expect(inventory).to_have_count(0)
    page.get_by_test_id("software-preview-open").click()
    search = inventory.get_by_role("button", name="조회", exact=True)
    failed, rejected = "fixture-failed", "fixture-rejected"
    rows = [{"deviceId": key, "status": status} for key, status in (
        (DEVICE, "reported"), (PENDING, "unreported"), (rejected, "rejected"), (failed, "reported"))]
    listing = read(LIST, {}, search)
    require(set(listing) == {"scopeRevision", "items"} and listing["scopeRevision"] == 1 and
            listing["items"] == rows, "Unexpected inventory list")
    def detail_for(key):
        return read(DETAIL, {"deviceId": key}, inventory.get_by_role("button", name=f"기기 상세 {key}", exact=True))
    for row, label in zip(rows[1:3], ("미보고", "보고 거절")):
        key = row["deviceId"]
        item = inventory.get_by_role("listitem").filter(has=page.get_by_role("button", name=f"기기 상세 {key}", exact=True))
        expect(item.get_by_text(label, exact=True)).to_be_visible()
        require(detail_for(key) == {"scopeRevision": 1, "row": {**row, "snapshot": None}}, "Invalid empty detail")
        expect(inventory.get_by_role("heading", name=f"기기 상세 · {key} · {label}", exact=True)).to_be_visible()
        if key == PENDING: expect(inventory.get_by_test_id("software-posture-open")).to_have_count(0)
    def posture_for(key, text):
        trigger = page.get_by_test_id("software-posture-open")
        expect(trigger).to_be_disabled()
        inventory.get_by_role("combobox", name="패치 확인 제품", exact=True).select_option(PRODUCT)
        result = read(POSTURE, {**PATCH, "deviceId": key}, trigger)
        expect(page.get_by_test_id("software-posture-status")).to_contain_text(text)
        return result
    assert_posture(posture_for(rejected, "미확인 · 보고 검증 실패"), rejected, None, PRODUCT, "invalid-report")
    require(post(page, DETAIL, scope, {"deviceId": "fixture-excluded"})[3] == {"scopeRevision": 1, "row": None}, "Scope leak")
    report = detail_for(failed)["row"]["snapshot"]
    result = posture_for(failed, "미준수 · 승인되지 않은 버전 · 1.1.0 · 패치 검증 실패")
    require(report["software"] == [{**FILTER, "version": "1.1.0"}] and result["observedAt"] == report["observedAt"]
            and (result["status"], result["failure"], result["recheck"]) == ("noncompliant", "verification-failed", "required"), "Failure lost")
    inventory.get_by_role("textbox", name="제품 ID", exact=True).fill(PRODUCT)
    inventory.get_by_role("textbox", name="버전", exact=True).fill(VERSION)
    require(read(LIST, FILTER, search) == {**listing, "items": rows[:3]}, "Filtered inventory must preserve unreported status")
    detail = detail_for(DEVICE)
    snapshot = detail["row"]["snapshot"]
    require(detail == {"scopeRevision": 1, "row": {**rows[0], "snapshot": snapshot}} and
            snapshot["deviceId"] == DEVICE and snapshot["generation"] == 1 and
            snapshot["software"] == [FILTER], "Unexpected generation or installed version")
    products = inventory.get_by_role("list", name="제품 ID", exact=True)
    expect(products.get_by_text(f"{PRODUCT} · {VERSION}", exact=True)).to_be_visible()
    assert_posture(posture_for(DEVICE, "준수 · 승인된 버전 · 1.2.0"), DEVICE, snapshot["observedAt"])
    other = page.context.new_page()
    other.bring_to_front()
    page.context.clear_cookies()
    current = check_session(other, expect, "u1", "admin", True)
    require(current[0] == scope[0] and current[1] != scope[1], "Expected same scope and new login")
    for path, payload in QUERIES: denied(page, path, scope, payload, 409, "stale-session")
    require(post(other, LIST, current, {})[0] == 200, "New login could not read inventory")
    page.bring_to_front()
    replies = []
    page.on("response", lambda r: replies.append(r) if matches_post(r, LIST) else None)
    clicked = page.get_by_test_id("software-preview-search").evaluate_all(
        "buttons => { if (!buttons.length) return false; buttons[0].click(); return true }")
    page.wait_for_function("!document.querySelector('.software-inventory') || !!document.querySelector('.software-inventory [role=alert]')")
    expect(inventory.locator("li, h3, dl")).to_have_count(0)
    expect(page.get_by_test_id("software-posture-status")).to_have_count(0)
    expect(page.get_by_role("button", name=f"기기 상세 {PENDING}", exact=True)).to_have_count(0)
    require(not inventory.count() or (clicked and replies), "Stale inventory remained without a denied read")
    for reply in replies:
        require(reply.status in (401, 403) or (reply.status == 409 and reply.json() == {"code": "stale-session"}), "Replacement cookie accepted")
    page = other
    page.bring_to_front()
    with page.expect_response(lambda response: response.url == ORIGIN + "/auth/logout") as logout:
        page.get_by_test_id("logout").click()
    require(logout.value.status == 204, "Logout failed")
    expect(page.get_by_test_id("sign-in")).to_be_visible()
    assert_hidden(page, expect)
    for path, payload in QUERIES: denied(page, path, scope, payload, 401, "unauthenticated")
    scope = check_session(page, expect, "u2", "viewer", False)
    assert_hidden(page, expect)
    for path, payload in QUERIES: denied(page, path, scope, payload, 403, "forbidden")
def check_disabled(page, expect):
    scope = check_session(page, expect, "u1", "admin", False)
    assert_hidden(page, expect)
    for path, payload in QUERIES: denied(page, path, scope, payload, 404, "not-found")
def check_collection_denied(config):
    fixture = config.parent
    for name in ("ca.pem", "pc1.pem", "pc1.key"):
        info = (fixture / name).lstat()
        require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and not info.st_mode & 0o077,
                "Expected a private fixture TLS file")
    tls = ssl.create_default_context(cafile=str(fixture / "ca.pem"))
    tls.load_cert_chain(fixture / "pc1.pem", fixture / "pc1.key")
    connection = http.client.HTTPSConnection("127.0.0.1", 9444, context=tls, timeout=5)
    try:
        connection.request("POST", API + "/software-report", "{}", {"Content-Type": "application/json"})
        reply = connection.getresponse()
        require((reply.status, json.loads(reply.read())) == (404, {"code": "not-found"}), "Collection route exposed")
    finally:
        connection.close()
def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True, help="Fresh setup.py server.json")
    parser.add_argument("--enabled-config", type=Path, required=True, help="Separate fixture with opt-in UI build")
    args = parser.parse_args()
    from playwright.sync_api import expect, sync_playwright
    require(os.environ.get("RETE_MANAGEMENT_SOFTWARE_RUNTIME") == "synthetic", "Set the synthetic runtime flag")
    configs = [args.config.absolute(), args.enabled_config.absolute()]
    require(configs[0].parent != configs[1].parent, "Use separate fixture directories")
    require(all(path.resolve(strict=True) == path for path in configs), "Use canonical fixture server.json paths")
    with tempfile.TemporaryDirectory(prefix="rete-software-console-") as directory, sync_playwright() as playwright:
        scratch = Path(directory).resolve()
        for config, mode, exercise in zip(configs, ("disabled", "enabled"), (check_disabled, check_enabled)):
            with fixture(config, scratch, mode):
                check_collection_denied(config)
                pins = ",".join(spki_pin(config.with_name(name)) for name in ("server.pem", "provider.pem"))
                browser = playwright.chromium.launch(channel="chrome", args=[
                    f"--ignore-certificate-errors-spki-list={pins}",
                    "--host-resolver-rules=MAP console.localhost 127.0.0.1, MAP localhost 127.0.0.1, MAP * ~NOTFOUND",
                    "--no-proxy-server", "--disable-background-networking"])
                try:
                    context = browser.new_context(locale="ko-KR", service_workers="block")
                    context.route("**/*", local_only)
                    exercise(context.new_page(), expect)
                finally:
                    browser.close()
    print("PASS PRD-572 Chrome OIDC/TLS, admin inventory and posture, logout, viewer denial, and default off")
if __name__ == "__main__": main()
