#!/usr/bin/env python3
"""Exercise device audit export and PRD-595 categories in a fresh synthetic console."""

import argparse
from contextlib import contextmanager
import json
import os
from pathlib import Path
import select
import signal
import subprocess
import sys
import tempfile
from urllib.parse import parse_qs, urlsplit

sys.dont_write_bytecode = True
from check import API, DEVICES, api, require, sign_in, spki_pin

ORIGIN = "https://console.localhost:9443"
ISSUER = "https://localhost:9445"
PREVIEW = "/audit-preview"
EXPORT = "/audit-export"
AUDIT_FIELDS = {
    "source": "출처", "sequence": "순번", "receivedAt": "수신 시각 (ms)",
    "timestamp": "기록 시각", "event": "이벤트", "module": "모듈", "reason": "사유",
}

@contextmanager
def fixture(config, scratch):
    launcher = Path(__file__).resolve().with_name("device_audit_server.mjs")
    environment = {
        key: value for key, value in os.environ.items()
        if key.lower() not in {"http_proxy", "https_proxy", "all_proxy", "node_options", "node_use_env_proxy"}
    }
    with subprocess.Popen(
        ["node", str(launcher), str(config), str(scratch)],
        cwd=scratch, env=environment, stdin=subprocess.PIPE, stdout=subprocess.PIPE, start_new_session=True,
    ) as child:
        try:
            ready, _, _ = select.select([child.stdout], [], [], 30)
            require(ready, "Temporary fixture startup timed out")
            line = child.stdout.readline(4096)
            require(line.endswith(b"\n"), "Temporary fixture did not start")
            yield json.loads(line)
        finally:
            child.stdin.close()
            try:
                child.wait(timeout=10)
            except subprocess.TimeoutExpired:
                os.killpg(child.pid, signal.SIGKILL)
                child.wait()
                raise RuntimeError("Temporary fixture shutdown timed out") from None
        require(child.returncode == 0, "Temporary fixture exited with an error")

def local_only(route):
    url = urlsplit(route.request.url)
    if f"{url.scheme}://{url.netloc}" in {ORIGIN, ISSUER}:
        route.continue_()
    else:
        route.abort()

def open_device(page, expect):
    name = DEVICES["pc1"]
    page.get_by_test_id("open-device").and_(
        page.get_by_role("button", name=f"{name} (pc1) 상세 열기", exact=True)
    ).click()
    detail = page.get_by_test_id("detail")
    expect(detail.get_by_role("heading", name=name, exact=True)).to_be_visible()
    dialog = detail.locator("xpath=ancestor::dialog[1]").and_(page.locator("dialog.rete-ms-detail"))
    expect(dialog).to_be_visible()
    return dialog

def post(page, path, scope, payload):
    return page.evaluate(
        """async ([path, scope, payload]) => {
            const response = await fetch(path, {
                method: "POST",
                headers: {"Content-Type": "application/json", "X-Rete-Scope-Revision": scope},
                body: JSON.stringify(payload),
            });
            return [response.status, response.headers.get("cache-control"),
                    response.headers.get("content-type"), await response.json()];
        }""",
        [API + path, scope, payload],
    )

def check_denied(page, path, scope, payload):
    status, cache, content_type, body = post(page, path, scope, payload)
    require((status, cache, content_type, body) == (403, "no-store", "application/json", {"code": "forbidden"}),
            f"{path} denial contract mismatch (HTTP {status})")

def check_response(response, scope):
    require(response.status == 200, f"Audit UI request returned HTTP {response.status}")
    require(response.request.header_value("x-rete-scope-revision") == scope,
            "Audit UI request used the wrong scope revision")
    require(response.header_value("cache-control") == "no-store"
            and response.header_value("content-type") == "application/json", "Audit response headers mismatch")
    return response.json()

def matches_post(response, path):
    return response.url == ORIGIN + API + path and response.request.method == "POST"

def local_sign_in(page, subject):
    try:
        sign_in(page, ORIGIN, subject)
    except Exception:
        raise RuntimeError(f"Synthetic OIDC login failed for {subject}") from None

def check_admin_changes(page, dialog, scope, expect):
    team = dialog.get_by_role("region", name="팀 주소록 공유 이력")
    toggle = team.get_by_test_id("team-audit-toggle")
    toggle.click()
    rows = team.get_by_test_id("team-audit-row")
    expect(rows).to_have_count(2)
    team.get_by_test_id("team-audit-current").click()
    for action, label in (("share", "공유"), ("revoke", "회수")):
        team.get_by_test_id("team-audit-action").select_option(action)
        with page.expect_response(lambda response: urlsplit(response.url).path == API + "/team-book-audit") as pending:
            team.get_by_test_id("team-audit-apply").click()
        result = check_response(pending.value, scope)
        require(parse_qs(urlsplit(pending.value.url).query) ==
                {"device": ["pc1"], "generation": ["1"], "action": [action]}, "Unexpected admin audit query")
        require(result["total"] == 1 and result["items"][0]["generation"] == 1, "Unexpected admin audit scope")
        expect(rows.locator("strong")).to_have_text([label])
        expect(rows).to_contain_text("audit-fixture-team")
    toggle.click()
    expect(rows).to_have_count(0)

