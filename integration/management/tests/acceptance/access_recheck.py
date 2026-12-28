#!/usr/bin/env python3
"""Run the PRD-180 access recheck in a fresh local fixture."""

import argparse
from contextlib import contextmanager
from http.client import HTTPException, HTTPSConnection
import json
import os
from pathlib import Path
import selectors
import signal
import ssl
import subprocess
import sys
from tempfile import TemporaryDirectory
from time import monotonic, sleep


MANAGEMENT = Path(__file__).resolve().parents[2]
ROOT = MANAGEMENT.parents[1]
ORIGIN = "https://console.localhost:9443"
ISSUER = "https://localhost:9445"
START_TIMEOUT = 20
BROWSER_TIMEOUT = 30
termination_requested = False
READY = b"PRD-180 server ready\n"
SERVER_RUNNER = """
import { startServer } from './server.mjs';
import { readConfig } from './server/config.mjs';

const server = await startServer(await readConfig(process.argv[1]));
process.once('SIGTERM', () => server.close().catch(() => process.exit(1)));
process.stdout.write('PRD-180 server ready\\n');
"""


def terminate(signum, frame):
    global termination_requested
    termination_requested = True


def check_termination():
    if termination_requested:
        raise SystemExit(128 + signal.SIGTERM)


def checked(operation, /, *args):
    check_termination()
    result = operation(*args)
    check_termination()
    return result


def child_status(process):
    # Leave the leader unreaped so its PID cannot be reused before killpg.
    return os.waitid(os.P_PID, process.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT)


def signal_group(process, sig):
    try:
        os.killpg(process.pid, sig)
    except ProcessLookupError:
        pass


def stop_group(process):
    signal_group(process, signal.SIGTERM)
    # Descendants may ignore TERM even after their leader has exited.
    sleep(0.25)
    signal_group(process, signal.SIGKILL)
    process.wait(timeout=5)


@contextmanager
def child(command, *, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL):
    check_termination()
    process = subprocess.Popen(
        command, cwd=MANAGEMENT, stdin=stdin, stdout=stdout,
        stderr=subprocess.DEVNULL, start_new_session=True,
    )
    try:
        check_termination()
        yield process
        check_termination()
    except BaseException:
        if process.returncode is None:
            stop_group(process)
        raise
    else:
        if process.returncode is None:
            signal_group(process, signal.SIGTERM)
            deadline = monotonic() + 5
            while child_status(process) is None:
                if termination_requested or monotonic() >= deadline:
                    signal_group(process, signal.SIGKILL)
                    break
                sleep(0.02)
            process.wait(timeout=5)
    finally:
        if process.stdin is not None:
            process.stdin.close()
        if process.stdout is not None:
            process.stdout.close()
    check_termination()


def quiet_run(command):
    with child(command) as process:
        deadline = monotonic() + 120
        delay = 0.001
        while (status := child_status(process)) is None:
            check_termination()
            remaining = deadline - monotonic()
            if remaining <= 0:
                raise subprocess.TimeoutExpired(command, 120)
            sleep(min(delay, remaining))
            delay = min(delay * 2, 0.05)
        check_termination()
        if status.si_code != os.CLD_EXITED or status.si_status:
            code = status.si_status if status.si_code == os.CLD_EXITED else -status.si_status
            raise subprocess.CalledProcessError(code, command)
        process.wait(timeout=5)


def check_running(process):
    check_termination()
    if child_status(process) is not None:
        raise RuntimeError("Fixture process exited")


class FixtureBrowser:
    def __init__(self, browser):
        self.browser = browser

    def new_context(self, **options):
        context = self.browser.new_context(**options)
        context.set_default_timeout(5000)
        context.set_default_navigation_timeout(10000)
        return context


def run_browser(channel, pins):
    from access_browser import before, after
    from playwright.sync_api import sync_playwright

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(
            timeout=START_TIMEOUT * 1000, channel=channel,
            args=[f"--ignore-certificate-errors-spki-list={pins}"],
        )
        try:
            fixture_browser = FixtureBrowser(browser)
            os.write(1, b"R")
            if os.read(0, 1) != b"1":
                return 1
            page, old_revision = before(fixture_browser, ORIGIN)
            os.write(1, b"B")
            if os.read(0, 1) != b"2":
                return 1
            after(fixture_browser, page, ORIGIN, old_revision)
            os.write(1, b"A")
            if os.read(0, 1) != b"Q":
                return 1
        finally:
            browser.close()
    return 0


def browser_stage(process, marker, request=None):
    # The parent owns both servers and can kill the worker even if evaluate hangs.
    deadline = monotonic() + BROWSER_TIMEOUT
    if request is not None:
        checked(os.write, process.stdin.fileno(), request)
    with selectors.DefaultSelector() as selector:
        selector.register(process.stdout, selectors.EVENT_READ)
        while (remaining := deadline - monotonic()) > 0:
            if checked(selector.select, min(0.1, remaining)):
                if checked(os.read, process.stdout.fileno(), 1) != marker:
                    raise RuntimeError("Browser worker failed")
                return
    raise TimeoutError("Browser stage timed out")


