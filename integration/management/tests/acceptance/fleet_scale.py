#!/usr/bin/env python3
"""Measure authenticated fleet listings against the real local HTTPS service."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPSConnection
import json
import math
from pathlib import Path
import platform
import ssl
import sys
from threading import Barrier
from time import perf_counter
from urllib.parse import urlencode

from check import API, api, require, sign_in, spki_pin


sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from scale_setup import ISSUER, ORIGIN, PROVIDER_CONFIG_NAME, SCALE_SUBJECTS, SYNTHETIC_DEVICES


OPERATORS = 20
ROUNDS = 10
PAGE_SIZE = 50
P95_LIMIT = 2.0
SESSION_COOKIE = "__Host-rete-session"
LIST_PATH = "/clients?" + urlencode({"limit": PAGE_SIZE})


def validate_page(body, revision, expected_ids):
    require(body["scopeRevision"] == revision, "unexpected scope revision")
    require(body["total"] == len(expected_ids), "unexpected registered-device total")
    require(body["planned"] == 0, "unexpected planned-device count")
    counts = body["counts"]
    require(counts["never-reported"] == len(expected_ids) and
            sum(counts.values()) == len(expected_ids), "unexpected report-state counts")
    rows = body["items"]
    ids = {row["id"] for row in rows}
    require(len(ids) == len(rows) and ids <= expected_ids, "unexpected or duplicate device IDs")
    return ids


def inventory(page, revision, expected_ids):
    seen = set()
    cursor = None
    while len(seen) < len(expected_ids):
        path = LIST_PATH if cursor is None else LIST_PATH + "&" + urlencode({"cursor": cursor})
        body = api(page, path, revision=revision)
        ids = validate_page(body, revision, expected_ids)
        require(len(ids) == min(PAGE_SIZE, len(expected_ids) - len(seen)) and
                seen.isdisjoint(ids), "wrong page size or repeated inventory rows")
        seen.update(ids)
        cursor = body["nextCursor"]
        require(bool(cursor) == (len(seen) < len(expected_ids)), "unexpected inventory cursor")
    require(seen == expected_ids, "inventory did not include every configured device")


def measure(barrier, tls, session, expected_ids):
    cookie, revision = session
    connection = HTTPSConnection("127.0.0.1", 9443, context=tls, timeout=10)
    try:
        barrier.wait()
        started = perf_counter()
        connection.request("GET", API + LIST_PATH, headers={
            "Host": "console.localhost:9443",
            "Cookie": f"{SESSION_COOKIE}={cookie}",
            "X-Rete-Scope-Revision": revision,
            "Cache-Control": "no-store",
        })
        response = connection.getresponse()
        payload = response.read()
        elapsed = perf_counter() - started
        require(response.status == 200, f"fleet listing returned HTTP {response.status}")
        body = json.loads(payload)
        ids = validate_page(body, revision, expected_ids)
        require(len(ids) == PAGE_SIZE and body["nextCursor"], "incorrect first page")
        return elapsed
    finally:
        connection.close()


def benchmark(tls, sessions, expected_ids):
    samples = []
    errors = []
    with ThreadPoolExecutor(max_workers=OPERATORS) as executor:
        for _ in range(ROUNDS):
            barrier = Barrier(OPERATORS, timeout=15)
            requests = [
                executor.submit(measure, barrier, tls, session, expected_ids)
                for session in sessions
            ]
            for request in requests:
                try:
                    samples.append(request.result())
                except Exception as error:
                    errors.append(f"{type(error).__name__}: {error}")

    attempts = OPERATORS * ROUNDS
    p95 = sorted(samples)[math.ceil(0.95 * len(samples)) - 1] if samples else None
    print(json.dumps({
        "operators": OPERATORS,
        "verified_principals": len(sessions),
        "unique_scope_revisions": len({revision for _, revision in sessions}),
        "unique_session_cookies": len({cookie for cookie, _ in sessions}),
        "rounds": ROUNDS,
        "registered_devices": len(expected_ids),
        "page_size": PAGE_SIZE,
        "requests": attempts,
        "valid_responses": len(samples),
        "errors": len(errors),
        "error_rate": len(errors) / attempts,
        "p95_ms": None if p95 is None else round(p95 * 1000, 3),
        "p95_limit_ms": int(P95_LIMIT * 1000),
        "host": {"os": platform.system(), "release": platform.release(),
                 "architecture": platform.machine(), "processor": platform.processor()},
    }, ensure_ascii=False), flush=True)
    if errors:
        print("First request failure: " + errors[0], file=sys.stderr)
    require(len(samples) == attempts, "one or more timed requests failed")
    require(p95 <= P95_LIMIT, "fleet listing p95 exceeded 2 seconds")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", required=True, type=Path)
    parser.add_argument("--chrome", action="store_true", help="use installed Chrome")
    args = parser.parse_args()

    config_path = args.config.resolve(strict=True)
    config = json.loads(config_path.read_text(encoding="utf-8"))
    provider = json.loads(config_path.with_name(PROVIDER_CONFIG_NAME).read_text(encoding="utf-8"))
    require(config["origin"] == ORIGIN and config["oidc"]["issuer"] == provider["issuer"] == ISSUER
            and provider["redirectUri"] == ORIGIN + "/auth/callback"
            and provider.get("enableScaleSubjects") is True,
            "use the local scale_setup.py fixture")
    members = config["members"]
    require(len(members) == OPERATORS and {member["subject"] for member in members} == set(SCALE_SUBJECTS)
            and len({member["id"] for member in members}) == OPERATORS
            and all(member["issuer"] == ISSUER and member["role"] == "admin" for member in members),
            "use the scale fixture with 20 distinct configured admin members")
    expected_ids = {device["id"] for device in config["devices"]}
    require(len(expected_ids) == len(config["devices"]) == SYNTHETIC_DEVICES + 2,
            "use a scale fixture with exactly 1,202 distinct devices")

    from playwright.sync_api import sync_playwright

    tls = ssl.create_default_context(cafile=str(config_path.with_name("ca.pem")))
    pins = ",".join(spki_pin(cert) for cert in (config["tls"]["cert"], provider["cert"]))
    sessions = []
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(
            channel="chrome" if args.chrome else "chromium",
            args=[f"--ignore-certificate-errors-spki-list={pins}"],
        )
        try:
            for expected_member in members:
                context = browser.new_context()
                try:
                    page = context.new_page()
                    subject = expected_member["subject"]
                    sign_in(page, ORIGIN, subject)
                    member = api(page, "/me")
                    principal = member["principal"]
                    require(principal["id"] == expected_member["id"] and principal["role"] == "admin",
                            f"{subject}: /me returned the wrong principal")
                    revision = member["scopeRevision"]
                    require(isinstance(revision, str) and revision, f"{subject}: missing scope revision")
                    cookies = [
                        item["value"] for item in context.cookies([ORIGIN])
                        if item["name"] == SESSION_COOKIE and item["secure"] and item["httpOnly"]
                    ]
                    require(len(cookies) == 1 and cookies[0], f"{subject}: missing or ambiguous session cookie")
                    if not sessions:
                        inventory(page, revision, expected_ids)
                    sessions.append((cookies[0], revision))
                finally:
                    context.close()
        finally:
            browser.close()

    require(len({cookie for cookie, _ in sessions}) == OPERATORS, "sessions must be distinct")
    require(len({revision for _, revision in sessions}) == OPERATORS, "scope revisions must be distinct")
    benchmark(tls, sessions, expected_ids)


if __name__ == "__main__":
    main()
