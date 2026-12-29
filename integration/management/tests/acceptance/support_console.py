"""Exercise PRD-594 with fresh loopback setup.py fixtures and the built console."""
import argparse, json, os, re
import select
import signal
import subprocess
import sys
import tempfile
from contextlib import contextmanager
from pathlib import Path
from time import monotonic, sleep

sys.dont_write_bytecode = True
from check import API, require, sign_in, spki_pin
from device_audit import ORIGIN, local_only, matches_post
from software_console import denied

LIST, STOP = "/support-list", "/support-stop"

def wait_for_page_state(page, predicate, message):
    deadline = monotonic() + 5
    while monotonic() < deadline:
        if page.evaluate(predicate):
            return
        sleep(0.05)
    raise AssertionError(message)

@contextmanager
def fixture(config, scratch, mode):
    launcher = Path(__file__).resolve().with_name("support_console_server.mjs")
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
            def advance(command):
                child.stdin.write((command + "\n").encode())
                child.stdin.flush()
                ready, _, _ = select.select([child.stdout], [], [], 10)
                require(ready and json.loads(child.stdout.readline(4096)) == {"command": command},
                        "Synthetic support phase failed")
            yield advance
        finally:
            child.stdin.close()
            try:
                child.wait(timeout=10)
            except subprocess.TimeoutExpired:
                os.killpg(child.pid, signal.SIGKILL)
                child.wait()
                raise RuntimeError("Temporary fixture shutdown timed out") from None
        require(child.returncode == 0, "Temporary fixture exited with an error")

def session(page, subject, role, supported):
    sign_in(page, ORIGIN, subject)
    account, login = page.evaluate("""async path => {
        const response = await fetch(path, {cache: "no-store"});
        return [await response.json(), response.headers.get("X-Rete-Session-Revision")];
    }""", API + "/me")
    require(account["principal"]["role"] == role and len(login or "") == 32, "Invalid login")
    require(account.get("supportPreviewSupported") is (True if supported else None), "Invalid capability")
    require(len(account["scopeRevision"]) == 64, "Missing actual scope")
    page.get_by_test_id("nav-clients").click()
    page.wait_for_url(ORIGIN + "/#/manage/clients")
    return account["scopeRevision"], login

def list_from_console(page, binding, button, path=LIST):
    with page.expect_response(lambda reply: matches_post(reply, path)) as pending:
        button.click()
    response = pending.value
    request = response.request
    require(request.header_value("origin") == ORIGIN, "Wrong request origin")
    require(request.header_value("content-type") == "application/json", "Wrong media type")
    require(not request.header_value("authorization"), "Unexpected authorization header")
    require("__Host-rete-session=" in (request.header_value("cookie") or ""), "Missing session cookie")
    require(request.header_value("x-rete-session-revision") == binding[1], "Wrong login revision")
    require(request.header_value("x-rete-scope-revision") == binding[0], "Wrong request scope")
    value = response.json()
    require(response.status == 200 and response.header_value("cache-control") == "no-store" and
            value["scopeRevision"] == binding[0], "Unscoped response")
    return request.post_data_json, value["items"]

