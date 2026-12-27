#!/usr/bin/env python3
"""Check PRD-30 against fresh setup.py HTTPS, OIDC and mTLS services."""

import argparse
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import ssl
import stat
import subprocess
import tempfile

from check import API, api, sign_in, spki_pin
from fleet import detail
from onboarding import expected_item, fixture, local_paths, read_fixture
from report_control import DEVICE, VIEWPORT, post_control
from retired import ISSUER, ORIGIN


REPORTER = Path(__file__).resolve().parents[2] / "report.mjs"
ENDPOINT = "https://127.0.0.1:9444" + API + "/reports"
CHECK_ERROR = "보고 준비 점검 실패. 설정, TLS 및 상태를 확인하세요.\n".encode("utf-8")


class AcceptanceFailure(RuntimeError):
    pass


def require(condition, message):
    if not condition:
        raise AcceptanceFailure(message)


def load_fixture(path):
    config = fixture(path, preparing=True)
    root = path.parent
    provider = read_fixture(root / "provider.json")
    reporter = read_fixture(root / "report.json")
    require(
        provider["issuer"] == ISSUER and provider["clientId"] == "test-console"
        and provider["redirectUri"] == ORIGIN + "/auth/callback"
        and local_paths(provider, root, cert="provider.pem", key="provider.key")
        and reporter["endpoint"] == ENDPOINT and reporter["id"] == DEVICE
        and reporter["generation"] == 1
        and local_paths(reporter, root, ca="ca.pem", cert="pc1.pem", key="pc1.key", state="seq.json"),
        "Expected local setup.py identity provider and reporter settings",
    )
    files = ("server.pem", "provider.pem", "ca.pem", "pc1.pem", "pc1.key", "pc2.pem",
             "pc2.key", "fleet.sqlite")
    require(all(stat.S_ISREG((root / name).lstat().st_mode) for name in files),
            "Expected regular synthetic certificates, keys and database")
    for device in config["devices"]:
        pem = (root / (device["id"] + ".pem")).read_text(encoding="ascii")
        fingerprint = hashlib.sha256(ssl.PEM_cert_to_DER_cert(pem)).hexdigest()
        require(fingerprint == device["fingerprint"], "Fixture certificate binding does not match")
    require(not os.path.lexists(root / "seq.json") and not os.path.lexists(root / "seq.json.lock"),
            "Expected fresh setup.py reporter state")
    return config, provider, reporter


def server_snapshot(database):
    with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as db:
        db.execute("BEGIN")
        installations = db.execute(
            "SELECT id, sequence, received_at FROM installation ORDER BY id"
        ).fetchall()
        history = db.execute(
            "SELECT binding, sequence, received_at, os, version FROM report_history ORDER BY binding, sequence"
        ).fetchall()
    return installations, history


def local_snapshot(directory):
    files = {}
    for path in directory.iterdir():
        info = path.lstat()
        if stat.S_ISLNK(info.st_mode):
            contents = os.readlink(path)
        elif stat.S_ISREG(info.st_mode):
            contents = path.read_bytes()
        else:
            raise AcceptanceFailure("Unexpected reporter fixture file type")
        files[path.name] = (info.st_ino, info.st_mode, info.st_uid, info.st_mtime_ns, contents)
    return files


def run_cli(config, *flags):
    environment = os.environ.copy()
    environment.pop("NODE_OPTIONS", None)
    return subprocess.run(
        ["node", "--no-warnings", str(REPORTER), str(config), *flags],
        stdin=subprocess.DEVNULL, capture_output=True, timeout=20, env=environment,
    )


def check_readiness(config, database, *, label, state=None, has_report=False):
    local_before = local_snapshot(config.parent)
    server_before = server_snapshot(database)
    result = run_cli(config, "--check")
    require(local_snapshot(config.parent) == local_before, f"{label}: CLI changed local files")
    require(server_snapshot(database) == server_before, f"{label}: CLI changed server report data")
    if state is None:
        require(result.returncode > 0 and not result.stdout and result.stderr == CHECK_ERROR,
                f"{label}: expected rejection with only the fixed diagnostic")
        return

    require(result.returncode == 0 and not result.stderr, f"{label}: readiness check failed")
    lines = result.stdout.splitlines()
    require(len(lines) == 1 and result.stdout.endswith(b"\n"), f"{label}: expected one JSON line")
    body = json.loads(lines[0])
    require(
        body == {"state": state, "hasReport": has_report, "collectionOutage": False}
        and body["hasReport"] is has_report and body["collectionOutage"] is False,
        f"{label}: unexpected readiness DTO",
    )


def check_awaiting(page, scope, device, stage):
    query = "/onboarding?q=pc1"
    items = [] if stage is None else [expected_item(device, stage, 1)]
    require(api(page, query, revision=scope) == {
        "scopeRevision": scope, "total": len(items), "items": items, "nextCursor": None,
    }, "Unexpected PRD-29 onboarding stage")


