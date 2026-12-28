#!/usr/bin/env python3
"""Validate offline notices in the macOS app bundle before release."""
from __future__ import annotations

import argparse
import stat
import sys
from pathlib import Path

import generate_sbom


ROOT = Path(__file__).resolve().parents[2]


def check_bundle(bundle_dir: Path, expected: bytes) -> None:
    if not stat.S_ISDIR(bundle_dir.lstat().st_mode):
        raise ValueError("--bundle-dir must be a real directory")

    apps = [entry for entry in bundle_dir.iterdir() if entry.name.endswith(".app")]
    if len(apps) != 1:
        raise ValueError(f"expected exactly one direct .app entry, found {len(apps)}")

    app = apps[0]
    contents = app / "Contents"
    resources = contents / "Resources"
    for directory, label in ((app, ".app"), (contents, "Contents"), (resources, "Resources")):
        if not stat.S_ISDIR(directory.lstat().st_mode):
            raise ValueError(f"{label} must be a real directory")

    notice = resources / generate_sbom.NOTICE_FILENAME
    metadata = notice.lstat()
    if not stat.S_ISREG(metadata.st_mode):
        raise ValueError(f"{notice.name} must be a regular file")
    if metadata.st_size != len(expected):
        raise ValueError(f"{notice.name} size differs from generated notice")
    with notice.open("rb") as file:
        if file.read(len(expected) + 1) != expected:
            raise ValueError(f"{notice.name} bytes differ from generated notice")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bundle-dir", required=True, type=Path)
    parser.add_argument("--profile", required=True, choices=("full", "controller", "agent"))
    args = parser.parse_args(argv)

    try:
        expected = generate_sbom.package_notices(ROOT, args.profile, "macos")
    except (OSError, ValueError, KeyError, TypeError):
        print(f"FAIL: could not generate {args.profile}/macos notice", file=sys.stderr)
        return 1

    try:
        check_bundle(args.bundle_dir, expected)
    except OSError as exc:
        print(f"FAIL: could not inspect macOS bundle: {exc.strerror}", file=sys.stderr)
        return 1
    except ValueError as exc:
        print(f"FAIL: {exc}", file=sys.stderr)
        return 1

    print(f"OK: macOS bundle notice ({args.profile})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
