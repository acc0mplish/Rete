"""Run the synthetic organization workspace in a disposable Chromium profile."""

import argparse
from contextlib import contextmanager
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

if not __debug__ or "PYTHONOPTIMIZE" in os.environ:
    raise SystemExit("Assertions required. Remove -O/-OO and unset PYTHONOPTIMIZE.")
sys.dont_write_bytecode = True

from playwright.sync_api import TimeoutError as PlaywrightTimeout, expect, sync_playwright

from team_https_process import CLIENT, _control_response, _fixture_process, _ready, _write_assets

CASES = Path(__file__).resolve().with_name("organization-workspace")
SERVER = CLIENT.parent / "integration/management/organization/workspace/https-server.mjs"


@contextmanager
def workspace_server(root, duty="admin"):
    executable = shutil.which("node")
    if executable is None:
        raise AssertionError("Node.js is required")
    node = Path(executable).resolve()
    assets = root / "assets"
    assets.mkdir(mode=0o700)
    _write_assets(node, assets, (CASES / "bundle.mjs").read_text(encoding="utf-8"))
    command = [str(SERVER), str(assets)]
    if duty != "admin":
        command.append(duty)
    with _fixture_process(node, command, stdin=subprocess.PIPE, tmpdir=root) as process:
        ready = _ready(process)

        def revoke():
            if process.stdin.write(b"revoke\n") != 7:
                raise AssertionError("Incomplete workspace revoke command")
            if _control_response(process) != {"status": 204}:
                raise AssertionError("Workspace revoke was not acknowledged")

        yield ready, revoke


def load_page(context, page, ready, blocked):
    origin = ready["origin"]
    cdp = context.new_cdp_session(page)
    sent = False

    def reject(route):
        blocked.append(True)
        route.abort()

    def reject_socket(socket):
        blocked.append(True)
        socket.close()

    context.route(lambda url: not url.startswith(origin + "/"), reject)
    context.route_web_socket("**/*", reject_socket)

    def paused(event):
        nonlocal sent
        request = event["request"]
        request_id = {"requestId": event["requestId"]}
        if not sent and request["url"] == origin + "/" and request["method"] == "GET" \
                and event["resourceType"] == "Document":
            request_id["headers"] = [
                {"name": name, "value": value} for name, value in request["headers"].items()
            ] + [{"name": "X-Rete-Bootstrap", "value": ready["bootstrap"]}]
            sent = True
        # The nonce override is limited to this request, including across redirects.
        cdp.send("Fetch.continueRequest", request_id)

    cdp.on("Fetch.requestPaused", paused)
    cdp.send("Fetch.enable", {"patterns": [{"urlPattern": origin + "/", "requestStage": "Request"}]})
    response = page.goto(origin + "/")
    assert sent and response is not None and response.status == 200 and page.url == origin + "/", (
        "Workspace bootstrap failed"
    )
    cdp.send("Fetch.disable")
    cdp.detach()
    cookies = context.cookies()
    assert len(cookies) == 1, "Expected only the workspace launch cookie"
    cookie = cookies[0]
    assert cookie["name"] == "__Secure-rete-launch", "Unexpected pre-login cookie"
    assert re.fullmatch(r"[A-Za-z0-9_-]{43}", cookie["value"]), "Invalid launch cookie"
    assert cookie["domain"] == "127.0.0.1" and cookie["path"] == "/synthetic/organization/session"
    assert cookie["httpOnly"] and cookie["secure"] and cookie["sameSite"] == "Strict"
    assert page.evaluate("document.cookie === ''"), "Workspace cookie is script-visible"
    expect(page.get_by_test_id("workspace-signin")).to_be_visible()
    expect(page.get_by_test_id("workspace-login")).to_be_enabled()
    expect(page.get_by_test_id("workspace-ready")).to_have_count(0)
    assert all(secret not in page.content() for secret in (ready["bootstrap"], cookie["value"])), (
        "Bootstrap or launch credential appears in markup"
    )


def run(interactive, screenshots, journey, duty="admin"):
    if type(duty) is not str or duty not in ("admin", "roster", "devices"):
        raise ValueError("Invalid synthetic workspace duty")
    blocked, errors, downloads = [], [], []
    with tempfile.TemporaryDirectory(prefix="rete-org-workspace-") as directory:
        root = Path(directory).resolve()
        root.chmod(0o700)
        profile = root / "profile"
        profile.mkdir(mode=0o700)
        with workspace_server(root, duty) as (ready, revoke), sync_playwright() as playwright:
            context = playwright.chromium.launch_persistent_context(
                str(profile), headless=not interactive, timeout=15000,
                viewport={"width": 1280, "height": 900}, locale="ko-KR",
                service_workers="block", accept_downloads=False,
                args=[
                    f'--ignore-certificate-errors-spki-list={ready["pin"]}',
                    "--disable-background-networking", "--disable-component-update",
                    "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
                ],
            )
            try:
                context.set_default_timeout(5000)
                page = context.pages[0] if context.pages else context.new_page()
                page.on("pageerror", lambda _: errors.append(True))
                page.on("download", lambda _: downloads.append(True))
                load_page(context, page, ready, blocked)
                if interactive:
                    print("Synthetic sign-in open. Close the tab to exit. Limit 5 minutes.", flush=True)
                    try:
                        if not page.is_closed():
                            page.wait_for_event("close", timeout=300_000)
                    except PlaywrightTimeout:
                        pass
                else:
                    journey(page, revoke, screenshots)
            finally:
                context.close()
    if not interactive:
        assert not (blocked or errors or downloads), "Unexpected request, page error or download"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--open", action="store_true", help="open local Chromium for up to 5 minutes")
    modes.add_argument("--screenshots", type=Path, metavar="DIR", help="save evidence to an existing directory")
    parser.add_argument("--duty", choices=("admin", "roster", "devices"), default="admin")
    args = parser.parse_args()
    if args.duty != "admin" and not args.open:
        parser.error("--duty roster or devices requires --open")
    screenshots = args.screenshots
    if screenshots is not None:
        if not screenshots.is_dir():
            parser.error("--screenshots requires an existing directory")
        screenshots = screenshots.resolve()
    for name in ("DEBUG", "PWDEBUG", "DEBUG_FILE"):
        os.environ.pop(name, None)
    journey = None
    if not args.open:
        sys.path.insert(0, str(CASES))
        try:
            from journey import run_journey
        except ImportError:
            raise SystemExit("Organization workspace journey is unavailable") from None
        journey = run_journey
    try:
        run(args.open, screenshots, journey, duty=args.duty)
    except KeyboardInterrupt:
        raise SystemExit(130) from None
    except Exception:
        raise SystemExit("Synthetic organization workspace failed") from None
    if not args.open:
        print("Synthetic organization workspace journey passed")


if __name__ == "__main__":
    main()
