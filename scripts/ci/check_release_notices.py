#!/usr/bin/env python3
"""Validate the downloaded desktop installers and notices before publication."""
from __future__ import annotations

import argparse
import re
import stat
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory

import generate_sbom
from profile_packaging import PackagingError, render_asset_name


ROOT = Path(__file__).resolve().parents[2]
CLIENT_MANIFEST = Path("client/src-tauri/Cargo.toml")
TARGETS = {
    "windows-x64-setup.exe": "windows",
    "macos-x64.dmg": "macos",
    "macos-arm64.dmg": "macos",
    "linux-x64.deb": "linux",
    "linux-arm64.deb": "linux",
}
INSTALLER_SUFFIXES = (".exe", ".msi", ".msix", ".dmg", ".pkg", ".deb", ".rpm", ".appimage")
NOTICE_SUFFIX = ".notices.html"


def installer_names(root: Path, profile: str, version: str, brand_config: Path | None) -> dict[str, str]:
    if brand_config is None:
        template = generate_sbom.read_json(root / generate_sbom.BUILD_IDENTITY)["update_asset_name"]
        return {
            render_asset_name(template, version, profile, target): platform
            for target, platform in TARGETS.items()
        }

    config = generate_sbom.read_json(brand_config)
    if not isinstance(config, dict) or config.get("profile") != profile:
        raise ValueError("brand config profile does not match --profile")
    command = [
        "node", str(root / ".github/scripts/white-label-release.mjs"), "asset-name",
        "--config", str(brand_config.resolve()), "--version", version,
    ]
    names = {}
    for target, platform in TARGETS.items():
        result = subprocess.run(
            [*command, "--target", target], cwd=root, capture_output=True, text=True, check=True,
        )
        names[result.stdout.strip()] = platform
    return names


def release_notices(root: Path, profile: str, version: str) -> dict[str, bytes]:
    # Build jobs run set-version.mjs before generating notices. Publish checks
    # out the tag separately, where the source version may still differ.
    manifest = (root / CLIENT_MANIFEST).read_text(encoding="utf-8")
    stamped, count = re.subn(r'^(version\s*=\s*")[^"]*(")', rf"\g<1>{version}\2",
                             manifest, count=1, flags=re.MULTILINE)
    if count != 1:
        raise ValueError(f"{CLIENT_MANIFEST}: version field not found")
    platforms = dict.fromkeys(TARGETS.values())
    if manifest == stamped:
        return {platform: generate_sbom.package_notices(root, profile, platform) for platform in platforms}

    with TemporaryDirectory(prefix="rete-release-notices-") as directory:
        staged = Path(directory)
        # Keep all generator inputs available while replacing only the versioned manifest.
        for parent, child in zip(reversed(CLIENT_MANIFEST.parents), CLIENT_MANIFEST.parts):
            (staged / parent).mkdir(exist_ok=True)
            for source in (root / parent).iterdir():
                if source.name != child:
                    (staged / parent / source.name).symlink_to(source, target_is_directory=source.is_dir())
        (staged / CLIENT_MANIFEST).write_text(stamped, encoding="utf-8")
        return {platform: generate_sbom.package_notices(staged, profile, platform) for platform in platforms}


def check_release(root: Path, dist: Path, profile: str, version: str, brand_config: Path | None) -> None:
    if not stat.S_ISDIR(dist.lstat().st_mode):
        raise ValueError(f"{dist}: expected a real directory")
    installers = installer_names(root, profile, version, brand_config)
    if len(installers) != len(TARGETS):
        raise ValueError("desktop installer names are not unique")
    companions = {name + NOTICE_SUFFIX: platform for name, platform in installers.items()}
    required = installers.keys() | companions.keys()
    for asset in sorted(dist.iterdir()):
        if asset.is_symlink():
            raise ValueError(f"{asset.name}: symlink in release assets")
        name = asset.name.lower()
        if asset.name not in required and (
            name.endswith((*INSTALLER_SUFFIXES, NOTICE_SUFFIX)) or name == generate_sbom.NOTICE_FILENAME
        ):
            raise ValueError(f"{asset.name}: unexpected installer or notice")

    for name in sorted(required):
        metadata = (dist / name).lstat()
        if not stat.S_ISREG(metadata.st_mode) or not metadata.st_size:
            raise ValueError(f"{name}: expected a regular nonempty file")
    expected = release_notices(root, profile, version)
    for name, platform in companions.items():
        if (dist / name).read_bytes() != expected[platform]:
            raise ValueError(f"{name}: notice differs from generated {profile}/{platform} notice")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dist", required=True, type=Path)
    parser.add_argument("--profile", required=True, choices=("full", "controller", "agent"))
    parser.add_argument("--version", required=True)
    parser.add_argument("--brand-config", type=Path)
    args = parser.parse_args(argv)
    if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+(?:-rc\.[0-9]+)?", args.version):
        parser.error("--version must be X.Y.Z or X.Y.Z-rc.N")

    try:
        check_release(ROOT, args.dist, args.profile, args.version, args.brand_config)
    except subprocess.CalledProcessError as exc:
        generate_sbom.diagnostic(f"FAIL: white-label asset-name helper exited {exc.returncode}", error=True)
        return 1
    except (OSError, ValueError, KeyError, TypeError, PackagingError) as exc:
        generate_sbom.diagnostic(f"FAIL: release notices: {exc}", error=True)
        return 1
    generate_sbom.diagnostic(f"OK: release notices ({args.profile}, {args.version})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
