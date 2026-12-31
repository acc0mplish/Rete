"""Validate recorded synthetic duty request routes and authority headers."""

import json
import re

from duties_wire import (
    DEVICE_PATH, DUTY_PATH, LAUNCH_COOKIE, SEATS, SESSION_COOKIE, SESSION_PATH, TEAM_PATH,
)

ASSETS = {"/", "/fixture.js", "/fixture.css"}
COMMON_ROUTES = ASSETS | {SESSION_PATH, DUTY_PATH}
PANEL_ROUTES = {"roster": TEAM_PATH, "devices": DEVICE_PATH}
REVISION = re.compile(r"[0-9a-f]{32}")


def _check_session(entry, custom):
    assert entry["method"] == "POST", "Duties check: session method"
    action = entry["headers"].get("x-rete-workspace-action")
    assert action in ("current", "login", "logout"), "Duties check: session action"
    assert set(custom) <= {"x-rete-workspace-action", "x-rete-session-revision"}, (
        "Duties check: session authority header"
    )
    revision = entry["headers"].get("x-rete-session-revision")
    if action == "logout":
        assert isinstance(revision, str) and REVISION.fullmatch(revision), (
            "Duties check: logout revision"
        )
    else:
        assert revision is None, "Duties check: unexpected session revision"
    assert entry["post_data"] is None, "Duties check: session body"


def _check_duty(entry, custom):
    assert entry["method"] == "POST", "Duties check: duty method"
    assert set(custom) == {"x-rete-workspace-action", "x-rete-session-revision"}, (
        "Duties check: duty authority header"
    )
    assert entry["headers"].get("x-rete-workspace-action") == "duties", (
        "Duties check: duty action"
    )
    revision = entry["headers"].get("x-rete-session-revision")
    assert isinstance(revision, str) and REVISION.fullmatch(revision), (
        "Duties check: duty revision"
    )
    assert entry["post_data"] is None, "Duties check: duty body"
    assert entry["content_type"] is None, "Duties check: duty content type"
    cookie = entry["cookie"] or ""
    assert f"{SESSION_COOKIE}=" in cookie and LAUNCH_COOKIE not in cookie, (
        "Duties check: duty cookies"
    )
    assert entry["origin"], "Duties check: duty origin"


def _check_team(entry, custom, duty):
    assert duty == "roster", "Duties check: unexpected team route"
    assert set(custom) == {"x-rete-team-action"}, "Duties check: team authority header"
    assert entry["method"] in ("GET", "POST"), "Duties check: team method"
    if entry["method"] == "GET":
        assert entry["headers"].get("x-rete-team-action") == "read", "Duties check: team action"
        assert entry["post_data"] is None, "Duties check: team load body"
        assert entry["content_type"] is None, "Duties check: team load media type"
    else:
        assert entry["headers"].get("x-rete-team-action") == "change", (
            "Duties check: team change action"
        )
        assert entry["content_type"] == "application/json", "Duties check: team change media type"
        try:
            command = json.loads(entry["post_data"])
        except Exception:
            raise AssertionError("Duties check: team change body") from None
        assert isinstance(command, dict) and "duty" not in command, (
            "Duties check: team change fields"
        )
        assert command.get("organizationId") == "synthetic-org", "Duties check: team organization"
        assert command.get("principalId") == SEATS["roster"]["principalId"], (
            "Duties check: team principal"
        )
    cookie = entry["cookie"] or ""
    assert f"{SESSION_COOKIE}=" in cookie and LAUNCH_COOKIE not in cookie, (
        "Duties check: team cookies"
    )


def _check_device(entry, custom, duty):
    assert duty == "devices", "Duties check: unexpected device route"
    assert entry["method"] == "POST", "Duties check: device method"
    assert set(custom) == {"x-rete-device-action"}, "Duties check: device authority header"
    assert entry["headers"].get("x-rete-device-action") == "review", (
        "Duties check: device action"
    )
    assert entry["content_type"] == "application/json", "Duties check: device media type"
    try:
        command = json.loads(entry["post_data"])
    except Exception:
        raise AssertionError("Duties check: device body") from None
    assert isinstance(command, dict), "Duties check: device body type"
    action = command.get("action")
    assert action in ("list", "detail"), "Duties check: device action body"
    expected = {"list": {"action", "query"}, "detail": {"action", "id"}}[action]
    assert set(command) == expected, "Duties check: device body fields"
    cookie = entry["cookie"] or ""
    assert f"{SESSION_COOKIE}=" in cookie and LAUNCH_COOKIE not in cookie, (
        "Duties check: device cookies"
    )


def assert_routes(entries, duty):
    allowed = COMMON_ROUTES | {PANEL_ROUTES[duty]}
    for entry in entries:
        assert entry["path"] in allowed, "Duties check: unexpected request route"
        assert not entry["query"], "Duties check: request carried a query"
        custom = {key: value for key, value in entry["headers"].items()
                  if key.startswith("x-rete-")}
        if entry["path"] == SESSION_PATH:
            _check_session(entry, custom)
        elif entry["path"] == DUTY_PATH:
            _check_duty(entry, custom)
        elif entry["path"] == TEAM_PATH:
            _check_team(entry, custom, duty)
        elif entry["path"] == DEVICE_PATH:
            _check_device(entry, custom, duty)
        else:
            assert entry["method"] in ("GET", "HEAD"), "Duties check: asset method"
            assert entry["post_data"] is None, "Duties check: asset body"
            assert not custom, "Duties check: asset authority header"
