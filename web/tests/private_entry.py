"""Loopback HTTPS and QR decode: python3 web/tests/private_entry.py BINARY.

Requires Python cv2 and numpy.
"""

import base64
import json
import os
from pathlib import Path
import secrets
import socket
import sys
import tempfile

from private_origin import INDEX, LOOPBACK, request, require, server, startup

ENTRY = "/api/management/private-entry"


def decode(body, origin):
    import cv2
    import numpy as np

    payload = json.loads(body)
    require(set(payload) == {"origin", "rows"}, "unexpected JSON keys")
    require(payload["origin"] == origin, "incorrect configured origin")
    rows = payload["rows"]
    require(isinstance(rows, list) and len(rows) >= 21, "missing QR rows")
    require(
        all(isinstance(row, str) and len(row) == len(rows) and set(row) <= {"0", "1"}
            for row in rows),
        "QR rows must be square binary strings",
    )
    require(rows[0].startswith("1111111"), "wrong polarity or embedded quiet zone")
    pixels = np.array([[0 if bit == "1" else 255 for bit in row] for row in rows],
                      dtype=np.uint8)
    pixels = np.pad(pixels, 4, constant_values=255).repeat(8, axis=0).repeat(8, axis=1)
    decoded, _, _ = cv2.QRCodeDetector().detectAndDecode(pixels)
    require(decoded == origin, "QR does not decode to the exact configured origin")


def check(port, host, label, expected, **options):
    headers, body = request(port, host, label, expected, target=ENTRY, **options)
    require(headers.get("Cache-Control") == "no-store", f"{label}: missing no-store")
    if expected == 404:
        require(not body, f"{label}: disabled response has a body")
        require(headers.get("Set-Cookie") is None, f"{label}: issued a cookie")
    return headers, body


def enabled(port, host, origin, auth):
    check(port, host, "no credentials", 401)
    check(port, host, "forged cookie", 401, headers=(("Cookie", "rete_auth=forged"),))
    headers, body = check(port, host, "Basic auth", 200, headers=auth)
    require(headers.get("Content-Type") == "application/json", "missing JSON content type")
    decode(body, origin)

    cookie = headers["Set-Cookie"].split(";", 1)[0]
    _, session_body = check(port, host, "session cookie", 200,
                            headers=(("Cookie", cookie), ("Origin", origin)))
    require(session_body == body, "cookie and Basic payloads differ")

    forwarded = (
        ("Forwarded", f'proto=https;host="{host}"'),
        ("X-Forwarded-Proto", "https"),
        ("X-Forwarded-Host", host),
    )
    check(port, host, "forwarded HTTPS over cleartext", 403, tls=False,
          headers=auth + forwarded)
    check(port, "other.invalid", "forwarded Host mismatch", 403, headers=auth + forwarded)
    check(port, host, "duplicate Host", 403, headers=auth + (("Host", host),))
    check(port, host, "different Origin", 403,
          headers=auth + (("Origin", "https://other.invalid"),))


def main(binary):
    with tempfile.TemporaryDirectory(prefix="rete-private-entry-") as directory:
        root = Path(directory)
        (root / "index.html").write_bytes(INDEX)
        with socket.socket() as relay, socket.socket() as reservation:
            relay.bind((LOOPBACK, 0))
            reservation.bind((LOOPBACK, 0))
            port = reservation.getsockname()[1]
            reservation.close()
            host = f"{LOOPBACK}:{port}"
            origin = f"https://{host}"
            password = secrets.token_hex(24)
            basic = base64.b64encode(f"fixture:{password}".encode("ascii")).decode("ascii")
            auth = (("Authorization", f"Basic {basic}"),)
            env = {key: value for key, value in os.environ.items()
                   if not key.upper().startswith("RETE_")}
            env.update(
                RETE_WEB_ROOT=str(root),
                RETE_WEB_LISTEN=host,
                RETE_SERVER=f"{LOOPBACK}:{relay.getsockname()[1]}",
                RETE_SERVER_FP="ab" * 32,
            )
            secured = env | {"RETE_WEB_PASSWORD": password}
            private = secured | {"RETE_WEB_PRIVATE_ORIGIN": origin}
            with server(binary, root, private) as process:
                startup(process, port, "private entry enabled")
                enabled(port, host, origin, auth)

            for label, config in (("auth enabled", secured), ("auth disabled", env)):
                with server(binary, root, config) as process:
                    startup(process, port, label)
                    check(port, host, f"{label}, no gate", 404, headers=auth)
                    check(port, host, f"{label}, no gate or credentials", 404)


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    main(Path(sys.argv[1]).resolve(strict=True))
