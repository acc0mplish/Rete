"""Replay authenticated local directory reviews through the Chrome UI."""

import json
import re
import subprocess
from datetime import datetime, timezone
from pathlib import Path


REVIEW_KEYS = {"organizationId", "principalId", "scopeRevision", "checkedAt", "directorySyncedAt", "rows"}
ROW_KEYS = {"id", "label", "role", "siteCount", "groupCount", "permissions"}
PERMISSIONS = {
    "member.read", "member.assign", "member.edit", "device.read", "session.run",
    "policy.release", "request.approve", "export", "role.manage",
}
MAX_SAFE_INTEGER = 2**53 - 1
MAX_TIMESTAMP = 253402300799999
PRODUCER = "integration/management/organization/access-review-sample.mjs"


class TransportFailure(Exception):
    pass


def require(condition, message):
    if not condition:
        raise TransportFailure(message)


def unique_object(pairs):
    value = dict(pairs)
    require(len(value) == len(pairs), "Duplicate review JSON key")
    return value


def has_keys(value, keys):
    return type(value) is dict and value.keys() == keys


def matches(value, pattern):
    return type(value) is str and re.fullmatch(pattern, value) is not None


def integer(value, low, high):
    return type(value) is int and low <= value <= high


def check_snapshot(snapshot):
    require(has_keys(snapshot, REVIEW_KEYS), "Unexpected review fields")
    require(all(matches(snapshot[key], r"[A-Za-z0-9_-]{1,64}")
                for key in ("organizationId", "principalId")), "Invalid review identity")
    require(matches(snapshot["scopeRevision"], r"[a-f0-9]{32}"), "Invalid console revision")
    checked = snapshot["checkedAt"]
    require(integer(checked, 1, MAX_TIMESTAMP) and integer(snapshot["directorySyncedAt"], 1, checked),
            "Invalid review timestamps")
    rows = snapshot["rows"]
    require(type(rows) is list and 1 <= len(rows) <= 200, "Invalid review row count")
    seen = set()
    for row in rows:
        require(has_keys(row, ROW_KEYS), "Unexpected review row fields")
        require(matches(row["id"], r"[A-Za-z0-9_-]{1,64}") and row["id"] not in seen,
                "Invalid review row identity")
        seen.add(row["id"])
        require(matches(row["label"], r"[A-Za-z0-9_-][A-Za-z0-9 _-]{0,159}"),
                "Invalid synthetic review label")
        require(row["role"] in ("admin", "viewer"), "Invalid review role")
        require(all(integer(row[key], 0, MAX_SAFE_INTEGER) for key in ("siteCount", "groupCount")),
                "Invalid review scope count")
        permissions = row["permissions"]
        require(type(permissions) is list and
                all(type(item) is str and item in PERMISSIONS for item in permissions) and
                len(set(permissions)) == len(permissions), "Invalid review permissions")


def read_sample(repo, node):
    producer = subprocess.run([node, PRODUCER], cwd=repo, capture_output=True, timeout=60)
    require(producer.returncode == 0, "Local review producer failed")
    require(not producer.stderr and len(producer.stdout) <= 512_000, "Unexpected review producer output")
    sample = json.loads(producer.stdout.decode("utf-8"), object_pairs_hook=unique_object)
    require(has_keys(sample, {"review", "replacement", "revoked"}) and sample["revoked"] is True,
            "Invalid review transport envelope")
    review, replacement = sample["review"], sample["replacement"]
    check_snapshot(review)
    check_snapshot(replacement)
    require(all(review[key] == replacement[key] for key in ("organizationId", "principalId")),
            "Replacement login identity changed")
    require(review["scopeRevision"] != replacement["scopeRevision"], "Replacement revision was reused")
    require(review["checkedAt"] <= replacement["checkedAt"], "Replacement review predates initial review")
    return sample


def check_browser(playwright, assets, origin, sample):
    blocked = []
    errors = []

    def serve(route):
        resource = assets.get(route.request.url)
        if route.request.method == "GET" and resource:
            mime, body = resource
            route.fulfill(content_type=mime + "; charset=utf-8", body=body)
        else:
            blocked.append(True)
            route.abort()

    def reject_socket(socket):
        blocked.append(True)
        socket.close()

    browser = playwright.chromium.launch(channel="chrome", args=[
        "--disable-background-networking", "--disable-component-update", "--no-proxy-server",
        "--host-resolver-rules=MAP * ~NOTFOUND",
    ])
    try:
        context = browser.new_context(locale="ko-KR", service_workers="block")
        context.route("**/*", serve)
        context.route_web_socket("**/*", reject_socket)
        page = context.new_page()
        page.on("pageerror", lambda _: errors.append(True))
        page.goto(origin)
        for phase, key in (("initial", "review"), ("forbidden", "review"),
                           ("initial", "review"), ("expiredLogin", "review"),
                           ("revoked", "review"), ("replay", "review"),
                           ("oldRevision", "replacement"), ("replacement", "replacement")):
            checked = sample[key]["checkedAt"]
            page.clock.set_fixed_time(datetime.fromtimestamp(checked / 1000, tz=timezone.utc))
            try:
                result = page.evaluate(
                    "([phase, sample]) => window.organizationAccessTransport[phase](sample)",
                    [phase, sample],
                )
            except Exception:
                raise TransportFailure(f"Chrome review fixture failed during {phase}") from None
            require(result is True, f"Chrome review assertion failed during {phase}")
        context.close()
    finally:
        browser.close()
    require(not blocked, "Unexpected browser network request")
    require(not errors, "Unexpected browser page error")


def main():
    from check_organization_access import BUNDLE, CLIENT, HTML, ORIGIN, sync_playwright

    node = "node"
    sample = read_sample(CLIENT.parent, node)
    base_entry = "tests/browser/organization-access.js"
    require(BUNDLE.count(base_entry) == 1, "Unexpected Vite fixture entry")
    bundle = subprocess.run(
        [node, "--input-type=module", "-e",
         BUNDLE.replace(base_entry, "tests/browser/organization-access-transport.js")],
        cwd=CLIENT, capture_output=True, text=True, timeout=60,
    )
    require(bundle.returncode == 0, "In-memory Vite bundle failed")
    files = json.loads(bundle.stdout)
    require(has_keys(files, {"fixture.js", "fixture.css"}) and
            all(type(body) is str for body in files.values()), "Unexpected Vite fixture assets")
    assets = {
        f"{ORIGIN}/": ("text/html", HTML.replace('lang="en"', 'lang="ko"')),
        f"{ORIGIN}/fixture.js": ("text/javascript", files["fixture.js"]),
        f"{ORIGIN}/fixture.css": ("text/css", files["fixture.css"]),
    }
    with sync_playwright() as playwright:
        check_browser(playwright, assets, ORIGIN, sample)


if __name__ == "__main__":
    try:
        main()
    except TransportFailure as error:
        raise SystemExit(f"Assertion failed: {error}") from None
    except Exception:
        raise SystemExit("Assertion failed: organization access transport setup or execution failed") from None
    print("Organization access transport verified")
