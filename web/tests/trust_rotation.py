"""Organization trust rotation: python3 -B web/tests/trust_rotation.py BINARY."""

import json
from pathlib import Path
import secrets
import socket
import sys
import tempfile

from private_origin import INDEX, LOOPBACK, TRUST_PATH, request, require, server, startup
from trust_isolation import PUBLIC_KEY, RELAY_FINGERPRINT, check_trust, encoded, snapshot

# RFC 8032, section 7.1, test vector 2 public key.
ROTATED_PUBLIC_KEY = bytes.fromhex(
    "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c"
)
EXPLICIT_FINGERPRINT = "cd" * 32


def mount_public_key(path, public_key):
    path.write_text(
        json.dumps({"org_id": encoded(bytes(range(16))), "public_key": encoded(public_key)}),
        encoding="ascii",
    )


def check_explicit_trust(port, host, label, headers):
    request(port, host, f"{label}: unauthenticated", 401, target=TRUST_PATH)
    response_headers, body = request(
        port, host, label, 200, target=TRUST_PATH, headers=headers
    )
    require(response_headers.get("Cache-Control") == "no-store", f"{label}: missing no-store")
    require(
        response_headers.get("Content-Type") == "application/json", f"{label}: missing JSON"
    )
    require(
        json.loads(body) == {
            "relay_pin": {"source": "configured_fingerprint", "status": "configured"},
            "organization_registration": {
                "pin": {"status": "configured", "verified": False},
                "certificate": {"status": "not_configured", "verified": False},
                "registration_allowed": False,
                "block_reason": "verified_organization_trust_required",
                "auto_registration_allowed": False,
            },
        },
        f"{label}: unexpected trust response",
    )


def check_restart(binary, root, label, env, relay_file, relay_before, org_file):
    org_before = snapshot(org_file)
    with socket.socket() as reservation:
        reservation.bind((LOOPBACK, 0))
        port = reservation.getsockname()[1]
    host = f"{LOOPBACK}:{port}"
    origin = f"https://{host}"
    password = env["RETE_WEB_PASSWORD"]
    authorization = encoded(f"fixture:{password}".encode("ascii"))
    headers = (("Authorization", f"Basic {authorization}"), ("Origin", origin))
    try:
        with server(binary, root, env | {
            "RETE_WEB_LISTEN": host,
            "RETE_WEB_PRIVATE_ORIGIN": origin,
        }) as process:
            startup(process, port, label)
            _, body = request(port, host, f"{label}: matching HTTPS origin", 200, headers=headers)
            require(body == INDEX, f"{label}: wrong index body")
            if "RETE_SERVER_FP" in env:
                check_explicit_trust(port, host, label, headers)
            else:
                pin_status = "configured" if "RETE_WEB_ORG_TRUST" in env else "not_configured"
                check_trust(port, host, label, password, "previously_stored", pin_status)
    finally:
        require(snapshot(relay_file) == relay_before, f"{label}: relay trust file changed")
        require(snapshot(org_file) == org_before, f"{label}: organization trust file changed")


def run_rotation(binary, root, relay_address):
    web_root = root / "www"
    web_root.mkdir()
    (web_root / "index.html").write_bytes(INDEX)
    relay_file = root / "server-trust.txt"
    org_file = root / "organization-trust.json"
    relay_file.write_text(f"{relay_address} {RELAY_FINGERPRINT}\n", encoding="ascii")
    relay_before = snapshot(relay_file)
    env = {
        "HOME": str(root),
        "TMPDIR": str(root),
        "RETE_WEB_ROOT": str(web_root),
        "RETE_WEB_PASSWORD": secrets.token_hex(24),
        "RETE_SERVER": relay_address,
        "RETE_SERVER_TRUST": str(relay_file),
    }
    mounted = env | {"RETE_WEB_ORG_TRUST": str(org_file)}
    for label, public_key in (
        ("original organization key", PUBLIC_KEY),
        ("rotated organization key", ROTATED_PUBLIC_KEY),
    ):
        mount_public_key(org_file, public_key)
        check_restart(binary, root, label, mounted, relay_file, relay_before, org_file)

    org_file.unlink()
    check_restart(binary, root, "organization mount removed", env, relay_file, relay_before, org_file)

    mount_public_key(org_file, ROTATED_PUBLIC_KEY)
    explicit = mounted | {
        "RETE_SERVER_FP": EXPLICIT_FINGERPRINT,
        "RETE_SERVER_TRUST": str(org_file),
    }
    check_restart(
        binary, root, "explicit fingerprint with ignored relay alias",
        explicit, relay_file, relay_before, org_file,
    )


def main(binary):
    with tempfile.TemporaryDirectory(prefix="rete-trust-rotation-") as directory:
        with socket.socket() as relay:
            relay.bind((LOOPBACK, 0))
            run_rotation(binary, Path(directory), f"{LOOPBACK}:{relay.getsockname()[1]}")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    try:
        main(Path(sys.argv[1]).resolve(strict=True))
    except AssertionError:
        raise
    except Exception as error:
        raise AssertionError(f"fixture error: {type(error).__name__}") from None