def wait_for_browser_exit(process):
    deadline = monotonic() + BROWSER_TIMEOUT
    checked(os.write, process.stdin.fileno(), b"Q")
    while (status := child_status(process)) is None:
        check_termination()
        if monotonic() >= deadline:
            raise TimeoutError("Browser shutdown timed out")
        sleep(0.05)
    if status.si_code != os.CLD_EXITED or status.si_status:
        raise RuntimeError("Browser shutdown failed")
    process.wait(timeout=5)


def wait_for_provider(process, ca):
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    tls.load_verify_locations(cafile=ca)
    deadline = monotonic() + START_TIMEOUT
    while monotonic() < deadline:
        check_running(process)
        connection = HTTPSConnection("localhost", 9445, context=tls, timeout=1)
        try:
            checked(connection.request, "GET", "/.well-known/openid-configuration")
            response = checked(connection.getresponse)
            if response.status == 200 and json.loads(checked(response.read, 8192))["issuer"] == ISSUER:
                check_running(process)
                return
        except (OSError, HTTPException):
            checked(sleep, 0.1)
        finally:
            connection.close()
    raise TimeoutError("Fixture provider startup timed out")


@contextmanager
def running_server(config):
    command = ["node", "--input-type=module", "--eval", SERVER_RUNNER, str(config)]
    with child(command, stdout=subprocess.PIPE) as process:
        with selectors.DefaultSelector() as selector:
            selector.register(process.stdout, selectors.EVENT_READ)
            deadline = monotonic() + START_TIMEOUT
            marker = b""
            while len(marker) < len(READY):
                check_termination()
                remaining = deadline - monotonic()
                if remaining <= 0:
                    raise TimeoutError("Fixture server startup timed out")
                if not checked(selector.select, min(0.1, remaining)):
                    continue
                chunk = checked(os.read, process.stdout.fileno(), len(READY) - len(marker))
                marker += chunk
                if not chunk or not READY.startswith(marker):
                    raise RuntimeError("Fixture server failed to start")
        check_running(process)
        yield process
        check_running(process)


def exchange_roles(config_path):
    config = json.loads(config_path.read_text(encoding="utf-8"))
    members = {member["subject"]: member for member in config["members"]}
    members["u1"].update(role="viewer", sites=["s1"])
    members["u2"].update(role="admin", sites=["s1", "s2"])
    config_path.write_text(json.dumps(config, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--chrome", action="store_true", help="Use installed Chrome")
    args = parser.parse_args()

    stage = "load acceptance helpers"
    try:
        from access_audit import verify_audit
        from check import spki_pin

        with TemporaryDirectory(prefix="rete-access-recheck-") as temporary:
            fixture = Path(temporary).resolve() / "service"
            config = fixture / "server.json"
            db_path = fixture / "fleet.sqlite"

            stage = "generate private fixture"
            quiet_run([sys.executable, "-B", str(MANAGEMENT / "tests/setup.py"), str(fixture)])
            stage = "build console"
            quiet_run(["node", str(ROOT / "client/management/build.mjs"), str(fixture / "ui")])
            stage = "pin fixture certificates"
            pins = ",".join(checked(spki_pin, fixture / name) for name in ("server.pem", "provider.pem"))

            stage = "start provider on port 9445"
            with child(["node", "tests/provider/provider.mjs", str(fixture / "provider.json")]) as provider:
                wait_for_provider(provider, fixture / "ca.pem")
                stage = "launch browser"
                command = [
                    sys.executable, "-B", str(Path(__file__).resolve()), "--browser-worker",
                    "chrome" if args.chrome else "chromium", pins,
                ]
                with child(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as worker:
                    browser_stage(worker, b"R")
                    stage = "start initial server on ports 9443 and 9444"
                    with running_server(config):
                        stage = "check initial access and audit"
                        browser_stage(worker, b"B", b"1")
                        checked(verify_audit, db_path, 1)

                    stage = "exchange fixture roles"
                    checked(exchange_roles, config)

                    stage = "restart server on ports 9443 and 9444"
                    with running_server(config):
                        stage = "check changed access and audit"
                        browser_stage(worker, b"A", b"2")
                        checked(verify_audit, db_path, 2)
                    stage = "close browser"
                    wait_for_browser_exit(worker)
                    check_running(provider)
    except (Exception, KeyboardInterrupt):
        print(f"FAIL PRD-180: {stage}", file=sys.stderr)
        return 1

    check_termination()
    print("PASS PRD-180")
    return 0


if __name__ == "__main__":
    if len(sys.argv) == 4 and sys.argv[1] == "--browser-worker":
        sys.exit(run_browser(*sys.argv[2:]))
    signal.signal(signal.SIGTERM, terminate)
    sys.exit(main())
