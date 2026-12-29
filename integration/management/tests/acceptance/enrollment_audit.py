#!/usr/bin/env python3
"""Prepare and verify PRD-35 in a fresh local setup.py fixture."""

import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import stat
import subprocess
from urllib.parse import parse_qs, urlsplit

from check import API, DEVICES, api, inventory, require, sign_in, spki_pin
from onboarding import check_width, read_fixture
from report_control import VIEWPORT
from retired import ISSUER, ORIGIN, SITES

AUDIT = "/enrollment-audit"
ASSETS = [
    {"id": f"audit{index:02d}", "name": f"Synthetic audit {index:02d}", "site": SITES[(index - 1) % 2]}
    for index in range(1, 12)
]
FINGERPRINTS = {asset["id"]: sha256(f"prd35:{asset['id']}".encode()).hexdigest() for asset in ASSETS}
ACTOR = "m1"


def configs(root):
    def local(name):
        return str(root / name)

    def private_file(name):
        path = root / name
        info = path.lstat()
        require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid()
                and not info.st_mode & 0o077, "Expected private setup.py fixture files")
        return path

    require(root.stat().st_uid == os.getuid() and stat.S_IMODE(root.stat().st_mode) == 0o700
            and not any(os.path.lexists(path / ".git") for path in (root, *root.parents)),
            "Expected a private setup.py directory outside Git")
    base = read_fixture(private_file("server.json"))
    provider = read_fixture(private_file("provider.json"))
    oidc = {"issuer": ISSUER, "clientId": "test-console", "clientSecret": provider["clientSecret"]}
    require(re.fullmatch(r"[A-Za-z0-9_-]{43}", oidc["clientSecret"]) and provider == {
        **oidc, "cert": local("provider.pem"), "key": local("provider.key"),
        "redirectUri": ORIGIN + "/auth/callback",
    }, "Expected the local setup.py OIDC provider")
    for name in ("ca.pem", "server.pem", "server.key", "provider.pem", "provider.key"):
        private_file(name)
    devices = []
    for (device_id, name), site in zip(DEVICES.items(), SITES):
        der = subprocess.check_output(
            ["openssl", "x509", "-in", str(private_file(f"{device_id}.pem")), "-outform", "DER"],
            stderr=subprocess.DEVNULL, timeout=10,
        )
        devices.append(dict(id=device_id, name=name, site=site, generation=1, fingerprint=sha256(der).hexdigest()))
    require(base == {
        "origin": ORIGIN, "reportPort": 9444, "organization": {"id": "a", "label": "Rete 검증 조직"},
        "db": local("fleet.sqlite"), "ui": local("ui"), "oidc": {**oidc, "ca": local("ca.pem")},
        "tls": {"cert": local("server.pem"), "key": local("server.key"), "deviceCa": local("ca.pem")},
        "sites": [{"id": site, "label": label} for site, label in zip(SITES, ("서울", "부산"))],
        "members": [
            dict(issuer=ISSUER, subject="u1", id=ACTOR, label="admin", role="admin", sites=list(SITES)),
            dict(issuer=ISSUER, subject="u2", id="m2", label="viewer", role="viewer", sites=["s1"]),
        ],
        "devices": devices,
    }, "Expected the original local setup.py configuration")
    require(not os.path.lexists(base["db"]), "Original fixture database must be unused")
    audit = {**base, "db": local("fleet-audit.sqlite"), "plannedAssets": ASSETS,
             "enrollmentCandidates": [dict(id=id_, spkiSha256=value) for id_, value in FINGERPRINTS.items()]}
    return audit, provider["cert"]