def check_browser(admin, viewer, seed, expect):
    local_sign_in(admin, "u1")
    session = api(admin, "/me")
    require(session["principal"]["role"] == "admin" and session.get("deviceAuditExportSupported") is True,
            "Synthetic administrator lacks PRD-478 audit support")
    scope = session["scopeRevision"]
    dialog = open_device(admin, expect)
    download = dialog.get_by_test_id("audit-export-download")
    require(not download.count() or download.is_disabled() or not download.is_visible(),
            "Export enabled without a preview")
    with admin.expect_response(lambda response: matches_post(response, PREVIEW)) as pending:
        dialog.get_by_test_id("audit-preview-load").click()
    response = pending.value
    body = check_response(response, scope)
    query = response.request.post_data_json
    require(set(query) == {"id", "generation", "from", "until"} and query["id"] == "pc1"
            and type(query["generation"]) is int and query["generation"] == 1
            and type(query["from"]) is int and type(query["until"]) is int,
            "Preview request must bind pc1 generation 1 and a millisecond window")
    require(set(body) == {"previewId", "rows"} and isinstance(body["previewId"], str)
            and body["previewId"] and len(body["rows"]) == len(seed["rows"]), "Unexpected preview response")
    rows = []
    for sent, row in zip(seed["rows"], body["rows"], strict=True):
        received = row.get("receivedAt")
        require(type(received) is int and seed["earliest"] <= received <= seed["latest"]
                and query["from"] <= received < query["until"], "Audit receipt timestamp outside expected window")
        rows.append(sent | {"receivedAt": received})
    require(body["rows"] == rows, "Preview differs from the allowlisted synthetic events")
    rendered = dialog.get_by_test_id("audit-preview-rows")
    row = rendered.locator(":scope > li")
    expect(row).to_have_count(len(rows))
    category = dialog.get_by_test_id("audit-category")
    for index, value in enumerate(("session", "file", "port", "security")):
        category.select_option(value)
        expect(row).to_have_count(1)
        require(row.locator("dt").evaluate_all("(nodes) => nodes.map(node => node.firstChild.textContent)")
                == list(AUDIT_FIELDS.values()), "Audit field labels differ")
        values = [rows[index][field] for field in AUDIT_FIELDS]
        expect(row.locator("dd")).to_have_text(["없음" if item == "" else str(item) for item in values])
    handle = {"previewId": body["previewId"]}
    check_admin_changes(admin, dialog, scope, expect)
    local_sign_in(viewer, "u2")
    session = api(viewer, "/me")
    require(session["principal"]["role"] == "viewer", "Expected a synthetic viewer")
    viewer_dialog = open_device(viewer, expect)
    for test_id in ("audit-preview-load", "audit-preview-rows", "audit-export-download", "audit-category",
                    "team-audit-toggle"):
        expect(viewer_dialog.get_by_test_id(test_id)).to_have_count(0)
    for path, payload in ((PREVIEW, query), (EXPORT, handle)):
        check_denied(viewer, path, session["scopeRevision"], payload)
    api(viewer, "/team-book-audit?device=pc1&generation=1", expected=403, revision=session["scopeRevision"])

    with admin.expect_download() as saved, admin.expect_response(
        lambda response: matches_post(response, EXPORT)
    ) as exported:
        download.click()
    response = exported.value
    expected = {"version": 1, "rows": rows}
    require(response.request.post_data_json == handle, "Export must submit only the preview handle")
    require(check_response(response, scope) == expected, "Export API payload mismatch")
    require(json.loads(saved.value.path().read_text(encoding="utf-8")) == expected,
            "Downloaded audit payload mismatch")
    check_denied(admin, EXPORT, scope, handle)

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True, help="Fresh setup.py server.json")
    parser.add_argument("--chrome", action="store_true", help="Use installed Chrome")
    args = parser.parse_args()
    from playwright.sync_api import expect, sync_playwright
    config = args.config.absolute()
    require(config.resolve(strict=True) == config, "Use the canonical fixture server.json path")
    with tempfile.TemporaryDirectory(prefix="rete-device-audit-") as directory:
        scratch = Path(directory).resolve()
        with fixture(config, scratch) as seed, sync_playwright() as playwright:
            pins = ",".join(spki_pin(config.with_name(name)) for name in ("server.pem", "provider.pem"))
            browser = playwright.chromium.launch(
                channel="chrome" if args.chrome else "chromium",
                downloads_path=scratch,
                args=[
                    f"--ignore-certificate-errors-spki-list={pins}",
                    "--host-resolver-rules=MAP console.localhost 127.0.0.1, MAP localhost 127.0.0.1, MAP * ~NOTFOUND",
                    "--no-proxy-server",
                    "--disable-background-networking",
                ],
            )
            try:
                pages = []
                for _ in ("admin", "viewer"):
                    context = browser.new_context(viewport={"width": 320, "height": 800},
                                                  service_workers="block", accept_downloads=True)
                    context.route("**/*", local_only)
                    pages.append(context.new_page())
                check_browser(*pages, seed, expect)
            finally:
                browser.close()
    print("PASS mTLS audit categories, full export, viewer denial, and consumed handle denial")

if __name__ == "__main__":
    main()
