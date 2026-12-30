"""Bridge the synthetic browser route to a single Node fixture over pipes."""

import json
import os
import select
import subprocess
from contextlib import contextmanager
from time import monotonic

from check_organization_access import BUNDLE, CLIENT, HTML

ORIGIN = "http://rete-team-receipt.invalid"
TEAM_URL = f"{ORIGIN}/synthetic/organization/teams"
DIALOGUE = CLIENT.parent / "integration/management/organization/teams/browser-dialogue.mjs"
MAX_COMMAND = 2048
MAX_RESPONSE = 16384


@contextmanager
def dialogue():
    with subprocess.Popen(
        ["node", str(DIALOGUE)], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL, bufsize=0,
    ) as child:
        def exchange(message):
            payload = json.dumps(message, separators=(",", ":")).encode("ascii") + b"\n"
            if len(payload) > MAX_COMMAND:
                raise AssertionError("Synthetic team command too large")
            written = child.stdin.write(payload)
            if written != len(payload):
                raise AssertionError("Incomplete synthetic team command write")
            deadline = monotonic() + 10
            reply = bytearray()
            while not reply.endswith(b"\n"):
                remaining = deadline - monotonic()
                if remaining <= 0 or not select.select([child.stdout], [], [], remaining)[0]:
                    raise AssertionError("Synthetic team dialogue timed out")
                chunk = os.read(child.stdout.fileno(), MAX_RESPONSE)
                if not chunk or len(reply) + len(chunk) > MAX_RESPONSE:
                    raise AssertionError("Invalid synthetic team response length")
                reply.extend(chunk)
            try:
                return json.loads(reply)
            except ValueError:
                raise AssertionError("Invalid synthetic team response") from None

        try:
            yield exchange
        finally:
            child.stdin.close()
            try:
                status = child.wait(timeout=10)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait(timeout=5)
                raise AssertionError("Synthetic team dialogue failed to stop") from None
            if status != 0:
                raise AssertionError("Synthetic team dialogue failed")


def assets():
    try:
        bundle = subprocess.run(
            ["node", "--input-type=module", "-e",
             BUNDLE.replace("organization-access.js", "organization-team-transport.js")],
            cwd=CLIENT, capture_output=True, text=True, check=True, timeout=60,
        )
        files = json.loads(bundle.stdout)
    except (subprocess.SubprocessError, ValueError):
        raise AssertionError("Synthetic team bundle failed") from None
    assert set(files) == {"fixture.js", "fixture.css"}, "Unexpected fixture assets"
    return {
        f"{ORIGIN}/": ("text/html", HTML),
        f"{ORIGIN}/fixture.js": ("text/javascript", files["fixture.js"]),
        f"{ORIGIN}/fixture.css": ("text/css", files["fixture.css"]),
    }


def install_routes(context, resources, exchange, events, blocked):
    def serve(route):
        request = route.request
        resource = resources.get(request.url)
        if request.method == "GET" and resource:
            mime, body = resource
            route.fulfill(content_type=f"{mime}; charset=utf-8", body=body)
            return
        message = None
        if request.url == TEAM_URL and request.method == "GET" and request.post_data is None:
            message = {"op": "read"}
        if request.url == TEAM_URL and request.method == "POST":
            body = request.post_data_buffer or b""
            if len(body) <= MAX_COMMAND // 2:
                try:
                    message = {"op": "change", "command": json.loads(body)}
                except ValueError:
                    pass
        if message is None:
            blocked.append(request.resource_type)
            route.abort()
            return
        response = exchange(message)
        status = response["status"]
        events.append((message["op"], status))
        route.fulfill(status=status, json=response.get("body", {}))

    def reject_socket(socket):
        blocked.append("websocket")
        socket.close()

    context.route("**/*", serve)
    context.route_web_socket("**/*", reject_socket)
