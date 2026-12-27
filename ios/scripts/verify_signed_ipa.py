#!/usr/bin/env python3
"""Verify a signed iOS IPA produced for the Rete app and broadcast extension.

Checks for both the app and its embedded extension:
  * codesign --verify (deep/strict for the app, strict for the extension)
  * codesign -dv --verbose=4 TeamIdentifier and signing authority
  * signed entitlements: application-identifier, team identifier and App Group
  * embedded.mobileprovision decoded with `security cms -D -i` and validated
    against the bundle id, release team and App Group
  * Info.plist CFBundleIdentifier matches the expected bundle id

This is invoked by ios/scripts/build-ipa.sh for signed builds so release CI
fails if the exported IPA is not properly signed.
"""
from __future__ import annotations

import argparse
import plistlib
import re
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from provisioning_profile import ProfileError, validate_profile  # noqa: E402


class VerifyError(RuntimeError):
    pass


def run_command(command: list[str]) -> subprocess.CompletedProcess[bytes]:
    return subprocess.run(command, capture_output=True)


def check_codesign_identity(
    output: str,
    *,
    team_id: str,
    signing_identity: str = "",
) -> list[str]:
    errors: list[str] = []
    if f"TeamIdentifier={team_id}" not in output:
        found = re.search(r"^TeamIdentifier=(.+)$", output, re.M)
        actual = found.group(1).strip() if found else "missing"
        errors.append(f"TeamIdentifier {actual!r} does not match {team_id!r}")
    authorities = [line.strip() for line in re.findall(r"^Authority=(.+)$", output, re.M)]
    if signing_identity:
        if not any(signing_identity in authority for authority in authorities):
            errors.append(
                f"signing identity {signing_identity!r} not found in authorities {authorities!r}"
            )
    elif not any(
        authority.startswith(
            (
                "Apple Distribution",
                "Apple Development",
                "iPhone Distribution",
                "iPhone Developer",
            )
        )
        for authority in authorities
    ):
        errors.append(f"no Apple signing authority in {authorities!r}")
    if "Signature=adhoc" in output:
        errors.append("signature is ad-hoc")
    return errors


def check_signed_entitlements(
    entitlements: dict,
    *,
    team_id: str,
    bundle_id: str,
    app_group: str,
) -> list[str]:
    errors: list[str] = []
    expected_app_id = f"{team_id}.{bundle_id}"
    actual_app_id = entitlements.get("application-identifier")
    if actual_app_id != expected_app_id:
        errors.append(
            f"application-identifier {actual_app_id!r} does not match {expected_app_id!r}"
        )
    team = entitlements.get("com.apple.developer.team-identifier")
    if team is not None and team != team_id:
        errors.append(
            f"com.apple.developer.team-identifier {team!r} does not match {team_id!r}"
        )
    groups = entitlements.get("com.apple.security.application-groups")
    if not isinstance(groups, list) or app_group not in groups:
        errors.append(
            f"com.apple.security.application-groups {groups!r} does not include {app_group!r}"
        )
    return errors


def read_plist(path: Path) -> dict:
    try:
        value = plistlib.loads(path.read_bytes())
    except Exception as error:
        raise VerifyError(f"cannot read plist {path}: {error}") from error
    if not isinstance(value, dict):
        raise VerifyError(f"plist {path} is not a dictionary")
    return value


def extract_ipa(ipa: Path, destination: Path) -> None:
    if not ipa.is_file():
        raise VerifyError(f"IPA not found: {ipa}")
    destination_root = destination.resolve()
    with zipfile.ZipFile(ipa) as archive:
        for member in archive.infolist():
            target = (destination / member.filename).resolve()
            if target != destination_root and destination_root not in target.parents:
                raise VerifyError(f"unsafe path in IPA archive: {member.filename}")
        archive.extractall(destination)


def decode_embedded_profile(profile: Path) -> dict:
    if not profile.is_file():
        raise VerifyError(f"embedded.mobileprovision not found: {profile}")
    result = run_command(["security", "cms", "-D", "-i", str(profile)])
    if result.returncode != 0:
        raise VerifyError(
            f"security cms -D failed for {profile}: "
            f"{result.stderr.decode('utf-8', 'replace').strip()}"
        )
    try:
        value = plistlib.loads(result.stdout)
    except Exception as error:
        raise VerifyError(f"cannot parse embedded profile {profile}: {error}") from error
    if not isinstance(value, dict):
        raise VerifyError(f"embedded profile {profile} is not a dictionary")
    return value


