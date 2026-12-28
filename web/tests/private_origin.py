"""Standalone private-origin regression: python3 web/tests/private_origin.py BINARY."""

import base64
import contextlib
import http.client
import json
import os
from pathlib import Path
import secrets
import socket
import ssl
import subprocess
import sys
import tempfile
import time

LOOPBACK = "127.0.0.1"
TIMEOUT = 5
INDEX = b"Rete private-origin fixture"
TRUST_PATH = "/api/management/trust"


def require(condition, message):
    if not condition:
        raise AssertionError(message)


@contextlib.contextmanager
def server(binary, root, env):
    with subprocess.Popen(
        [str(binary)],
        cwd=root,
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    ) as process:
        try:
            yield process
        finally:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=TIMEOUT)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait(timeout=TIMEOUT)


def startup(process, port, label, *, reject=False):
    deadline = time.monotonic() + TIMEOUT
    while time.monotonic() < deadline:
        code = process.poll()
        if code is not None:
            require(reject and code > 0, f"{label}: unexpected exit status {code}")
            return
        try:
            with socket.create_connection((LOOPBACK, port), timeout=0.1):
                require(not reject, f"{label}: server started but must reject configuration")
                return
        except (ConnectionRefusedError, TimeoutError):
            time.sleep(0.02)
    raise AssertionError(f"{label}: startup timed out")


def request(port, host, label, expected, *, tls=True, target="/", headers=()):
    with contextlib.ExitStack() as stack:
        conn = stack.enter_context(
            socket.create_connection((LOOPBACK, port), timeout=TIMEOUT)
        )
        if tls:
            # Each child generates its own self-signed certificate on loopback.
            context = ssl._create_unverified_context()
            conn = stack.enter_context(context.wrap_socket(conn, server_hostname=LOOPBACK))
        wire = [f"GET {target} HTTP/1.1", f"Host: {host}"]
        wire.extend(f"{name}: {value}" for name, value in headers)
        conn.sendall(("\r\n".join(wire) + "\r\n\r\n").encode("ascii"))
        response = stack.enter_context(http.client.HTTPResponse(conn))
        response.begin()
        require(response.status == expected, f"{label}: expected {expected}, got {response.status}")
        body = b"" if expected == 101 else response.read(4097)
        if expected == 403:
            require(response.getheader("Set-Cookie") is None, f"{label}: issued a cookie")
            require(response.getheader("WWW-Authenticate") is None, f"{label}: challenged for auth")
            require(response.getheader("Cache-Control") == "no-store", f"{label}: missing no-store")
            require(not body, f"{label}: rejection body must be empty")
        return response.headers, body


def private_requests(port, host, origin, password):
    basic = base64.b64encode(f"fixture:{password}".encode("ascii")).decode("ascii")
    auth = (("Authorization", f"Basic {basic}"),)
    request(port, host, "HTTPS without credentials", 401)
    headers, body = request(port, host, "HTTPS without Origin", 200, headers=auth)
    require(body == INDEX, "HTTPS: wrong index body")
    cookies = headers.get_all("Set-Cookie", [])
    require(len(cookies) == 1, "HTTPS: expected one session cookie")
    cookie, *attributes = cookies[0].split(";")
    require(cookie.startswith("rete_auth="), "HTTPS: missing session cookie")
    require("Secure" in [item.strip() for item in attributes], "HTTPS: cookie lacks Secure")
    session = (("Cookie", cookie),)

    request(port, host, "trust without credentials", 401, target=TRUST_PATH)
    headers, body = request(port, host, "authenticated trust", 200, target=TRUST_PATH, headers=session)
    require(headers.get("Content-Type") == "application/json", "trust: missing JSON content type")
    require(headers.get("Cache-Control") == "no-store", "trust: missing no-store")
    require(json.loads(body) == {
        "relay_pin": {"source": "configured_fingerprint", "status": "configured"},
        "organization_registration": {
            "pin": {"status": "not_configured", "verified": False},
            "certificate": {"status": "not_configured", "verified": False},
            "registration_allowed": False,
            "block_reason": "verified_organization_trust_required",
            "auto_registration_allowed": False,
        },
    }, "trust: unexpected status payload")

    forwarded = (
        ("Forwarded", f"proto=https;host=\"{host}\""),
        ("X-Forwarded-Proto", "https"),
        ("X-Forwarded-Host", host),
    )
    request(port, host, "plain HTTP with credentials", 403, tls=False, headers=auth)
    request(port, host, "plain HTTP with forwarded HTTPS", 403, tls=False, headers=auth + forwarded)
    request(port, "other.invalid", "wrong Host", 403, headers=auth)
    request(port, "other.invalid", "forwarded Host spoof", 403, headers=auth + forwarded)
    request(port, host, "wrong GET Origin", 403, headers=auth + (("Origin", "https://other.invalid"),))
    request(port, host, "mismatched absolute-form target", 403,
            target="https://other.invalid/", headers=auth)

    upgrade = (
        ("Connection", "Upgrade"),
        ("Upgrade", "websocket"),
        ("Sec-WebSocket-Version", "13"),
        ("Sec-WebSocket-Key", base64.b64encode(secrets.token_bytes(16)).decode("ascii")),
    )
    matching = (("Origin", origin),)
    for label, origins in (
        ("missing WS Origin", ()),
        ("duplicate WS Origin", matching + matching),
        ("different WS Origin", (("Origin", "https://other.invalid"),)),
    ):
        request(port, host, label, 403, target="/ws", headers=upgrade + session + origins)
    request(port, host, "WSS without credentials", 401, target="/ws", headers=upgrade + matching)
    request(port, host, "authenticated WSS upgrade", 101, target="/ws",
            headers=upgrade + session + matching)


def main(binary):
    with tempfile.TemporaryDirectory(prefix="rete-private-origin-") as directory:
        root = Path(directory)
        (root / "index.html").write_bytes(INDEX)
        with socket.socket() as relay, socket.socket() as reservation:
            relay.bind((LOOPBACK, 0))
            reservation.bind((LOOPBACK, 0))
            port = reservation.getsockname()[1]
            relay_port = relay.getsockname()[1]
            reservation.close()

            host = f"{LOOPBACK}:{port}"
            origin = f"https://{host}"
            password = secrets.token_hex(24)
            env = {key: value for key, value in os.environ.items()
                   if not key.upper().startswith("RETE_")}
            env.update(
                RETE_WEB_ROOT=str(root),
                RETE_WEB_LISTEN=host,
                RETE_SERVER=f"{LOOPBACK}:{relay_port}",
                RETE_SERVER_FP="ab" * 32,
            )

            for label, overrides in (
                ("invalid private origin", {
                    "RETE_WEB_PRIVATE_ORIGIN": f"http://{host}",
                    "RETE_WEB_PASSWORD": password,
                }),
                ("private origin without password", {"RETE_WEB_PRIVATE_ORIGIN": origin}),
            ):
                with server(binary, root, env | overrides) as process:
                    startup(process, port, label, reject=True)

            private_env = env | {"RETE_WEB_PRIVATE_ORIGIN": origin, "RETE_WEB_PASSWORD": password}
            with server(binary, root, private_env) as process:
                startup(process, port, "private mode")
                private_requests(port, host, origin, password)

            with server(binary, root, env) as process:
                startup(process, port, "personal mode")
                _, body = request(port, host, "personal HTTP GET", 200, tls=False)
                require(body == INDEX, "personal HTTP GET: wrong index body")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    try:
        main(Path(sys.argv[1]).resolve(strict=True))
    except AssertionError:
        raise
    except Exception as error:
        raise AssertionError(f"fixture error: {type(error).__name__}") from None
