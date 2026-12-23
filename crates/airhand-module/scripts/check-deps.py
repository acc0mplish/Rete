#!/usr/bin/env python3
"""Check the airhand-module dependency allowlist.

The pure core must have no IO or cryptography dependencies. The allowlist is
empty: airhand-module currently has no direct dependencies at all. Adding one
requires an explicit change to ALLOWED_DIRECT here and review on M0-01.

Run from anywhere:
    python3 crates/airhand-module/scripts/check-deps.py
"""

import json
import subprocess
import sys
from pathlib import Path

PACKAGE = "airhand-module"

# Dependency allowlist for the pure core. Empty: neither normal, build nor dev
# dependencies may be added without updating this allowlist.
ALLOWED_DIRECT: frozenset[str] = frozenset()

# Defensive net in case the allowlist is ever widened: IO and cryptography
# crates that must never appear anywhere in airhand-module's dependency graph.
FORBIDDEN = (
    "tokio",
    "quinn",
    "rustls",
    "ring",
    "snow",
    "spake2",
    "sha2",
    "curve25519-dalek",
    "rcgen",
    "reqwest",
    "hyper",
    "axum",
    "tungstenite",
    "ed25519",
    "x25519",
    "aes",
    "chacha20poly1305",
    "hmac",
    "hkdf",
    "serde_json",
    "serde_cbor",
    "minicbor",
    "if-addrs",
    "socket2",
    "libc",
)


def metadata(root: Path, *extra: str) -> dict:
    result = subprocess.run(
        ["cargo", "metadata", "--format-version", "1", *extra],
        cwd=root,
        check=True,
        capture_output=True,
        text=True,
    )
    return json.loads(result.stdout)


def main() -> int:
    root = Path(__file__).resolve().parents[3]

    no_deps = metadata(root, "--no-deps")
    pkg = next((p for p in no_deps["packages"] if p["name"] == PACKAGE), None)
    if pkg is None:
        print(f"FAIL: package {PACKAGE} not found in workspace", file=sys.stderr)
        return 1

    direct = sorted({dep["name"] for dep in pkg["dependencies"]})
    unallowed = sorted(set(direct) - ALLOWED_DIRECT)
    if unallowed:
        print(f"FAIL: direct dependencies outside allowlist: {', '.join(unallowed)}")
        return 1

    full = metadata(root)
    packages = {p["id"]: p for p in full["packages"]}
    nodes = {n["id"]: n for n in full["resolve"]["nodes"]}
    root_id = pkg["id"]
    seen = set()
    stack = [root_id]
    while stack:
        node_id = stack.pop()
        if node_id in seen:
            continue
        seen.add(node_id)
        for dep in nodes[node_id]["deps"]:
            stack.append(dep["pkg"])

    closure = sorted({packages[node_id]["name"] for node_id in seen})
    unexpected = [name for name in closure if name != PACKAGE and name not in ALLOWED_DIRECT]
    if unexpected:
        print(f"FAIL: transitive dependencies outside allowlist: {', '.join(unexpected)}")
        return 1

    io_crypto = sorted(
        name
        for name in closure
        if any(bad in name.lower() for bad in FORBIDDEN)
    )
    if io_crypto:
        print(f"FAIL: IO/crypto dependencies present: {', '.join(io_crypto)}")
        return 1

    print(f"{PACKAGE} dependency allowlist check")
    print(f"allowlist: {'(empty)' if not ALLOWED_DIRECT else ', '.join(sorted(ALLOWED_DIRECT))}")
    print(f"direct dependencies: {', '.join(direct) if direct else 'none'}")
    print(f"transitive closure: {', '.join(closure)}")
    print("IO/crypto dependencies: 0")
    print("PASS")
    return 0


if __name__ == "__main__":
    sys.exit(main())
