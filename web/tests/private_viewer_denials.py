"""Exact HTTP status checks over TLS for the private viewer browser fixture."""

import http.client
import ssl
from urllib.parse import urlsplit


def require(condition, message):
    if not condition:
        raise AssertionError(message)


def check_denials(origins, cert, credential):
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.load_verify_locations(cadata=cert)

    def status(label, origin, expected, *, ws=False, origin_header=None, authenticated=True):
        address = urlsplit(origin)
        headers = {}
        if authenticated:
            headers["Cookie"] = credential
        if origin_header is not None:
            headers["Origin"] = origin_header
        if ws:
            headers.update({
                "Connection": "Upgrade",
                "Upgrade": "websocket",
                "Sec-WebSocket-Version": "13",
                "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
            })
        connection = http.client.HTTPSConnection(
            address.hostname, address.port, context=context, timeout=5,
        )
        try:
            connection.request("GET", "/ws" if ws else "/", headers=headers)
            actual = connection.getresponse().status
            require(actual == expected, f"{label}: expected HTTP {expected}, got {actual}")
        finally:
            connection.close()

    for mode, other in (("direct", "serve"), ("serve", "direct")):
        origin = origins[mode]
        foreign = origins[other]
        status(f"{mode} navigation", origin, 200)
        status(f"{mode} wrong navigation Origin", origin, 403, origin_header=foreign)
        status(f"{mode} wrong WebSocket Origin", origin, 403, ws=True, origin_header=foreign)
        status(f"{mode} missing WebSocket Origin", origin, 403, ws=True)
        status(f"{mode} missing navigation credential", origin, 401, authenticated=False)
        status(f"{mode} missing WebSocket credential", origin, 401, ws=True,
               origin_header=origin, authenticated=False)

    for mode in ("public", "unknown", "non_loopback", "no_operator", "no_password", "no_consent"):
        origin = origins[mode]
        status(f"{mode} navigation", origin, 403)
        status(f"{mode} upgrade", origin, 403, ws=True, origin_header=origin)
