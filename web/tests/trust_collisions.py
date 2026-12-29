#!/usr/bin/env python3
"""Trust collision regression: python3 -B web/tests/trust_collisions.py BINARY."""

import json
import os
from pathlib import Path
import re
import socket
import subprocess
import sys
import tempfile

from private_origin import INDEX, LOOPBACK, TIMEOUT, require
from trust_isolation import PUBLIC_KEY, encoded, snapshot

ORG = "RETE_WEB_ORG_TRUST"
RELAY = "RETE_SERVER_TRUST"
IDENTITY = "RETE_WEB_IDENTITY"
CERT = "RETE_WEB_CERT"
KEY = "RETE_WEB_KEY"


def run_case(binary, root, label, org_path, expected, outputs, aliases=()):
    root.mkdir()
    web_root = root / "www"
    web_root.mkdir()
    (web_root / "index.html").write_bytes(INDEX)
    organization = root / org_path
    organization.parent.mkdir(exist_ok=True)
    public_config = {
        "org_id": encoded(bytes(range(16))),
        "public_key": encoded(PUBLIC_KEY),
    }
    organization.write_text(json.dumps(public_config), encoding="ascii")
    for kind, alias in aliases:
        destination = root / alias
        if kind == "hard":
            destination.hardlink_to(organization)
        elif kind == "parent":
            destination.symlink_to(organization.parent, target_is_directory=True)
        else:
            destination.symlink_to(organization)

    before = snapshot(organization)
    entries = set(root.rglob("*"))
    with socket.socket() as relay:
        relay.bind((LOOPBACK, 0))
        env = {
            "HOME": str(root),
            "TMPDIR": str(root),
            "RETE_WEB_ROOT": str(web_root),
            "RETE_WEB_LISTEN": f"{LOOPBACK}:0",
            "RETE_SERVER": f"{LOOPBACK}:{relay.getsockname()[1]}",
            ORG: org_path,
            **outputs,
        }
        try:
            result = subprocess.run(
                [str(binary)], cwd=root, env=env, stdin=subprocess.DEVNULL,
                capture_output=True, timeout=TIMEOUT, check=False,
            )
        except subprocess.TimeoutExpired:
            raise AssertionError(f"{label}: startup did not reject promptly") from None
        finally:
            require(snapshot(organization) == before, f"{label}: organization file changed")
            require(set(root.rglob("*")) == entries, f"{label}: fixture entries changed")

    require(result.returncode == 1, f"{label}: expected startup error, got {result.returncode}")
    diagnostic = result.stdout + b"\n" + result.stderr
    require(
        any(set(re.findall(rb"\bRETE_[A-Z_]+\b", line)) == {ORG.encode(), expected.encode()}
            for line in result.stderr.splitlines()),
        f"{label}: missing the organization and conflicting setting names",
    )
    sensitive = {str(root), *org_path.split("/"), *public_config.values()}
    for path in outputs.values():
        sensitive.add(path)
        sensitive.update(part for part in Path(path).parts if part not in {".", ".."})
    require(
        all(value.encode() not in diagnostic for value in sensitive),
        f"{label}: startup diagnostic leaked fixture data",
    )


def main(binary):
    org = "org-fixture.json"
    certificate = "tls-fixture/missing-cert.pem"
    private_key = "tls-fixture/missing-key.pem"
    cases = [
        ("same path", org, RELAY, {RELAY: org}, ()),
        ("relative alias", org, RELAY, {RELAY: f"./www/../{org}"}, ()),
        ("symlink", org, RELAY, {RELAY: "relay-alias.txt"}, (("file", "relay-alias.txt"),)),
        ("parent symlink", f"org-fixture/{org}", RELAY, {RELAY: f"parent-alias/{org}"},
         (("parent", "parent-alias"),)),
        ("missing parent", org, IDENTITY, {IDENTITY: f"missing-directory/../{org}"}, ()),
        ("identity", org, IDENTITY, {IDENTITY: org}, ()),
        ("default relay", "tls-fixture/server-trust.txt", RELAY,
         {CERT: certificate, KEY: private_key}, ()),
        ("default identity", "tls-fixture/controller-key.txt", IDENTITY,
         {CERT: certificate, KEY: private_key}, ()),
        ("certificate with missing key", org, CERT, {CERT: org, KEY: private_key}, ()),
        ("key with missing certificate", org, KEY, {CERT: certificate, KEY: org}, ()),
    ]
    if os.name == "posix":
        cases.append(
            ("hard link", org, RELAY, {RELAY: "relay-hardlink.txt"}, (("hard", "relay-hardlink.txt"),))
        )

    with tempfile.TemporaryDirectory(prefix="rete-trust-collisions-") as directory:
        for index, case in enumerate(cases):
            run_case(binary, Path(directory) / str(index), *case)


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    try:
        main(Path(sys.argv[1]).resolve(strict=True))
    except AssertionError:
        raise
    except Exception as error:
        raise AssertionError(f"fixture error: {type(error).__name__}") from None
