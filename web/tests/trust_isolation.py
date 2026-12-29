"""Trust isolation regression: python3 -B web/tests/trust_isolation.py BINARY."""

import base64
import json
from pathlib import Path
import secrets
import socket
import sys
import tempfile

from private_origin import INDEX, LOOPBACK, TRUST_PATH, request, require, server, startup

# RFC 8032, section 7.1, test vector 1 public key.
PUBLIC_KEY = bytes.fromhex(
    "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a"
)
RELAY_FINGERPRINT = "ab" * 32


def encoded(value):
    return base64.b64encode(value).decode("ascii")


def snapshot(path):
    try:
        stat = path.lstat()
    except FileNotFoundError:
        return None
    return stat.st_ino, stat.st_mode, stat.st_mtime_ns, stat.st_ctime_ns, path.read_bytes()


def check_trust(port, host, label, password, relay_status, pin_status):
    request(port, host, f"{label}: unauthenticated", 401, target=TRUST_PATH)
    authorization = f"Basic {encoded(f'fixture:{password}'.encode('ascii'))}"
    headers, body = request(
        port,
        host,
        f"{label}: authenticated",
        200,
        target=TRUST_PATH,
        headers=(("Authorization", authorization),),
    )
    require(headers.get("Cache-Control") == "no-store", f"{label}: missing no-store")
    require(headers.get("Content-Type") == "application/json", f"{label}: missing JSON")
    expected = {
        "relay_pin": {"source": "trust_on_first_use", "status": relay_status},
        "organization_registration": {
            "pin": {"status": pin_status, "verified": False},
            "certificate": {"status": "not_configured", "verified": False},
            "registration_allowed": False,
            "block_reason": "verified_organization_trust_required",
            "auto_registration_allowed": False,
        },
    }
    require(
        json.dumps(json.loads(body), sort_keys=True) == json.dumps(expected, sort_keys=True),
        f"{label}: unexpected trust response",
    )


def run_case(binary, root, relay_case, public_pin):
    root.mkdir()
    web_root = root / "www"
    web_root.mkdir()
    (web_root / "index.html").write_bytes(INDEX)
    relay_file = root / "server-trust.txt"
    org_file = root / "organization-trust.json"
    password = secrets.token_hex(24)
    pin_status = "configured" if public_pin else "not_configured"
    label = f"relay={relay_case}, organization pin={pin_status}"

    with socket.socket() as relay, socket.socket() as reservation:
        relay.bind((LOOPBACK, 0))
        reservation.bind((LOOPBACK, 0))
        port = reservation.getsockname()[1]
        host = f"{LOOPBACK}:{port}"
        relay_address = f"{LOOPBACK}:{relay.getsockname()[1]}"
        if relay_case != "absent":
            saved_address = relay_address if relay_case == "same" else host
            relay_file.write_text(f"{saved_address} {RELAY_FINGERPRINT}\n", encoding="ascii")

        env = {
            "HOME": str(root),
            "TMPDIR": str(root),
            "RETE_WEB_ROOT": str(web_root),
            "RETE_WEB_LISTEN": host,
            "RETE_WEB_PRIVATE_ORIGIN": f"https://{host}",
            "RETE_WEB_PASSWORD": password,
            "RETE_SERVER": relay_address,
            "RETE_SERVER_TRUST": str(relay_file),
        }
        if public_pin:
            public_config = {
                "org_id": encoded(bytes(range(16))),
                "public_key": encoded(PUBLIC_KEY),
            }
            org_file.write_text(json.dumps(public_config), encoding="ascii")
            env["RETE_WEB_ORG_TRUST"] = str(org_file)

        before = snapshot(relay_file), snapshot(org_file)
        relay_status = "previously_stored" if relay_case == "same" else "not_observed"
        reservation.close()
        try:
            with server(binary, root, env) as process:
                startup(process, port, label)
                check_trust(port, host, label, password, relay_status, pin_status)
        finally:
            require(
                (snapshot(relay_file), snapshot(org_file)) == before,
                f"{label}: trust files changed",
            )


def main(binary):
    with tempfile.TemporaryDirectory(prefix="rete-trust-isolation-") as directory:
        root = Path(directory)
        for relay_case in ("absent", "other", "same"):
            for public_pin in (False, True):
                run_case(binary, root / f"{relay_case}-{public_pin}", relay_case, public_pin)


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    try:
        main(Path(sys.argv[1]).resolve(strict=True))
    except AssertionError:
        raise
    except Exception as error:
        raise AssertionError(f"fixture error: {type(error).__name__}") from None
