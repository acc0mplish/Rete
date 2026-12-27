#!/usr/bin/env python3
"""Verify a Developer ID signed/notarized macOS app bundle and optional dmg.

Checks:
  * codesign --verify --deep --strict --verbose=2 on the app (and dmg signature)
  * Developer ID Application authority and Hardened Runtime flag
  * entitlements from the checked-in plist are preserved on the signed app
  * spctl --assess --type execute --verbose=4 accepts the app
  * xcrun stapler validate succeeds for the app and dmg

Used by scripts/signing/macos-sign-notarize.sh and for release evidence.
"""
from __future__ import annotations

import argparse
import plistlib
import re
import subprocess
import sys
from pathlib import Path


class VerifyError(RuntimeError):
    pass


def run_command(command: list[str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(command, capture_output=True, text=True)


def parse_signing_info(output: str) -> dict[str, object]:
    authorities = re.findall(r"^Authority=(.+)$", output, re.M)
    flags = re.search(r"flags=0x[0-9a-fA-F]+\(([^)]*)\)", output)
    team = re.search(r"^TeamIdentifier=(.+)$", output, re.M)
    return {
        "authorities": [item.strip() for item in authorities],
        "flag_names": [item.strip() for item in flags.group(1).split(",")]
        if flags
        else [],
        "team_identifier": team.group(1).strip() if team else "",
        "adhoc": "Signature=adhoc" in output,
    }


def check_signing_info(
    info: dict[str, object],
    identity: str,
    *,
    require_runtime: bool = True,
) -> list[str]:
    errors: list[str] = []
    authorities = [str(item) for item in info.get("authorities", [])]
    if info.get("adhoc"):
        errors.append("signature is ad-hoc")
    if not authorities:
        errors.append("no Authority lines found (unsigned?)")
    if identity:
        if identity == "-" or not any(identity == authority for authority in authorities):
            errors.append(
                f"Developer ID identity {identity!r} not found in authorities {authorities!r}"
            )
    elif not any(
        authority.startswith("Developer ID Application:")
        for authority in authorities
    ):
        errors.append(f"no Developer ID Application authority in {authorities!r}")
    if require_runtime and "runtime" not in [str(item) for item in info.get("flag_names", [])]:
        errors.append(
            f"Hardened Runtime flag missing (flags: {info.get('flag_names', [])!r})"
        )
    return errors


def check_entitlements(expected: dict, actual: dict) -> list[str]:
    errors: list[str] = []
    for key, value in expected.items():
        if key not in actual:
            errors.append(f"entitlement missing: {key}")
        elif actual[key] != value:
            errors.append(
                f"entitlement {key} mismatch (expected {value!r}, got {actual[key]!r})"
            )
    return errors


def read_entitlements(target: Path) -> dict:
    result = run_command(["codesign", "-d", "--entitlements", ":-", str(target)])
    if result.returncode != 0:
        raise VerifyError(
            f"codesign -d --entitlements failed for {target}: {result.stderr.strip()}"
        )
    text = result.stdout.strip()
    if not text:
        return {}
    try:
        value = plistlib.loads(text.encode("utf-8"))
    except Exception as error:  # plistlib.InvalidFileException / ValueError
        raise VerifyError(
            f"could not parse entitlements of {target}: {error}"
        ) from error
    if not isinstance(value, dict):
        raise VerifyError(f"entitlements of {target} are not a dictionary")
    return value


def verify_codesign(target: Path, *, deep: bool = False, strict: bool = True) -> None:
    command = ["codesign", "--verify", "--verbose=2"]
    if deep:
        command.append("--deep")
    if strict:
        command.append("--strict")
    command.append(str(target))
    result = run_command(command)
    if result.returncode != 0:
        raise VerifyError(
            f"codesign --verify failed for {target}: "
            f"{(result.stderr or result.stdout).strip()}"
        )
    print(f"PASS: {' '.join(command)}")


def verify_app(app: Path, expected_entitlements: dict, identity: str) -> dict[str, object]:
    target = app.resolve()
    if not target.is_dir() or target.suffix != ".app":
        raise VerifyError(f"not an app bundle: {target}")
    verify_codesign(target, deep=True, strict=True)

    info_result = run_command(["codesign", "-dv", "--verbose=4", str(target)])
    if info_result.returncode != 0:
        raise VerifyError(
            f"codesign -dv failed for {target}: {info_result.stderr.strip()}"
        )
    info = parse_signing_info(info_result.stderr + info_result.stdout)
    errors = check_signing_info(info, identity)
    if errors:
        raise VerifyError(f"{target}: " + "; ".join(errors))
    print(
        "PASS: codesign -dv --verbose=4 "
        f"({info['authorities'][0]}, Hardened Runtime, TeamIdentifier={info['team_identifier']})"
    )

    actual_entitlements = read_entitlements(target)
    errors = check_entitlements(expected_entitlements, actual_entitlements)
    if errors:
        raise VerifyError(f"{target}: " + "; ".join(errors))
    keys = ", ".join(sorted(expected_entitlements))
    print(f"PASS: signed entitlements preserve {keys}")
    return info


def verify_dmg_signature(dmg: Path, identity: str) -> None:
    target = dmg.resolve()
    if not target.is_file() or target.suffix != ".dmg":
        raise VerifyError(f"not a dmg: {target}")
    result = run_command(["codesign", "--verify", "--strict", "--verbose=2", str(target)])
    if result.returncode != 0:
        raise VerifyError(
            f"codesign --verify failed for {target}: "
            f"{(result.stderr or result.stdout).strip()}"
        )
    print(f"PASS: codesign --verify --strict --verbose=2 {target}")
    info_result = run_command(["codesign", "-dv", "--verbose=4", str(target)])
    if info_result.returncode != 0:
        raise VerifyError(
            f"codesign -dv failed for {target}: {info_result.stderr.strip()}"
        )
    info = parse_signing_info(info_result.stderr + info_result.stdout)
    errors = check_signing_info(info, identity, require_runtime=False)
    if errors:
        raise VerifyError(f"{target}: " + "; ".join(errors))
    print(f"PASS: dmg authority {info['authorities'][0]}")


def verify_spctl(app: Path) -> None:
    command = [
        "spctl",
        "--assess",
        "--type",
        "execute",
        "--verbose=4",
        str(app.resolve()),
    ]
    result = run_command(command)
    output = (result.stdout + result.stderr).strip()
    if result.returncode != 0 or "accepted" not in output:
        raise VerifyError(f"spctl assessment failed for {app}: {output}")
    print(f"PASS: {' '.join(command)}")
    print(output)


def verify_stapler(target: Path) -> None:
    command = ["xcrun", "stapler", "validate", str(target.resolve())]
    result = run_command(command)
    if result.returncode != 0:
        raise VerifyError(
            f"stapler validate failed for {target}: "
            f"{(result.stdout + result.stderr).strip()}"
        )
    print(f"PASS: {' '.join(command)}")


def load_expected_entitlements(path: Path) -> dict:
    with path.open("rb") as handle:
        value = plistlib.load(handle)
    if not isinstance(value, dict):
        raise VerifyError(f"entitlements plist is not a dictionary: {path}")
    return value


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--app", required=True, type=Path)
    parser.add_argument("--dmg", type=Path)
    parser.add_argument("--identity", default="")
    parser.add_argument("--entitlements", required=True, type=Path)
    parser.add_argument("--skip-spctl", action="store_true")
    parser.add_argument("--skip-stapler", action="store_true")
    args = parser.parse_args(argv)
    try:
        expected = load_expected_entitlements(args.entitlements)
        verify_app(args.app, expected, args.identity)
        if args.dmg:
            verify_dmg_signature(args.dmg, args.identity)
        if not args.skip_spctl:
            verify_spctl(args.app)
        if not args.skip_stapler:
            verify_stapler(args.app)
            if args.dmg:
                verify_stapler(args.dmg)
    except VerifyError as error:
        print(f"error: {error}", file=sys.stderr)
        return 1
    print("OK: macOS bundle verification passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
