#!/usr/bin/env python3
"""Check a trusted, rebuilt macOS Rete binary's opt-in feature-status CLI."""

import argparse
import json
import mmap
from pathlib import Path
import subprocess
import tempfile
import uuid


FLAG = "--print-feature-status"
TIMEOUT_SECONDS = 10
MAX_GENERATION = 9007199254740991


class ProbeError(Exception):
    pass


def require(condition, message):
    if not condition:
        raise ProbeError(message)


def unique_fields(pairs):
    result = dict(pairs)
    require(len(result) == len(pairs), "CLI JSON contains duplicate fields")
    return result


def read_record(result, label):
    require(result.returncode == 0 and not result.stderr, f"{label} command failed")
    output = result.stdout
    require(0 < len(output) <= 4096 and output.endswith(b"\n") and output.count(b"\n") == 1,
            f"{label} must emit one JSON line")
    try:
        record = json.loads(output.decode("utf-8"), object_pairs_hook=unique_fields)
    except (ValueError, RecursionError):
        raise ProbeError(f"{label} emitted invalid JSON") from None
    require(type(record) is dict and type(record.get("schemaVersion")) is int
            and record["schemaVersion"] == 1, f"{label} schema mismatch")
    return record


def verify_cli_marker(binary):
    # A pre-feature build would fall through to GUI startup for FLAG.
    require(binary.is_file() and binary.stat().st_size > 0, "Expected a rebuilt Rete binary")
    with binary.open("rb") as file, mmap.mmap(file.fileno(), 0, access=mmap.ACCESS_READ) as data:
        require(data.find(FLAG.encode("ascii")) >= 0, "Feature CLI marker missing from binary")


def verify(binary, profile, scratch):
    def invoke(*args):
        return subprocess.run(
            [str(binary), *args], cwd=scratch, stdin=subprocess.DEVNULL,
            capture_output=True, timeout=TIMEOUT_SECONDS, check=False,
        )

    build = read_record(invoke("--print-desktop-build"), "Desktop build")
    require(build.keys() == {"schemaVersion", "profile", "os", "version",
                            "terminalExcluded", "microphoneExcluded"}
            and build["os"] == "macos" and build["profile"] == profile
            and type(build["version"]) is str and bool(build["version"])
            and type(build["terminalExcluded"]) is bool
            and type(build["microphoneExcluded"]) is bool, "Desktop build metadata mismatch")

    device_id = f"feature-probe-{uuid.uuid4().hex}"
    snapshot = read_record(invoke(FLAG, device_id, str(MAX_GENERATION)), "Feature status")
    require(snapshot.keys() == {"schemaVersion", "id", "generation", "os", "version", "features"}
            and snapshot["id"] == device_id and type(snapshot["generation"]) is int
            and snapshot["generation"] == MAX_GENERATION and snapshot["os"] == build["os"]
            and snapshot["version"] == build["version"], "Feature status binding mismatch")

    allowed_states = ("available", "permission-required") if profile == "full" else ("not-applicable",)
    require(any(snapshot["features"] == {"profile": profile, "modules": {"core.host": state}}
                for state in allowed_states), "Feature status profile or module mismatch")

    invalid_requests = (
        (FLAG,),
        (FLAG, device_id),
        (FLAG, device_id, "1", "extra"),
        (f"{FLAG}={device_id}", "1"),
        (FLAG, "", "1"),
        (FLAG, "invalid/id", "1"),
        (FLAG, "a" * 65, "1"),
        (FLAG, device_id, "0"),
        (FLAG, device_id, "01"),
        (FLAG, device_id, "+1"),
        (FLAG, device_id, str(MAX_GENERATION + 1)),
    )
    for index, args in enumerate(invalid_requests, start=1):
        result = invoke(*args)
        require(result.returncode == 1 and not result.stdout and not result.stderr,
                f"Invalid feature request {index} did not fail silently")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", required=True, type=Path, help="Trusted, rebuilt Rete executable")
    parser.add_argument("--profile", required=True, choices=("full", "controller"))
    args = parser.parse_args()
    try:
        binary = args.binary.resolve(strict=True)
        verify_cli_marker(binary)
        with tempfile.TemporaryDirectory(prefix="rete-feature-probe-") as scratch:
            verify(binary, args.profile, scratch)
    except ProbeError as error:
        parser.exit(1, f"FAIL: {error}\n")
    except (OSError, RuntimeError, subprocess.TimeoutExpired):
        parser.exit(1, "FAIL: Could not complete feature CLI check\n")
    print(f"PASS PRD-292 macOS feature status ({args.profile})")


if __name__ == "__main__":
    main()