def verify_target(
    target: Path,
    *,
    kind: str,
    team_id: str,
    bundle_id: str,
    app_group: str,
    signing_identity: str = "",
) -> None:
    if not target.is_dir():
        raise VerifyError(f"{kind} bundle not found: {target}")
    info = read_plist(target / "Info.plist")
    actual_bundle_id = info.get("CFBundleIdentifier")
    if actual_bundle_id != bundle_id:
        raise VerifyError(
            f"{kind} CFBundleIdentifier {actual_bundle_id!r} does not match {bundle_id!r}"
        )

    verify_cmd = ["codesign", "--verify", "--strict", "--verbose=2"]
    if kind == "app":
        verify_cmd.append("--deep")
    verify_cmd.append(str(target))
    result = run_command(verify_cmd)
    if result.returncode != 0:
        raise VerifyError(
            f"{' '.join(verify_cmd)} failed: "
            f"{(result.stderr + result.stdout).decode('utf-8', 'replace').strip()}"
        )
    print(f"PASS: {' '.join(verify_cmd)}")

    details = run_command(["codesign", "-dv", "--verbose=4", str(target)])
    output = (details.stderr + details.stdout).decode("utf-8", "replace")
    if details.returncode != 0:
        raise VerifyError(f"codesign -dv failed for {target}: {output.strip()}")
    errors = check_codesign_identity(
        output, team_id=team_id, signing_identity=signing_identity
    )
    if errors:
        raise VerifyError(f"{kind} codesign -dv: " + "; ".join(errors))
    print(f"PASS: codesign -dv --verbose=4 {target} (TeamIdentifier={team_id})")

    entitlements_result = run_command(
        ["codesign", "-d", "--entitlements", ":-", str(target)]
    )
    if entitlements_result.returncode != 0:
        raise VerifyError(
            f"{kind} codesign -d --entitlements failed: "
            f"{entitlements_result.stderr.decode('utf-8', 'replace').strip()}"
        )
    text = entitlements_result.stdout.decode("utf-8", "replace").strip()
    if not text:
        raise VerifyError(f"{kind} has no signed entitlements")
    try:
        entitlements = plistlib.loads(text.encode("utf-8"))
    except Exception as error:
        raise VerifyError(f"cannot parse {kind} signed entitlements: {error}") from error
    if not isinstance(entitlements, dict):
        raise VerifyError(f"{kind} signed entitlements are not a dictionary")
    errors = check_signed_entitlements(
        entitlements, team_id=team_id, bundle_id=bundle_id, app_group=app_group
    )
    if errors:
        raise VerifyError(f"{kind} signed entitlements: " + "; ".join(errors))
    print(
        f"PASS: {kind} signed entitlements application-identifier={team_id}.{bundle_id}, "
        f"application-groups include {app_group}"
    )

    profile = decode_embedded_profile(target / "embedded.mobileprovision")
    try:
        validated = validate_profile(
            profile,
            bundle_id=bundle_id,
            team_id=team_id,
            app_group=app_group,
            kind=kind,
        )
    except ProfileError as error:
        raise VerifyError(str(error)) from error
    print(
        f"PASS: security cms -D -i {target / 'embedded.mobileprovision'} "
        f"(UUID={validated['uuid']}, expires {validated['expiration']})"
    )


def verify_ipa(
    ipa: Path,
    *,
    team_id: str,
    app_bundle_id: str,
    app_group: str,
    broadcast_bundle_id: str = "",
    signing_identity: str = "",
) -> None:
    if not broadcast_bundle_id:
        broadcast_bundle_id = f"{app_bundle_id}.broadcast"
    with tempfile.TemporaryDirectory(prefix="rete-ipa-verify-") as temp:
        root = Path(temp)
        extract_ipa(ipa, root)
        payload = root / "Payload"
        apps = sorted(payload.glob("*.app")) if payload.is_dir() else []
        if len(apps) != 1:
            raise VerifyError(
                f"expected exactly one Payload/*.app in {ipa}, found {len(apps)}"
            )
        app = apps[0]
        verify_target(
            app,
            kind="app",
            team_id=team_id,
            bundle_id=app_bundle_id,
            app_group=app_group,
            signing_identity=signing_identity,
        )

        plugins = app / "PlugIns"
        extensions = sorted(plugins.glob("*.appex")) if plugins.is_dir() else []
        matching = []
        for extension in extensions:
            info = read_plist(extension / "Info.plist")
            if info.get("CFBundleIdentifier") == broadcast_bundle_id:
                matching.append(extension)
        if len(matching) != 1:
            raise VerifyError(
                f"expected one broadcast extension {broadcast_bundle_id!r} in {plugins}, "
                f"found {len(matching)}"
            )
        verify_target(
            matching[0],
            kind="broadcast-extension",
            team_id=team_id,
            bundle_id=broadcast_bundle_id,
            app_group=app_group,
            signing_identity=signing_identity,
        )
    print(f"OK: signed IPA verification passed for {ipa}")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ipa", required=True, type=Path)
    parser.add_argument("--team-id", required=True)
    parser.add_argument("--app-bundle-id", required=True)
    parser.add_argument("--app-group", required=True)
    parser.add_argument("--broadcast-bundle-id", default="")
    parser.add_argument("--signing-identity", default="")
    args = parser.parse_args(argv)
    try:
        verify_ipa(
            args.ipa,
            team_id=args.team_id,
            app_bundle_id=args.app_bundle_id,
            app_group=args.app_group,
            broadcast_bundle_id=args.broadcast_bundle_id,
            signing_identity=args.signing_identity,
        )
    except (VerifyError, ProfileError) as error:
        print(f"error: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