def write_config(directory, reporter):
    directory.mkdir(mode=0o700)
    path = directory / "report.json"
    path.write_text(json.dumps({**reporter, "state": str(directory / "seq.json")}), encoding="utf-8")
    path.chmod(0o600)
    return path


def check_invalid_cases(work, root, reporter, state, database):
    pc2_identity = {"cert": str(root / "pc2.pem"), "key": str(root / "pc2.key")}
    pc2_config = write_config(work / "second-installation", {**reporter, **pc2_identity, "id": "pc2"})
    check_readiness(pc2_config, database, label="Second installation control", state="initial")
    wrong_cert = write_config(work / "wrong-certificate", {**reporter, **pc2_identity})
    check_readiness(wrong_cert, database, label="Other installation certificate")

    stale_config = write_config(work / "stale-state", reporter)
    stale_state = stale_config.with_name("seq.json")
    stale_state.write_text(json.dumps({**state, "generation": state["generation"] + 1}), encoding="utf-8")
    stale_state.chmod(0o600)
    check_readiness(stale_config, database, label="State from a different enrollment generation")
    stale_state.write_text("{", encoding="ascii")
    check_readiness(stale_config, database, label="Malformed state")

    symlink_config = write_config(work / "symlink-state", reporter)
    valid_directory = work / "valid"
    valid_before = local_snapshot(valid_directory)
    symlink_config.with_name("seq.json").symlink_to(valid_directory / "seq.json")
    check_readiness(symlink_config, database, label="Symlink state")
    require(local_snapshot(valid_directory) == valid_before, "Symlink check modified the valid state")

    unsafe_config = write_config(work / "unsafe-parent", reporter)
    unsafe_config.parent.chmod(0o720)
    check_readiness(unsafe_config, database, label="Missing state under unsafe parent")


def check_admin(page, root, config, reporter, work):
    sign_in(page, ORIGIN, "u1")
    session = api(page, "/me")
    require(session["principal"]["role"] == "admin", "Synthetic OIDC principal is not an administrator")
    scope = session["scopeRevision"]
    control = detail(page, scope, DEVICE)["reportControl"]
    require(control["suspended"] is False and control["events"] == [], "Expected fresh report controls")
    device = config["devices"][0]
    database = root / "fleet.sqlite"
    require(server_snapshot(database) == ([("pc1", 0, None), ("pc2", 0, None)], []),
            "Expected fresh server sequence, receipt and history")

    cli_config = write_config(work / "valid", reporter)
    local_state = cli_config.with_name("seq.json")
    check_awaiting(page, scope, device, "awaiting")
    check_readiness(cli_config, database, label="First check", state="initial")
    check_awaiting(page, scope, device, "awaiting")

    result = run_cli(cli_config, "--init", "--once")
    require(result.returncode == 0, "Initial report CLI failed")
    state = read_fixture(local_state)
    installations, history = server_snapshot(database)
    device_id, sequence, received_at = installations[0]
    require(device_id == DEVICE and state["sequence"] == sequence == 1 and received_at
            and len(history) == 1 and history[0][1:3] == (sequence, received_at),
            "Initial report did not persist sequence, receipt and history")
    check_readiness(cli_config, database, label="After first report", state="current", has_report=True)
    check_awaiting(page, scope, device, None)

    suspended = post_control(page, scope, "suspend", control["revision"], 200)
    try:
        require(suspended["suspended"] is True, "Synthetic report suspension failed")
        check_readiness(cli_config, database, label="While suspended", state="suspended", has_report=True)
    finally:
        resumed = post_control(page, scope, "resume", suspended["revision"], 200)
    require(resumed["suspended"] is False, "Synthetic report resumption failed")
    check_readiness(cli_config, database, label="After resumption", state="current", has_report=True)
    check_invalid_cases(work, root, reporter, state, database)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True, help="Fresh setup.py server.json")
    parser.add_argument("--chrome", action="store_true", help="Use installed Chrome")
    args = parser.parse_args()

    from playwright.sync_api import sync_playwright

    root = args.config.parent.resolve(strict=True)
    config, provider, reporter = load_fixture(root / args.config.name)
    pins = ",".join(spki_pin(cert) for cert in (config["tls"]["cert"], provider["cert"]))
    with tempfile.TemporaryDirectory(prefix="rete-report-readiness-") as directory, sync_playwright() as playwright:
        browser = playwright.chromium.launch(
            channel="chrome" if args.chrome else "chromium",
            args=[f"--ignore-certificate-errors-spki-list={pins}"],
        )
        try:
            check_admin(browser.new_page(viewport=VIEWPORT), root, config, reporter, Path(directory))
        finally:
            browser.close()
    print("PASS PRD-30 report readiness, onboarding, report controls and rejected fixtures")


if __name__ == "__main__":
    try:
        main()
    except AcceptanceFailure as error:
        raise SystemExit(f"FAIL PRD-30: {error}") from None
    except Exception as error:
        raise SystemExit(f"FAIL PRD-30: {type(error).__name__}") from None
