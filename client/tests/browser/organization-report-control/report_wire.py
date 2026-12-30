"""Validate synthetic report-control requests, wire fields and counts."""

import json
import re
from urllib.parse import urlsplit

PATH = "/synthetic/organization/report-control"
ACTION = "x-rete-report-action"
ACTIONS = ("inspect", "suspend", "resume")
FIELDS = [
    "organizationId", "deviceId", "scopeRevision", "generation", "suspended", "revision",
]


def report_response(page, action):
    url = page.url.rstrip("/") + PATH
    return lambda response: (
        response.url == url and response.request.method == "POST"
        and response.request.header_value(ACTION) == action
    )


def track_report_requests(page):
    actions = []

    def record(request):
        action = request.header_value(ACTION)
        if action is not None or urlsplit(request.url).path == PATH:
            actions.append(action)

    page.on("request", record)
    return actions


def request_command(binding, action, revision=None):
    command = {
        "organizationId": binding["organizationId"],
        "deviceId": binding["deviceId"],
        "scopeRevision": binding["scopeRevision"],
    }
    if action != "inspect":
        command["revision"] = revision
    return command


def check_wire(page, response, binding, action, *, revision=None, status=200):
    assert action in ACTIONS, "Report check: unexpected action"
    request = response.request
    endpoint = urlsplit(request.url)
    origin = f"{endpoint.scheme}://{endpoint.netloc}"
    assert endpoint.scheme == "https" and request.url == response.url == origin + PATH, (
        "Report check: unexpected endpoint"
    )
    assert page.url == origin + "/" and request.frame == page.main_frame, (
        "Report check: unexpected frame"
    )
    assert request.frame.url == page.url, "Report check: frame origin differs from page"
    assert request.header_value("origin") == origin, "Report check: request origin"
    assert request.method == "POST", "Report check: unexpected request method"
    assert request.header_value(ACTION) == action, "Report check: action header"
    assert request.header_value("content-type") == "application/json", (
        "Report check: request media type"
    )
    command = request_command(binding, action, revision)
    assert request.post_data == json.dumps(command, separators=(",", ":")), (
        "Report check: noncanonical request body"
    )
    assert response.status == status, "Report check: unexpected response status"
    assert response.header_value("cache-control") == "no-store", "Report check: cacheable response"
    assert response.header_value("content-type") == "application/json", (
        "Report check: response media type"
    )


def parse_observation(response, binding, *, suspended, generation=None, previous=None):
    payload = response.json()
    assert isinstance(payload, dict) and list(payload.keys()) == FIELDS, (
        "Report check: observation fields"
    )
    organization_id = payload["organizationId"]
    device_id = payload["deviceId"]
    scope_revision = payload["scopeRevision"]
    observed_generation = payload["generation"]
    observed_suspended = payload["suspended"]
    revision = payload["revision"]
    assert organization_id == binding["organizationId"], "Report check: observation organization"
    assert device_id == binding["deviceId"], "Report check: observation device"
    assert scope_revision == binding["scopeRevision"], "Report check: observation scope"
    assert isinstance(scope_revision, str) and re.fullmatch(r"[0-9a-f]{32}", scope_revision), (
        "Report check: invalid scope revision"
    )
    assert type(observed_generation) is int and 0 < observed_generation <= 2**53 - 1, (
        "Report check: invalid generation"
    )
    if generation is not None:
        assert observed_generation == generation, "Report check: generation changed"
    assert type(observed_suspended) is bool and observed_suspended is suspended, (
        "Report check: unexpected suspended state"
    )
    assert isinstance(revision, str) and re.fullmatch(r"[0-9a-f]{64}", revision), (
        "Report check: invalid revision"
    )
    if previous is not None:
        assert observed_generation == previous["generation"], (
            "Report check: generation changed on write"
        )
        assert revision != previous["revision"], "Report check: revision did not advance"
    return payload