def check_enabled(page, expect, advance):
    binding = session(page, "u1", "admin", True)
    dashboard = page.get_by_test_id("support-dashboard")
    read = dashboard.get_by_test_id("support-list")
    rows = dashboard.get_by_test_id("termination-session")
    payload, items = list_from_console(page, binding, read)
    require(payload == {} and [(row["id"], row["transport"]) for row in items] ==
            [("fixture-direct", "direct"), ("fixture-relay", "relay")], "Unexpected scoped rows")
    direct, relay = items
    target = {key: relay[key] for key in ("id", "revision")}
    denied(page, STOP, ("f" * 64, binding[1]), target, 403, "forbidden")
    denied(page, STOP, binding, {**target, "id": "fixture-excluded"}, 404, "not-found")
    denied(page, STOP, binding, {**target, "revision": direct["revision"]}, 409, "stale-support")
    expect(rows).to_have_count(2)
    expect(rows.nth(0)).to_contain_text("직접 연결")
    expect(rows.nth(1)).to_contain_text("중계 연결")
    rows.nth(1).get_by_test_id("support-stop").click()
    payload, items = list_from_console(page, binding, rows.nth(1).get_by_test_id("support-stop-confirm"), STOP)
    require(payload == target and [row["state"] for row in items] == ["active", "pending"], "Wrong stop target")
    require(items[1]["reason"] == "awaiting-host", "Stop response lacked pending state")
    for phase, state, reason, cleanup in (
        ("offline", "unreached", "host-unavailable", ["pending"] * 3),
        ("partial", "pending", "cleanup-incomplete", ["confirmed", "pending", "pending"]),
        ("receipt", "pending", "awaiting-receipt", ["confirmed"] * 3),
        ("confirm", "terminated", "confirmed", ["confirmed"] * 3),
    ):
        advance(phase)
        _, items = list_from_console(page, binding, read)
        current = items[1]
        require(current["state"] == state and current["reason"] == reason and
                [current["cleanup"][key] for key in ("input", "transfer", "grant")] == cleanup,
                "Wrong host state or cleanup")
        expect(rows.nth(1).locator("strong")).to_have_text("종료됨" if phase == "confirm" else "대기")
        expect(rows.nth(1).get_by_test_id("support-stop")).to_have_count(0)
    require(page.evaluate("() => document.documentElement.scrollWidth <= innerWidth"), "Console overflow")
    page.evaluate("""() => {
        const original = window.fetch;
        window.fetch = async (input, options) => {
            const response = await original(input, options);
            if (input !== '/api/management/support-list') return response;
            window.fetch = original;
            const value = await response.json();
            await new Promise(resolve => { window.heldSupport = {resolve, signal: options.signal}; });
            window.supportReleased = true;
            return Response.json(value);
        };
    }""")
    read.click()
    wait_for_page_state(page, "() => !!window.heldSupport", "Support response was not held")
    other = page.context.new_page()
    page.context.clear_cookies()
    new_admin = session(other, "u1", "admin", True)
    require(new_admin[0] == binding[0] and new_admin[1] != binding[1], "Expected replacement login")
    denied(page, STOP, binding, target, 409, "stale-session")
    page.context.clear_cookies()
    viewer = session(other, "u2", "viewer", False)
    denied(other, LIST, viewer, {}, 403, "forbidden")
    denied(other, STOP, viewer, target, 403, "forbidden")
    expect(other.get_by_test_id("support-dashboard")).to_have_count(0)
    page.bring_to_front()
    page.get_by_test_id("refresh").click()
    expect(dashboard).to_have_count(0)
    expect(page.locator(".rete-ms-context").get_by_text(re.compile(r"·\s+viewer$"))).to_be_visible()
    wait_for_page_state(page, "() => window.heldSupport.signal.aborted", "Held support request was not aborted")
    page.evaluate("() => window.heldSupport.resolve()")
    wait_for_page_state(page, "() => window.supportReleased === true", "Held support response was not released")
    expect(rows).to_have_count(0)
    page.get_by_test_id("logout").click()
    expect(page.get_by_test_id("sign-in")).to_be_visible()
    denied(page, LIST, viewer, {}, 401, "unauthenticated")

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--enabled-config", type=Path, required=True)
    args = parser.parse_args()
    require(os.environ.get("RETE_MANAGEMENT_SUPPORT_RUNTIME") == "synthetic", "Set the synthetic runtime flag")
    configs = [args.config.absolute(), args.enabled_config.absolute()]
    require(configs[0].parent != configs[1].parent, "Use separate fixture directories")
    require(all(path.resolve(strict=True) == path for path in configs), "Use canonical fixture paths")
    from playwright.sync_api import expect, sync_playwright
    with tempfile.TemporaryDirectory(prefix="rete-support-console-") as directory, sync_playwright() as playwright:
        for config, mode in zip(configs, ("disabled", "enabled")):
            with fixture(config, Path(directory).resolve(), mode) as advance:
                pins = ",".join(spki_pin(config.with_name(name)) for name in ("server.pem", "provider.pem"))
                browser = playwright.chromium.launch(channel="chrome", args=[
                    f"--ignore-certificate-errors-spki-list={pins}",
                    "--host-resolver-rules=MAP console.localhost 127.0.0.1, MAP localhost 127.0.0.1, MAP * ~NOTFOUND",
                    "--no-proxy-server", "--disable-background-networking",
                    "--disable-component-update", "--disable-sync",
                ])
                try:
                    context = browser.new_context(service_workers="block", viewport={"width": 320, "height": 800})
                    context.route("**/*", local_only)
                    context.route_web_socket("**/*", lambda socket: socket.close())
                    page = context.new_page()
                    if mode == "enabled":
                        check_enabled(page, expect, advance)
                    else:
                        binding = session(page, "u1", "admin", False)
                        expect(page.get_by_test_id("support-dashboard")).to_have_count(0)
                        denied(page, LIST, binding, {}, 404, "not-found")
                        denied(page, STOP, binding, {}, 404, "not-found")
                finally:
                    browser.close()
    print("PASS PRD-594 synthetic support console on loopback OIDC/TLS")


if __name__ == "__main__":
    main()
