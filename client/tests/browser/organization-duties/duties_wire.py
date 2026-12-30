"""Validate synthetic duty wire requests and responses."""

import json
import re
import time
from urllib.parse import urlsplit

DUTY_PATH = "/synthetic/organization/duties"
TEAM_PATH = "/synthetic/organization/teams"
DEVICE_PATH = "/synthetic/organization/devices"
SESSION_PATH = "/synthetic/organization/session"
SESSION_COOKIE = "__Host-rete-session"
LAUNCH_COOKIE = "__Secure-rete-launch"
DUTY_FIELDS = [
    "organizationId", "principalId", "scopeRevision", "duty", "directorySyncedAt",
]
SEATS = {
    "roster": {
        "principalId": "roster-admin",
        "label": "합성 부서 관리자",
        "role": "부서 관리자",
    },
    "devices": {
        "principalId": "device-reader",
        "label": "합성 기기 담당자",
        "role": "기기 조회 담당자",
    },
}
REVISIONS = re.compile(r"[0-9a-f]{32}")


def origin_for(page):
    parts = urlsplit(page.url)
    if parts.scheme != "https" or not re.fullmatch(r"127\.0\.0\.1:[1-9][0-9]{0,4}", parts.netloc):
        raise AssertionError("Duties check: unexpected workspace origin")
    return f"{parts.scheme}://{parts.netloc}"


def strict_json(response):
    try:
        text = response.body().decode("utf-8")

        def unique(pairs):
            result = {}
            for key, value in pairs:
                if key in result:
                    raise ValueError
                result[key] = value
            return result

        payload = json.loads(text, object_pairs_hook=unique)
    except Exception:
        raise AssertionError("Duties check: invalid JSON response") from None
    if not isinstance(payload, dict):
        raise AssertionError("Duties check: JSON response is not an object")
    return payload, text


def check_json_response(response):
    assert response.status == 200, "Duties check: request was rejected"
    assert response.header_value("content-type") == "application/json", (
        "Duties check: unexpected response media type"
    )
    assert response.header_value("cache-control") == "no-store", (
        "Duties check: response is cacheable"
    )
    assert response.header_value("set-cookie") is None, (
        "Duties check: response mutated cookies"
    )


def check_session_cookie(request, session):
    cookie = request.header_value("cookie") or ""
    pairs = [item.strip() for item in cookie.split(";") if item.strip()]
    expected = f"{SESSION_COOKIE}={session['value']}"
    assert expected in pairs and len(pairs) == 1, "Duties check: unexpected request cookie"
    assert LAUNCH_COOKIE not in cookie, "Duties check: launch cookie was sent"


def check_duties_request(page, request, revision, session):
    origin = origin_for(page)
    assert request.method == "POST", "Duties check: duty request method"
    assert request.url == origin + DUTY_PATH and not urlsplit(request.url).query, (
        "Duties check: duty request route"
    )
    assert request.post_data is None, "Duties check: duty request carried a body"
    assert request.header_value("x-rete-workspace-action") == "duties", (
        "Duties check: duty action header"
    )
    assert request.header_value("x-rete-session-revision") == revision, (
        "Duties check: duty revision header"
    )
    assert isinstance(revision, str) and REVISIONS.fullmatch(revision), (
        "Duties check: invalid revision"
    )
    assert request.header_value("origin") == origin, "Duties check: duty origin"
    assert request.header_value("content-type") is None, (
        "Duties check: duty request media type"
    )
    headers = {str(key).lower(): str(value) for key, value in request.headers.items()}
    for name in ("x-rete-workspace-action", "x-rete-session-revision"):
        headers[name] = request.header_value(name)
    custom = {key: value for key, value in headers.items() if key.startswith("x-rete-")}
    assert set(custom) == {"x-rete-workspace-action", "x-rete-session-revision"}, (
        "Duties check: unexpected duty authority headers"
    )
    assert request.frame == page.main_frame, "Duties check: duty request frame"
    check_session_cookie(request, session)


def check_duties_response(page, response, revision, session, duty):
    check_json_response(response)
    request = response.request
    check_duties_request(page, request, revision, session)
    origin = origin_for(page)
    assert response.url == request.url == origin + DUTY_PATH, (
        "Duties check: duty response route"
    )
    payload, text = strict_json(response)
    assert list(payload) == DUTY_FIELDS, "Duties check: duty response fields"
    seat = SEATS[duty]
    assert payload["organizationId"] == "synthetic-org", "Duties check: duty organization"
    assert payload["principalId"] == seat["principalId"], "Duties check: duty principal"
    assert payload["scopeRevision"] == revision, "Duties check: duty scope revision"
    assert payload["duty"] == duty, "Duties check: duty profile"
    synced = payload["directorySyncedAt"]
    assert type(synced) is int and synced > 0, "Duties check: duty directory time"
    now = int(time.time() * 1000)
    assert synced <= now, "Duties check: duty directory time is in the future"
    assert now - synced <= 300_000, "Duties check: duty directory time is stale"
    assert session["value"] not in text, "Duties check: duty response exposed a secret"