def prepare(path, config):
    require(not os.path.lexists(config["db"]), "Prepare before starting the audit server")
    fd = os.open(path.with_name("server-audit.json"), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as stream:
        json.dump(config, stream, ensure_ascii=False)
        stream.write("\n")


def change(page, scope, session_revision, asset, action):
    id_ = asset["id"]
    path = "/enrollment-reviews/" + id_
    current = api(page, path, revision=scope)
    require(current["spkiSha256"] == FINGERPRINTS[id_]
            and current["state"] == ("pending" if action == "approve" else "approved"),
            "Unexpected synthetic review state")
    status, result = page.evaluate(
        """async ([url, scope, sessionRevision, body]) => {
            const response = await fetch(url, {method: "POST", body: JSON.stringify(body),
                headers: {"Content-Type": "application/json", "X-Rete-Scope-Revision": scope,
                    "X-Rete-Session-Revision": sessionRevision}});
            return [response.status, await response.json()];
        }""",
        [API + path, scope, session_revision,
         dict(action=action, revision=current["revision"], spkiSha256=FINGERPRINTS[id_])],
    )
    require(status == 200 and result["actor"] == ACTOR
            and result["state"] == ("approved" if action == "approve" else "revoked"),
            f"Synthetic {action} failed for {id_} (HTTP {status})")
    return dict(id=id_, siteId=asset["site"], action=action, actor=ACTOR,
                recordedAt=result["changedAt"], fingerprintSuffix=FINGERPRINTS[id_][-12:])


def capture(page, scope, click, *, status=200, **query):
    with page.expect_response(lambda response: response.request.method == "GET"
                              and response.url.split("?", 1)[0] == ORIGIN + API + AUDIT) as pending:
        click()
    response = pending.value
    actual = parse_qs(urlsplit(response.url).query, keep_blank_values=True)
    require(actual == {key: [value] for key, value in query.items()}
            and response.request.header_value("X-Rete-Scope-Revision") == scope
            and response.status == status, "Unexpected audit HTTP query, scope or status")
    return response.json()


def check_page(page, expect, scope, body, matching, offset=0):
    items = body["items"]
    expected = matching[offset:offset + 20]
    cursor = body["nextCursor"]
    require(set(body) == {"scopeRevision", "total", "items", "nextCursor"}
            and body["scopeRevision"] == scope and body["total"] == len(matching)
            and (isinstance(cursor, str) and 0 < len(cursor) <= 512
                 if offset + 20 < len(matching) else cursor is None)
            and [{key: value for key, value in row.items() if key != "eventId"} for row in items] == expected,
            "Unexpected audit page or row fields")
    ids = [row["eventId"] for row in items]
    require(len(set(ids)) == len(ids) and all(re.fullmatch(r"[0-9a-f]{64}", value) for value in ids),
            "Invalid audit event IDs")
    rows = page.get_by_test_id("enrollment-audit-row")
    expect(rows).to_have_count(len(expected))
    for index, item in enumerate(expected):
        row = rows.nth(index)
        expect(row).to_be_visible()
        for key in ("id", "actor", "fingerprintSuffix"):
            expect(row).to_contain_text(item[key])
    rendered = page.locator("body").inner_text()
    payload = json.dumps(body)
    require(not any(value in payload or value in rendered for value in FINGERPRINTS.values()),
            "Raw fingerprint displayed or returned")
    check_width(page)
    return cursor


def check_admin(page, expect):
    sign_in(page, ORIGIN, "u1")
    status, session, session_revision = page.evaluate(
        """async url => {
            const response = await fetch(url, {cache: "no-store"});
            return [response.status, await response.json(), response.headers.get("X-Rete-Session-Revision")];
        }""",
        API + "/me",
    )
    require(status == 200, f"Unexpected administrator session HTTP {status}")
    require(isinstance(session_revision, str) and re.fullmatch(r"[0-9a-f]{32}", session_revision),
            "Missing or invalid administrator session revision")
    require(session["principal"]["role"] == "admin" and session.get("enrollmentAuditSupported") is True,
            "Missing administrator audit support")
    scope = session["scopeRevision"]
    inventory(page, scope, DEVICES)
    require(api(page, AUDIT, revision=scope)["total"] == 0, "Expected a fresh audit database")
    approvals = [change(page, scope, session_revision, asset, "approve") for asset in ASSETS]
    revocations = [change(page, scope, session_revision, asset, "revoke") for asset in ASSETS[:-1]]
    matching = list(reversed(approvals + revocations))
    page.get_by_test_id("nav-organization").click()

    def control(name):
        return page.get_by_test_id("enrollment-audit-" + name)

    def load(name, events, offset=0, **query):
        body = capture(page, scope, control(name).click, **query)
        return check_page(page, expect, scope, body, events, offset)

    expect(control("device")).to_be_hidden()
    cursor = load("toggle", matching)
    load("next", matching, 20, cursor=cursor)
    load("prev", matching)
    control("device").fill("audit11")
    load("apply", approvals[-1:], device="audit11")
    control("site").select_option("s1")
    control("action").select_option("approve")
    load("apply", approvals[-1:], device="audit11", site="s1", action="approve")
    control("site").select_option("s2")
    load("apply", [], device="audit11", site="s2", action="approve")
    control("device").fill("")
    load("apply", [row for row in matching if row["siteId"] == "s2" and row["action"] == "approve"],
         site="s2", action="approve")
    cursor = load("reset", matching)
    for name in ("device", "site", "action"):
        expect(control(name)).to_have_value("")
    matching.insert(0, change(page, scope, session_revision, ASSETS[-1], "revoke"))
    require(capture(page, scope, control("next").click, status=400, cursor=cursor)
            == {"code": "cursor-expired"}, "Last revocation did not expire the cursor")
    expect(control("row")).to_have_count(0)
    expect(control("first")).to_be_visible()
    load("first", matching)


def check_browser(config, provider_cert):
    from playwright.sync_api import expect, sync_playwright

    pins = ",".join(spki_pin(cert) for cert in (config["tls"]["cert"], provider_cert))
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(channel="chrome", args=[f"--ignore-certificate-errors-spki-list={pins}"])
        try:
            viewer = browser.new_page(viewport=VIEWPORT)
            viewer.goto(ORIGIN)
            require(api(viewer, AUDIT, 401) == {"code": "unauthenticated"}, "Expected anonymous HTTP 401")
            sign_in(viewer, ORIGIN, "u2")
            session = api(viewer, "/me")
            require(session["principal"]["role"] == "viewer" and "enrollmentAuditSupported" not in session
                    and api(viewer, AUDIT, 403, session["scopeRevision"]) == {"code": "forbidden"},
                    "Expected viewer HTTP 403 without audit support")
            check_admin(browser.new_page(viewport=VIEWPORT), expect)
        finally:
            browser.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--prepare", action="store_true")
    mode.add_argument("--chrome", action="store_true")
    args = parser.parse_args()
    expected_name = "server.json" if args.prepare else "server-audit.json"
    try:
        require(args.config.name == expected_name, f"Expected {expected_name}")
        path = args.config.parent.resolve(strict=True) / expected_name
        config, provider_cert = configs(path.parent)
        if args.prepare:
            prepare(path, config)
        else:
            for name in (expected_name, "fleet-audit.sqlite", "fleet-audit.sqlite-wal", "fleet-audit.sqlite-shm"):
                candidate = path.with_name(name)
                if os.path.lexists(candidate):
                    info = candidate.lstat()
                    require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and info.st_nlink == 1,
                            "Expected local audit files without links")
            require(read_fixture(path) == config, "Expected the prepared synthetic audit configuration")
            check_browser(config, provider_cert)
    except Exception as error:
        # Browser diagnostics can contain response data or signed cursors.
        if type(error) is RuntimeError and str(error).startswith(("Expected ", "Unexpected ", "Synthetic ",
                                                                 "Invalid ", "Missing ", "Last ", "Raw ",
                                                                 "Original ", "Prepare ", "Could not ")):
            parser.exit(1, f"{error}\n")
        parser.exit(1, f"Enrollment audit acceptance failed ({type(error).__name__})\n")
    print("PASS prepared server-audit.json" if args.prepare else "PASS PRD-35 Chrome enrollment audit")


if __name__ == "__main__":
    main()
