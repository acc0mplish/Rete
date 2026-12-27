#!/usr/bin/env python3
"""Validate an Apple provisioning profile for the Rete app or broadcast extension.

The profile plist is the output of `security cms -D -i profile.mobileprovision`
(or a fixture with the same dictionary shape). Checks:
  * UUID and TeamIdentifier match the release team
  * ExpirationDate is still in the future
  * Entitlements.application-identifier matches <TEAM>.<bundle-id>
  * Entitlements.com.apple.security.application-groups contains the app group
  * Entitlements.com.apple.developer.team-identifier matches when present

Prints the profile UUID on success; diagnostics go to stderr.
"""
from __future__ import annotations

import argparse
import datetime
import plistlib
import sys
from pathlib import Path


class ProfileError(ValueError):
    pass


def _aware_utc(value: datetime.datetime) -> datetime.datetime:
    if value.tzinfo is None:
        return value.replace(tzinfo=datetime.timezone.utc)
    return value.astimezone(datetime.timezone.utc)


def validate_profile(
    profile,
    *,
    bundle_id: str,
    team_id: str,
    app_group: str,
    kind: str = "app",
    now: datetime.datetime | None = None,
    min_valid_days: int = 0,
) -> dict[str, str]:
    if isinstance(profile, (bytes, bytearray)):
        try:
            profile = plistlib.loads(bytes(profile))
        except Exception as error:
            raise ProfileError(f"invalid provisioning profile plist: {error}") from error
    if not isinstance(profile, dict):
        raise ProfileError("provisioning profile root is not a dictionary")

    label = f"{kind} provisioning profile"
    errors: list[str] = []
    uuid = profile.get("UUID")
    if not isinstance(uuid, str) or not uuid.strip():
        errors.append("UUID is missing")
        uuid = ""
    name = profile.get("Name") if isinstance(profile.get("Name"), str) else ""

    teams = profile.get("TeamIdentifier")
    if isinstance(teams, str):
        teams = [teams]
    if not isinstance(teams, list) or team_id not in teams:
        errors.append(
            f"TeamIdentifier {teams!r} does not include release team {team_id!r}"
        )

    expiration = profile.get("ExpirationDate")
    if now is None:
        now = datetime.datetime.now(datetime.timezone.utc)
    expiration_text = ""
    if not isinstance(expiration, datetime.datetime):
        errors.append("ExpirationDate is missing or invalid")
    else:
        expiration_utc = _aware_utc(expiration)
        expiration_text = expiration_utc.isoformat()
        minimum = now + datetime.timedelta(days=min_valid_days)
        if expiration_utc <= minimum:
            errors.append(
                f"profile expired at {expiration_utc.isoformat()} "
                f"(now {now.isoformat()}, required valid for {min_valid_days} more day(s))"
            )

    entitlements = profile.get("Entitlements")
    if not isinstance(entitlements, dict):
        errors.append("Entitlements dictionary is missing")
    else:
        expected_app_id = f"{team_id}.{bundle_id}"
        actual_app_id = entitlements.get("application-identifier")
        if actual_app_id != expected_app_id:
            errors.append(
                f"application-identifier {actual_app_id!r} does not match "
                f"{expected_app_id!r}"
            )
        groups = entitlements.get("com.apple.security.application-groups")
        if not isinstance(groups, list) or app_group not in groups:
            errors.append(
                f"com.apple.security.application-groups {groups!r} does not include "
                f"{app_group!r}"
            )
        profile_team = entitlements.get("com.apple.developer.team-identifier")
        if profile_team is not None and profile_team != team_id:
            errors.append(
                f"com.apple.developer.team-identifier {profile_team!r} does not match "
                f"{team_id!r}"
            )

    if errors:
        raise ProfileError(f"{label} ({name or uuid or 'unnamed'}): " + "; ".join(errors))
    return {"uuid": uuid.strip(), "name": name, "expiration": expiration_text}


def load_profile(path: Path) -> dict:
    try:
        data = path.read_bytes()
    except OSError as error:
        raise ProfileError(f"cannot read provisioning profile plist {path}: {error}") from error
    try:
        profile = plistlib.loads(data)
    except Exception as error:
        raise ProfileError(f"invalid provisioning profile plist {path}: {error}") from error
    if not isinstance(profile, dict):
        raise ProfileError(f"provisioning profile root is not a dictionary: {path}")
    return profile


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--plist", required=True, type=Path)
    parser.add_argument("--bundle-id", required=True)
    parser.add_argument("--team-id", required=True)
    parser.add_argument("--app-group", required=True)
    parser.add_argument("--kind", choices=["app", "broadcast"], default="app")
    parser.add_argument("--min-valid-days", type=int, default=0)
    args = parser.parse_args(argv)
    try:
        profile = load_profile(args.plist)
        result = validate_profile(
            profile,
            bundle_id=args.bundle_id,
            team_id=args.team_id,
            app_group=args.app_group,
            kind=args.kind,
            min_valid_days=args.min_valid_days,
        )
    except ProfileError as error:
        print(f"error: {error}", file=sys.stderr)
        return 1
    print(result["uuid"])
    print(
        f"Validated {args.kind} provisioning profile {result['name'] or result['uuid']} "
        f"(expires {result['expiration']})",
        file=sys.stderr,
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
