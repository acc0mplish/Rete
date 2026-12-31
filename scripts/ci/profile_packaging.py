#!/usr/bin/env python3
"""Profile packaging pipeline, packaging manifest verification, and lifecycle checks.

M2-08 owns the profile packaging pipeline and the artifact gate for the 19-cell
profile matrix:

  * ``--cell CELL ...`` packages one cell's real compiled profile build output
    into a profile-scoped staging layout and writes ``packaging-manifest.json``
    with profile, platform, seed, identifier source, included assets/services,
    lifecycle actions, and signing/notarization status;
  * ``--validate-contract --root .`` validates the M2 profile stage/gate
    synchronization, independent oracle, identity source, platform packaging
    inputs, and install/uninstall/profile-switch residual removal;
  * ``--verify-artifacts --cells-root DIR`` re-validates every packaging
    manifest, cross-cell diff oracle, positive inclusion, zero excluded
    artifacts, and store permission comparison from the collected bundles;
  * ``--lifecycle-apply install|uninstall`` applies a manifest's managed
    assets/services to an installer state directory for profile-switch and
    uninstall verification.

The staged artifact is a profile packaging layout built from the profile
matrix build output. Native installers (NSIS/DMG/DEB/APK/IPA) and real
signing/notarization require platform release builds; the manifest records
that boundary explicitly instead of claiming unproduced evidence.
"""
from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import os
import re
import shutil
import sys
import tempfile
import tomllib
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
DEFAULT_ROOT = SCRIPT_DIR.parents[1]

MANIFEST_NAME = "packaging-manifest.json"
MANIFEST_KIND = "profile-packaging-manifest"
SCHEMA_VERSION = 1

PLATFORM_SLUGS = {
    "Windows": "windows",
    "Macos": "macos",
    "Linux": "linux",
    "Android": "android",
    "Ios": "ios",
    "Web": "web",
    "Server": "server",
}
PACKAGE_FORMATS = {
    "Windows": "nsis",
    "Macos": "dmg",
    "Linux": "deb",
    "Android": "apk",
    "Ios": "ipa",
    "Web": "web",
    "Server": "server-archive",
}
ICON_SUFFIXES = {
    "Windows": {".ico", ".png"},
    "Macos": {".icns", ".png"},
    "Linux": {".png"},
}
PLATFORM_CONFIGS = {
    "Windows": "client/src-tauri/tauri.windows.conf.json",
    "Macos": "client/src-tauri/tauri.macos.conf.json",
    "Linux": "client/src-tauri/tauri.linux.conf.json",
}
INSTALLER_HOOKS = {
    "Windows": ["client/src-tauri/windows/hooks.nsh"],
    "Macos": ["client/src-tauri/src/uninstall.rs"],
    "Linux": ["client/src-tauri/linux/prerm"],
    "Android": ["android/app/src/main/AndroidManifest.xml"],
    "Ios": ["ios/project.yml"],
}
SIGNING_STATUSES = {
    "unsigned",
    "signed",
    "not_signed",
    "not_run",
    "not_applicable",
    "not_built",
    "pending_platform_build",
}
NOTARIZATION_STATUSES = {"not_run", "not_applicable", "notarized", "not_built", "pending_platform_build"}
M2_GATE_CELLS = {
    "controller-windows",
    "controller-macos",
    "controller-linux",
    "agent-windows",
    "agent-macos",
    "agent-linux",
    "test-no-terminal-windows",
    "test-no-terminal-macos",
    "test-no-terminal-linux",
    "test-no-mic-windows",
    "test-no-mic-macos",
    "test-no-mic-linux",
}


class PackagingError(RuntimeError):
    """Raised when packaging or manifest validation fails."""


def load_json(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def write_json(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text(json.dumps(data, ensure_ascii=True, indent=1) + "\n", encoding="utf-8")
    temporary.replace(path)


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def load_harness(root: Path):
    path = root / "crates" / "rete-module" / "scripts" / "m0_17_harness.py"
    spec = importlib.util.spec_from_file_location(f"m0_17_packaging_harness_{abs(hash(str(root)))}", path)
    if spec is None or spec.loader is None:
        raise PackagingError(f"cannot load M0-17 harness from {path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def load_oracle(root: Path) -> dict:
    return load_json(root / "crates/rete-module/seeds/profile_matrix.json")


def find_cell(oracle: dict, cell_id: str) -> dict:
    for cell in oracle.get("cells", []):
        if cell.get("id") == cell_id:
            return cell
    raise PackagingError(f"unknown profile matrix cell: {cell_id}")


def identity_snapshot(root: Path) -> dict:
    path = root / "client" / "build-identity.json"
    raw = path.read_bytes()
    # Normalize CRLF so manifests generated on Windows and verified on Linux
    # hash the same base identity source.
    normalized = raw.replace(b"\r\n", b"\n")
    identity = json.loads(normalized.decode("utf-8"))
    required = (
        "product_name",
        "bundle_id",
        "application_id",
        "data_path",
        "service_identifier",
        "virtual_device_identifier",
        "default_server",
        "update_channel_prefix",
        "update_asset_name",
    )
    missing = [field for field in required if not isinstance(identity.get(field), str) or not identity[field]]
    if missing:
        raise PackagingError(f"base identity missing fields: {missing}")
    tauri_path = root / "client" / "src-tauri" / "tauri.conf.json"
    tauri = load_json(tauri_path)
    return {
        "path": "client/build-identity.json",
        "sha256": hashlib.sha256(normalized).hexdigest(),
        "product_name": identity["product_name"],
        "bundle_id": identity["bundle_id"],
        "application_id": identity["application_id"],
        "data_path": identity["data_path"],
        "service_identifier": identity["service_identifier"],
        "virtual_device_identifier": identity["virtual_device_identifier"],
        "default_server": identity["default_server"],
        "update_channel_prefix": identity["update_channel_prefix"],
        "update_asset_name": identity["update_asset_name"],
        "tauri_config": {
            "path": "client/src-tauri/tauri.conf.json",
            "product_name_matches": tauri.get("productName") == identity["product_name"],
            "identifier_matches": tauri.get("identifier") == identity["bundle_id"],
        },
    }


def package_version(root: Path, override: str | None = None) -> tuple[str, str]:
    if override:
        if not re.match(r"^[0-9A-Za-z.+_-]+$", override):
            raise PackagingError(f"invalid version override: {override}")
        return override, "cli"
    manifest_path = root / "client" / "src-tauri" / "Cargo.toml"
    data = tomllib.loads(manifest_path.read_text(encoding="utf-8"))
    version = str(data.get("package", {}).get("version", "")).strip()
    if not version:
        raise PackagingError("client package version is missing")
    return version, "client/src-tauri/Cargo.toml"


def render_asset_name(template: str, version: str, profile: str, target: str) -> str:
    fields = {"{version}": version, "{profile}": profile, "{target}": target}
    name = template
    for token, value in fields.items():
        if not re.match(r"^[A-Za-z0-9._-]+$", value) or value in {".", ".."}:
            raise PackagingError(f"invalid asset name component for {token}: {value}")
        if name.count(token) != 1:
            raise PackagingError(f"update asset template must contain {token} exactly once")
        name = name.replace(token, value)
    if "{" in name or "}" in name or not re.match(r"^[A-Za-z0-9._-]+$", name):
        raise PackagingError(f"invalid rendered asset name: {name}")
    return name


def default_target(cell: dict) -> str:
    platforms = cell.get("platforms", [])
    if not platforms:
        raise PackagingError(f"{cell.get('id')}: no platforms")
    return "-".join(PLATFORM_SLUGS[platform] for platform in platforms)


def module_assets_services(
    root: Path,
    cell: dict,
    manifests: dict[str, dict],
    identity: dict,
) -> tuple[list[dict], list[dict]]:
    platforms = set(cell["platforms"])
    units = {tuple(unit) for unit in cell["expected_units"]}
    assets: list[dict] = []
    services: list[dict] = []
    for module, role in sorted(units):
        manifest = manifests.get(module)
        if manifest is None:
            continue
        for asset in manifest.get("assets", []):
            if set(asset.get("platforms", [])) & platforms:
                assets.append({
                    "origin": "module",
                    "module": module,
                    "role": role,
                    "name": asset.get("name", ""),
                    "kind": asset.get("kind", ""),
                    "platforms": sorted(asset.get("platforms", [])),
                })
        for service in manifest.get("services", []):
            if set(service.get("platforms", [])) & platforms:
                services.append({
                    "origin": "module",
                    "module": module,
                    "role": role,
                    "name": service.get("name", ""),
                    "kind": service.get("kind", ""),
                    "platforms": sorted(service.get("platforms", [])),
                })

    exe = identity["product_name"].lower() + (".exe" if "Windows" in platforms else "")
    if "Windows" in platforms:
        if ("host.winsvc", "Host") in units:
            services.append({
                "origin": "platform",
                "module": "host.winsvc",
                "role": "Host",
                "name": identity["service_identifier"],
                "kind": "SystemService",
                "platforms": ["Windows"],
                "source": "client/src-tauri/src/winsvc/mod.rs",
                "install_action": f"{exe} --install",
                "uninstall_action": f"{exe} --uninstall",
                "residual_on_profile_switch": True,
            })
        if ("display.virtual", "Host") in units:
            vdd_dir = root / "client" / "src-tauri" / "windows" / "vdd"
            files = (
                sorted(
                    path.relative_to(root).as_posix()
                    for path in vdd_dir.rglob("*")
                    if path.is_file()
                )
                if vdd_dir.exists()
                else []
            )
            assets.append({
                "origin": "platform",
                "module": "display.virtual",
                "role": "Host",
                "name": "vdd",
                "kind": "Driver",
                "platforms": ["Windows"],
                "source": "client/src-tauri/windows/vdd/",
                "files": files,
                "install_action": f"{exe} --install-vdd",
                "uninstall_action": f"{exe} --uninstall-vdd",
                "residual_on_profile_switch": True,
            })
    if "Macos" in platforms and ("system.awdl", "Host") in units:
        helper_id = identity["bundle_id"].rsplit(".", 1)[0] + ".awdl"
        helper_source = "client/src-tauri/src/awdl/helper.c"
        assets.append({
            "origin": "platform",
            "module": "system.awdl",
            "role": "Host",
            "name": "awdl-helper",
            "kind": "Helper",
            "platforms": ["Macos"],
            "source": helper_source,
            "files": [helper_source] if (root / helper_source).exists() else [],
            "installed_path": f"/Library/PrivilegedHelperTools/{helper_id}",
            "install_action": f"install {helper_source} to installed_path",
            "uninstall_action": "remove installed_path",
            "residual_on_profile_switch": True,
        })
    return assets, services


def platform_required_files(root: Path, platform: str, profile: str) -> list[str]:
    src = "client/src-tauri"
    if platform == "Macos":
        return [
            f"{src}/Info.base.plist",
            f"{src}/Info.{profile}.plist",
            f"{src}/Entitlements.plist",
            f"{src}/tauri.macos.conf.json",
        ]
    if platform == "Windows":
        return [
            f"{src}/windows/hooks.nsh",
            f"{src}/tauri.windows.conf.json",
        ]
    if platform == "Linux":
        return [
            f"{src}/linux/prerm",
            f"{src}/tauri.linux.conf.json",
        ]
    return []


def icon_sources(root: Path, platform: str) -> list[str]:
    config = load_json(root / "client" / "src-tauri" / "tauri.conf.json")
    icons = config.get("bundle", {}).get("icon", [])
    suffixes = ICON_SUFFIXES.get(platform, set())
    selected = []
    for icon in icons:
        rel = f"client/src-tauri/{icon}"
        if Path(rel).suffix.lower() in suffixes and (root / rel).exists():
            selected.append(rel)
    return selected


def declared_resources(root: Path, platform: str, profile: str) -> list[dict]:
    config_rel = PLATFORM_CONFIGS.get(platform)
    if not config_rel or not (root / config_rel).exists():
        return []
    config = load_json(root / config_rel)
    resources = config.get("bundle", {}).get("resources", {})
    declared = []
    for source, target in sorted(resources.items()):
        if not isinstance(source, str) or not isinstance(target, str):
            continue
        source_path = root / "client" / "src-tauri" / source
        declared.append({
            "source": f"client/src-tauri/{source}",
            "target": target,
            "present": source_path.exists(),
            "is_directory": source_path.is_dir() if source_path.exists() else False,
        })
    return declared


def copy_path(source: Path, destination: Path) -> list[Path]:
    destination.parent.mkdir(parents=True, exist_ok=True)
    if source.is_dir():
        copied: list[Path] = []
        for path in sorted(source.rglob("*")):
            if not path.is_file():
                continue
            rel = path.relative_to(source)
            target = destination / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(path, target)
            copied.append(target)
        return copied
    shutil.copy2(source, destination)
    return [destination]


def permission_summary(root: Path, cell: dict, manifests: dict[str, dict], harness) -> dict:
    expected_store = harness.expected_store_permissions(cell, manifests)
    actual_raw = harness.parse_repo_store_permissions(
        root, cell["platforms"], cell.get("profile")
    ) or {}
    actual_store = {
        permission: values
        for permission, values in actual_raw.items()
        if permission in harness.STORE_PERMISSION_ALIASES
        or permission in expected_store
    }
    store_platform = bool(set(cell["platforms"]) & harness.STORE_PLATFORMS)
    missing = sorted(set(expected_store) - set(actual_store))
    extra = sorted(set(actual_store) - set(expected_store))
    expected_module = harness.expected_module_permissions(cell, manifests)
    return {
        "source": "manifest seeds + repository platform manifests",
        "store_platform": store_platform,
        "store": {
            "compared": True,
            "expected": sorted(expected_store),
            "actual": sorted(actual_store),
            "missing": missing,
            "extra": extra,
            "ok": store_platform and not missing and not extra,
        },
        "module_expected": sorted(expected_module),
        "repo_raw": {key: sorted(value) if isinstance(value, set) else value for key, value in sorted(actual_raw.items())},
    }


def lifecycle_plan(platforms: list[str], assets: list[dict], services: list[dict]) -> dict:
    install_actions: list[dict] = []
    uninstall_actions: list[dict] = []
    stale_entries: list[dict] = []
    for service in services:
        install_actions.append({
            "action": "install_service",
            "name": service["name"],
            "kind": service["kind"],
            "module": service.get("module"),
            "command": service.get("install_action"),
        })
        uninstall_actions.append({
            "action": "remove_service",
            "name": service["name"],
            "kind": service["kind"],
            "module": service.get("module"),
            "command": service.get("uninstall_action"),
        })
        if service.get("residual_on_profile_switch"):
            stale_entries.append({"kind": "service", "name": service["name"]})
    for asset in assets:
        install_actions.append({
            "action": "install_asset",
            "name": asset["name"],
            "kind": asset["kind"],
            "module": asset.get("module"),
            "command": asset.get("install_action"),
            "target": asset.get("installed_path"),
        })
        uninstall_actions.append({
            "action": "remove_asset",
            "name": asset["name"],
            "kind": asset["kind"],
            "module": asset.get("module"),
            "command": asset.get("uninstall_action"),
            "target": asset.get("installed_path"),
        })
        if asset.get("residual_on_profile_switch"):
            stale_entries.append({"kind": "asset", "name": asset["name"]})
    uninstall_actions.append({"action": "remove_package_payload", "scope": "staged package files"})
    uninstall_actions.append({"action": "preserve_user_data", "scope": "user config and data directory"})
    hooks = []
    for platform in platforms:
        for hook in INSTALLER_HOOKS.get(platform, []):
            if hook not in hooks:
                hooks.append(hook)
    return {
        "installer_hooks": hooks,
        "install_actions": install_actions,
        "uninstall_actions": uninstall_actions,
        "managed_entries": {
            "assets": [asset["name"] for asset in assets],
            "services": [service["name"] for service in services],
        },
        "profile_switch": {
            "owner": "installer",
            "removes_stale_assets": True,
            "removes_stale_services": True,
            "preserves_shared_entries": True,
            "preserves_user_data": True,
            "stale_entries_on_switch_away": stale_entries,
        },
    }


def signing_fields(
    root: Path,
    platforms: list[str],
    mode: str,
    signing_status: str | None,
    notarization_status: str | None,
) -> tuple[dict, dict]:
    platform = platforms[0] if len(platforms) == 1 else "+".join(platforms)
    config_rel = PLATFORM_CONFIGS.get(platform)
    release_config: dict = {}
    if config_rel and (root / config_rel).exists():
        config = load_json(root / config_rel)
        release_config["path"] = config_rel
        macos = config.get("bundle", {}).get("macOS", {})
        if isinstance(macos, dict) and "signingIdentity" in macos:
            release_config["signing_identity"] = macos.get("signingIdentity")
        if isinstance(macos, dict) and "entitlements" in macos:
            release_config["entitlements"] = macos.get("entitlements")
        if isinstance(macos, dict) and "infoPlist" in macos:
            release_config["info_plist"] = macos.get("infoPlist")
    if mode == "build":
        default_signing = "unsigned"
        default_notarization = "not_applicable" if "Macos" not in platforms else "not_run"
    else:
        default_signing = "not_built"
        default_notarization = "not_built"
    signing = {
        "status": signing_status or default_signing,
        "scope": "ci_profile_staging_artifact" if mode == "build" else "seed_only_manifest",
        "evidence": (
            "Packaging stages profile build output without running a signing step; "
            "release signing and its verification are owned by M2-10."
        ),
        "release_config": release_config,
        "handoff": "M2-10",
    }
    notarization = {
        "status": notarization_status or default_notarization,
        "scope": "ci_profile_staging_artifact" if mode == "build" else "seed_only_manifest",
        "evidence": (
            "No notarization step runs in the profile matrix; macOS release notarization "
            "is owned by M2-10."
            if "Macos" in platforms
            else "Apple notarization does not apply to this platform; status is recorded for handoff."
        ),
        "release_config": release_config,
        "handoff": "M2-10",
    }
    if signing["status"] not in SIGNING_STATUSES:
        raise PackagingError(f"invalid signing status: {signing['status']}")
    if notarization["status"] not in NOTARIZATION_STATUSES:
        raise PackagingError(f"invalid notarization status: {notarization['status']}")
    return signing, notarization


def check_bundle_artifacts(root: Path, cell: dict, bundle_path: Path, manifests: dict[str, dict], harness) -> dict:
    if not bundle_path.exists():
        raise PackagingError(f"artifact bundle is missing: {bundle_path}")
    bundle = load_json(bundle_path)
    binary_bytes = int(bundle.get("binary", {}).get("bytes", 0) or 0)
    artifacts = bundle.get("artifacts", [])
    if not bundle.get("build", {}).get("succeeded"):
        raise PackagingError(f"{cell['id']}: build did not succeed in bundle")
    if binary_bytes <= 0:
        raise PackagingError(f"{cell['id']}: compiled binary is empty in bundle")
    if not artifacts:
        raise PackagingError(f"{cell['id']}: artifact bundle is empty")
    tokens = harness.build_token_index(manifests)
    expected = harness.unit_set(cell["expected_units"])
    observed, positive = harness.infer_observed_units(bundle, cell, manifests, tokens)
    if observed != expected:
        raise PackagingError(
            f"{cell['id']}: observed inclusion list differs from independent oracle: "
            f"missing={harness.unit_list(expected - observed)} extra={harness.unit_list(observed - expected)}"
        )
    missing_positive = sorted(unit for unit in expected if not positive.get(unit))
    if missing_positive:
        raise PackagingError(
            f"{cell['id']}: expected dedicated artifacts missing: {harness.unit_list(set(missing_positive))}"
        )
    inspection = harness.inspect_bundle(cell, bundle, manifests, tokens)
    if inspection["violations"]:
        raise PackagingError(
            f"{cell['id']}: excluded artifact or permission inspection failed: "
            f"{inspection['violations']}"
        )
    return {
        "status": "pass",
        "bundle_path": bundle_path.name,
        "binary_bytes": binary_bytes,
        "artifact_count": len(artifacts),
        "observed_unit_count": len(observed),
        "expected_unit_count": len(expected),
        "excluded_artifact_violations": len(inspection["violations"]),
        "positive_include": True,
        "store_permissions": inspection["store_permissions"],
        "diff_oracle": (
            "not_applicable"
            if "expected_diff_from_full" not in cell
            else "checked_at_cross_cell_verification"
        ),
    }


def package_cell(
    root: Path,
    cell_id: str,
    *,
    mode: str,
    out_dir: Path,
    seed_json: Path,
    bundle: Path | None = None,
    frontend_dist: Path | None = None,
    binary: Path | None = None,
    packages_root: Path | None = None,
    version_override: str | None = None,
    target_override: str | None = None,
    signing_status: str | None = None,
    notarization_status: str | None = None,
) -> dict:
    root = root.resolve()
    out_dir = out_dir.resolve()
    seed_json = seed_json.resolve()
    oracle = load_oracle(root)
    cell = find_cell(oracle, cell_id)
    if mode == "build" and cell.get("group") != "build":
        raise PackagingError(f"{cell_id}: build packaging requires a build cell")
    if mode == "seed-only" and cell.get("group") == "build":
        raise PackagingError(f"{cell_id}: build cells require build packaging output")
    manifests = load_harness(root).load_manifests(
        root / "crates" / "rete-module" / "seeds" / "manifests.json"
    )
    harness = load_harness(root)
    identity = identity_snapshot(root)
    version, version_source = package_version(root, version_override)
    target = target_override or default_target(cell)
    asset_name = render_asset_name(identity["update_asset_name"], version, cell["profile"], target)
    platforms = list(cell["platforms"])
    platform = platforms[0] if len(platforms) == 1 else "/".join(platforms)
    package_format = "+".join(PACKAGE_FORMATS.get(item, "unknown") for item in platforms)

    if not seed_json.exists():
        raise PackagingError(f"{cell_id}: seed json is missing: {seed_json}")
    seed_data = load_json(seed_json)
    seed_units = sorted(
        [list(unit) for unit in seed_data.get("units", [])],
        key=lambda unit: (str(unit[0]), str(unit[1])),
    )
    expected_units = [list(unit) for unit in cell["expected_units"]]
    expected_sorted = sorted(
        expected_units,
        key=lambda unit: (str(unit[0]), str(unit[1])),
    )
    if seed_units != expected_sorted:
        raise PackagingError(
            f"{cell_id}: compiled profile seed differs from independent oracle: "
            f"seed={seed_units} oracle={expected_sorted}"
        )

    assets, services = module_assets_services(root, cell, manifests, identity)
    lifecycle = lifecycle_plan(platforms, assets, services)
    permissions = permission_summary(root, cell, manifests, harness)
    signing, notarization = signing_fields(
        root, platforms, mode, signing_status, notarization_status
    )

    packages_root = (packages_root or (out_dir / "packages")).resolve()
    stage_dir = packages_root / cell["profile"] / cell_id
    stage_path: str | None = None
    files: list[dict] = []
    included_binary: dict | None = None
    included_frontend: dict | None = None
    included_icons: list[dict] = []
    included_platform_files: list[dict] = []
    included_resources: list[dict] = []
    artifact_inspection: dict

    if mode == "build":
        if binary is None or not binary.exists() or not binary.is_file():
            raise PackagingError(f"{cell_id}: compiled binary is missing: {binary}")
        if binary.stat().st_size <= 0:
            raise PackagingError(f"{cell_id}: compiled binary is empty: {binary}")
        if frontend_dist is None or not frontend_dist.exists() or not frontend_dist.is_dir():
            raise PackagingError(f"{cell_id}: frontend dist directory is missing: {frontend_dist}")
        if bundle is None:
            raise PackagingError(f"{cell_id}: build packaging requires --bundle")
        artifact_inspection = check_bundle_artifacts(root, cell, bundle, manifests, harness)

        stage_dir = packages_root / cell["profile"] / cell_id
        if stage_dir.exists():
            shutil.rmtree(stage_dir)
        stage_dir.mkdir(parents=True, exist_ok=True)

        binary_dest = stage_dir / "payload" / "bin" / binary.name
        copied_binary = copy_path(binary, binary_dest)[0]
        try:
            binary_source = binary.resolve().relative_to(root.resolve()).as_posix()
        except ValueError:
            binary_source = binary.name
        included_binary = {
            "path": copied_binary.relative_to(stage_dir).as_posix(),
            "source": binary_source,
            "bytes": copied_binary.stat().st_size,
            "sha256": sha256_file(copied_binary),
        }
        files.append({
            "path": included_binary["path"],
            "bytes": included_binary["bytes"],
            "sha256": included_binary["sha256"],
        })

        frontend_dir = root / "client" / "dist"
        if frontend_dist is not None:
            frontend_dir = frontend_dist
        frontend_dest = stage_dir / "payload" / "frontend"
        frontend_files = copy_path(frontend_dir, frontend_dest)
        if not frontend_files:
            raise PackagingError(f"{cell_id}: frontend dist is empty: {frontend_dir}")
        frontend_rel = sorted(path.relative_to(stage_dir).as_posix() for path in frontend_files)
        frontend_bytes = sum((stage_dir / rel).stat().st_size for rel in frontend_rel)
        included_frontend = {
            "directory": "payload/frontend",
            "file_count": len(frontend_rel),
            "bytes": frontend_bytes,
            "files": frontend_rel,
        }
        for rel in frontend_rel:
            path = stage_dir / rel
            files.append({"path": rel, "bytes": path.stat().st_size, "sha256": sha256_file(path)})

        icon_list = icon_sources(root, platform) if len(platforms) == 1 else []
        if not icon_list:
            raise PackagingError(f"{cell_id}: no platform icons selected for {platform}")
        for rel_source in icon_list:
            dest = stage_dir / "payload" / "icons" / Path(rel_source).name
            copied = copy_path(root / rel_source, dest)[0]
            record = {
                "path": copied.relative_to(stage_dir).as_posix(),
                "source": rel_source,
                "bytes": copied.stat().st_size,
                "sha256": sha256_file(copied),
            }
            included_icons.append(record)
            files.append({
                "path": record["path"],
                "bytes": record["bytes"],
                "sha256": record["sha256"],
            })

        if len(platforms) == 1:
            required_platform = platform_required_files(root, platform, cell["profile"])
            for rel_source in required_platform:
                source = root / rel_source
                if not source.exists():
                    raise PackagingError(f"{cell_id}: required platform file missing: {rel_source}")
                dest = stage_dir / "payload" / "platform" / Path(rel_source).name
                copied = copy_path(source, dest)[0]
                record = {
                    "path": copied.relative_to(stage_dir).as_posix(),
                    "source": rel_source,
                    "bytes": copied.stat().st_size,
                    "sha256": sha256_file(copied),
                }
                included_platform_files.append(record)
                files.append({
                    "path": record["path"],
                    "bytes": record["bytes"],
                    "sha256": record["sha256"],
                })
            for declared in declared_resources(root, platform, cell["profile"]):
                if not declared["present"]:
                    continue
                source = root / declared["source"]
                dest = stage_dir / "payload" / "platform" / "resources" / declared["target"]
                copied = copy_path(source, dest)
                for item in copied:
                    rel = item.relative_to(stage_dir).as_posix()
                    record = {
                        "path": rel,
                        "source": declared["source"],
                        "target": declared["target"],
                        "bytes": item.stat().st_size,
                        "sha256": sha256_file(item),
                    }
                    included_resources.append(record)
                    files.append({
                        "path": rel,
                        "bytes": record["bytes"],
                        "sha256": record["sha256"],
                    })
                declared["staged"] = True
        stage_path = os.path.relpath(stage_dir, out_dir)
    else:
        artifact_inspection = {
            "status": "seed_only_no_build_artifacts",
            "binary_bytes": 0,
            "artifact_count": 0,
            "observed_unit_count": 0,
            "expected_unit_count": len(expected_units),
            "excluded_artifact_violations": 0,
            "positive_include": "seed_calculation_cells_verified_by_oracle",
            "diff_oracle": (
                "not_applicable"
                if "expected_diff_from_full" not in cell
                else "checked_at_cross_cell_verification"
            ),
        }

    seed_record = {
        "source": {
            "path": "crates/rete-module/seeds/profile_matrix.json",
            "generated_by": oracle.get("generated_by"),
            "independent_of_rust_implementation": True,
            "prd_source": oracle.get("source"),
        },
        "stage": cell["stage"],
        "profile_stage": oracle.get("profile_stages", {}).get(cell["profile"]),
        "units": expected_units,
        "unit_count": len(expected_units),
        "oracle_match": True,
        "build_features": cell.get("build_definition", {}).get("features", []),
        "test_exclusion": cell.get("exclusion"),
        "shared_retained": cell.get("shared_retained", []),
        "excluded_modules": cell.get("excluded_modules", []),
    }
    if "expected_diff_from_full" in cell:
        seed_record["expected_diff_from_full"] = cell["expected_diff_from_full"]

    manifest = {
        "schema_version": SCHEMA_VERSION,
        "manifest_kind": MANIFEST_KIND,
        "generated_by": "scripts/ci/profile_packaging.py",
        "cell_id": cell_id,
        "profile": cell["profile"],
        "platform": platform,
        "platforms": platforms,
        "stage": cell["stage"],
        "strength": cell["strength"],
        "gate": cell["strength"] == "gate",
        "criterion_4_basis": cell.get("criterion_4_basis"),
        "package": {
            "mode": mode,
            "artifact_status": (
                "staged_profile_build_output"
                if mode == "build"
                else "seed_only_requires_platform_build"
            ),
            "version": version,
            "version_source": version_source,
            "target": target,
            "target_kind": "platform-cell" if target == default_target(cell) else "explicit",
            "asset_name_template": identity["update_asset_name"],
            "asset_name": asset_name,
            "format": package_format,
            "stage_path": stage_path,
            "directory": f"{cell['profile']}/{cell_id}",
            "output_path": (
                os.path.relpath(stage_dir / "payload", out_dir) if stage_path is not None else None
            ),
            "native_installer_built": False,
            "native_installer_note": (
                "The profile matrix stages the real compiled profile build output; "
                "native installers and release packaging require platform release builds."
            ),
        },
        "identifier_source": identity,
        "seed": seed_record,
        "included": {
            "binary": included_binary,
            "frontend": included_frontend,
            "icons": included_icons,
            "platform_files": included_platform_files,
            "resources": included_resources,
            "assets": assets,
            "services": services,
            "files": files,
        },
        "permissions": permissions,
        "lifecycle": lifecycle,
        "signing": signing,
        "notarization": notarization,
        "artifact_inspection": artifact_inspection,
        "platform_build_evidence": {
            "staging_artifact": mode == "build",
            "native_installer_built": False,
            "signing_or_notarization_performed": False,
            "note": (
                "Staging output is produced from the real profile build in the matrix cell. "
                "Disseminable installers (NSIS/DMG/DEB/APK/IPA), code signing, and macOS "
                "notarization require the platform release build owned by M2-10."
            ),
        },
    }

    out_dir.mkdir(parents=True, exist_ok=True)
    manifest_path = out_dir / MANIFEST_NAME
    write_json(manifest_path, manifest)
    if stage_dir.exists():
        write_json(stage_dir / MANIFEST_NAME, manifest)
    return manifest


def resolve_stage_dir(manifest_path: Path, manifest: dict) -> Path | None:
    if not isinstance(manifest, dict):
        return None
    package = manifest.get("package")
    if not isinstance(package, dict):
        return None
    stage_path = package.get("stage_path")
    if stage_path is None or stage_path == "":
        return None
    if not isinstance(stage_path, str):
        raise TypeError("package.stage_path must be a string")
    if "\x00" in stage_path:
        raise ValueError("package.stage_path contains a null byte")
    path = Path(stage_path.replace("\\", "/"))
    if not path.is_absolute():
        path = (manifest_path.parent / path).resolve()
    return path


def safe_entry_name(name: str) -> str:
    return re.sub(r"[^A-Za-z0-9._-]+", "_", name)


def lifecycle_state_path(state_root: Path) -> Path:
    return state_root / "installer-state.json"


def load_lifecycle_state(state_root: Path) -> dict:
    path = lifecycle_state_path(state_root)
    if not path.exists():
        return {
            "schema_version": 1,
            "active": None,
            "installed": {"assets": [], "services": []},
        }
    return load_json(path)


def entry_marker(state_root: Path, kind: str, name: str) -> Path:
    return state_root / "installed" / kind / safe_entry_name(name)


def manifest_entries(manifest: dict) -> dict[str, list[str]]:
    managed = manifest.get("lifecycle", {}).get("managed_entries", {})
    return {
        "assets": sorted(str(name) for name in managed.get("assets", [])),
        "services": sorted(str(name) for name in managed.get("services", [])),
    }


def lifecycle_install(state_root: Path, manifest: dict) -> dict:
    state_root.mkdir(parents=True, exist_ok=True)
    state = load_lifecycle_state(state_root)
    previous_active = state.get("active")
    previous_entries = state.get("installed", {"assets": [], "services": []})
    new_entries = manifest_entries(manifest)
    mode = "install"
    if previous_active and (
        previous_active.get("profile") != manifest.get("profile")
        or previous_active.get("cell_id") != manifest.get("cell_id")
    ):
        mode = "switch"
    removed_stale_assets: list[str] = []
    removed_stale_services: list[str] = []
    for kind, removed in (
        ("assets", removed_stale_assets),
        ("services", removed_stale_services),
    ):
        previous = set(previous_entries.get(kind, []))
        current = set(new_entries.get(kind, []))
        for name in sorted(previous - current):
            marker = entry_marker(state_root, kind, name)
            if marker.exists():
                marker.unlink()
            removed.append(name)
    installed_assets: list[str] = []
    installed_services: list[str] = []
    for kind, installed in (
        ("assets", installed_assets),
        ("services", installed_services),
    ):
        for name in new_entries.get(kind, []):
            marker = entry_marker(state_root, kind, name)
            marker.parent.mkdir(parents=True, exist_ok=True)
            marker.write_text(
                json.dumps({
                    "name": name,
                    "profile": manifest.get("profile"),
                    "cell_id": manifest.get("cell_id"),
                }, ensure_ascii=True) + "\n",
                encoding="utf-8",
            )
            installed.append(name)
    active = {
        "profile": manifest.get("profile"),
        "platform": manifest.get("platform"),
        "cell_id": manifest.get("cell_id"),
        "asset_name": manifest.get("package", {}).get("asset_name"),
        "asset_name_template": manifest.get("package", {}).get("asset_name_template"),
    }
    state = {
        "schema_version": 1,
        "active": active,
        "installed": new_entries,
        "last_transition": {
            "mode": mode,
            "removed_stale_assets": removed_stale_assets,
            "removed_stale_services": removed_stale_services,
            "preserves_user_data": True,
        },
    }
    write_json(lifecycle_state_path(state_root), state)
    return {
        "mode": mode,
        "removed_stale_assets": removed_stale_assets,
        "removed_stale_services": removed_stale_services,
        "installed_assets": installed_assets,
        "installed_services": installed_services,
        "preserved_user_data": True,
        "active": active,
    }


def lifecycle_uninstall(state_root: Path) -> dict:
    state = load_lifecycle_state(state_root)
    entries = state.get("installed", {"assets": [], "services": []})
    removed_assets: list[str] = []
    removed_services: list[str] = []
    for kind, removed in (
        ("assets", removed_assets),
        ("services", removed_services),
    ):
        for name in entries.get(kind, []):
            marker = entry_marker(state_root, kind, name)
            if marker.exists():
                marker.unlink()
            removed.append(name)
    state = {
        "schema_version": 1,
        "active": None,
        "installed": {"assets": [], "services": []},
        "last_transition": {
            "mode": "uninstall",
            "removed_assets": removed_assets,
            "removed_services": removed_services,
            "preserves_user_data": True,
        },
    }
    write_json(lifecycle_state_path(state_root), state)
    return {
        "mode": "uninstall",
        "removed_assets": removed_assets,
        "removed_services": removed_services,
        "preserved_user_data": True,
    }


def stub_manifest_for_cell(root: Path, cell: dict, manifests: dict[str, dict], identity: dict) -> dict:
    assets, services = module_assets_services(root, cell, manifests, identity)
    return {
        "cell_id": cell["id"],
        "profile": cell["profile"],
        "platform": "/".join(cell["platforms"]),
        "package": {
            "asset_name": cell["id"],
            "asset_name_template": identity["update_asset_name"],
        },
        "lifecycle": lifecycle_plan(cell["platforms"], assets, services),
    }


def simulate_lifecycle_checks(root: Path, oracle: dict, manifests: dict[str, dict], identity: dict) -> list[str]:
    problems: list[str] = []
    with tempfile.TemporaryDirectory() as directory:
        state_root = Path(directory)
        user_data = state_root / "user-data" / "config.toml"
        user_data.parent.mkdir(parents=True)
        user_data.write_text("preserve-me\n", encoding="utf-8")
        for platform, full_id, controller_id, agent_id in (
            ("Windows", "full-windows", "controller-windows", "agent-windows"),
            ("Macos", "full-macos", "controller-macos", "agent-macos"),
        ):
            full = stub_manifest_for_cell(root, find_cell(oracle, full_id), manifests, identity)
            controller = stub_manifest_for_cell(root, find_cell(oracle, controller_id), manifests, identity)
            agent = stub_manifest_for_cell(root, find_cell(oracle, agent_id), manifests, identity)
            full_entries = manifest_entries(full)
            controller_entries = manifest_entries(controller)
            agent_entries = manifest_entries(agent)
            if not full_entries["assets"] and not full_entries["services"]:
                problems.append(f"{platform}: full profile has no lifecycle assets/services")
            if controller_entries["assets"] or controller_entries["services"]:
                problems.append(
                    f"{platform}: controller profile unexpectedly has host-only lifecycle entries: "
                    f"{controller_entries}"
                )
            if agent_entries["assets"] or agent_entries["services"]:
                problems.append(
                    f"{platform}: agent profile unexpectedly has host-only lifecycle entries: "
                    f"{agent_entries}"
                )
            lifecycle_uninstall(state_root)
            first = lifecycle_install(state_root, full)
            if first["mode"] != "install":
                problems.append(f"{platform}: fresh full install mode={first['mode']}")
            switch = lifecycle_install(state_root, controller)
            if switch["mode"] != "switch":
                problems.append(f"{platform}: full->controller was not a profile switch")
            if set(switch["removed_stale_services"]) != set(full_entries["services"]):
                problems.append(
                    f"{platform}: full->controller stale services not removed: {switch}"
                )
            if set(switch["removed_stale_assets"]) != set(full_entries["assets"]):
                problems.append(
                    f"{platform}: full->controller stale assets not removed: {switch}"
                )
            for kind, names in (
                ("assets", full_entries["assets"]),
                ("services", full_entries["services"]),
            ):
                for name in names:
                    if entry_marker(state_root, kind, name).exists():
                        problems.append(
                            f"{platform}: residual {kind[:-1]} marker left after profile switch: {name}"
                        )
            lifecycle_install(state_root, agent)
            back = lifecycle_install(state_root, full)
            if set(back["installed_assets"]) != set(full_entries["assets"]) or set(
                back["installed_services"]
            ) != set(full_entries["services"]):
                problems.append(f"{platform}: switching back to full did not reinstall entries")
            uninstall = lifecycle_uninstall(state_root)
            if set(uninstall["removed_assets"]) != set(full_entries["assets"]) or set(
                uninstall["removed_services"]
            ) != set(full_entries["services"]):
                problems.append(f"{platform}: uninstall did not remove all managed entries")
            leftovers = [
                path.as_posix()
                for path in (state_root / "installed").rglob("*")
                if path.is_file()
            ]
            if leftovers:
                problems.append(f"{platform}: installer markers remain after uninstall: {leftovers}")
            if not user_data.exists() or user_data.read_text(encoding="utf-8") != "preserve-me\n":
                problems.append(f"{platform}: profile switch or uninstall removed user data")
    return problems


def _is_canonical_stage_relpath(rel: str) -> bool:
    if not rel or rel in {".", ".."} or "\\" in rel or "\x00" in rel:
        return False
    if rel.startswith("/") or rel.endswith("/"):
        return False
    parts = rel.split("/")
    if any(part in {"", ".", ".."} for part in parts):
        return False
    if len(parts[0]) >= 2 and parts[0][1] == ":":
        return False
    return True


def manifest_file_index(manifest: dict, manifest_path: Path) -> list[str]:
    problems: list[str] = []
    if not isinstance(manifest, dict):
        return ["build manifest must be an object"]
    package_value = manifest.get("package")
    if isinstance(package_value, dict):
        package = package_value
        try:
            stage_dir = resolve_stage_dir(manifest_path, manifest)
        except (OSError, TypeError, ValueError):
            problems.append("staged package directory path is invalid")
            return problems
    else:
        problems.append("build manifest package must be an object")
        package = {}
        stage_dir = None
    if package.get("mode") == "seed-only":
        if stage_dir is not None:
            problems.append("seed-only manifest must not stage package files")
        if not isinstance(manifest.get("included"), dict):
            problems.append("build manifest included must be an object")
        return problems
    if stage_dir is None or not stage_dir.is_dir():
        problems.append("staged package directory is missing")
        return problems
    included_value = manifest.get("included")
    if isinstance(included_value, dict):
        included = included_value
    else:
        problems.append("build manifest included must be an object")
        included = {}
    raw_files = included.get("files", [])
    listed: list[tuple[str, dict]] = []
    validated: set[str] = set()
    seen: set[str] = set()
    if not isinstance(raw_files, list):
        problems.append("build manifest included.files must be a list")
    else:
        for index, item in enumerate(raw_files):
            if not isinstance(item, dict):
                problems.append(f"staged file entry at index {index} must be an object")
                continue
            rel = item.get("path")
            if not isinstance(rel, str) or not rel:
                problems.append(f"staged file entry at index {index} has invalid path")
                continue
            if not _is_canonical_stage_relpath(rel):
                problems.append(f"unsafe staged file path: {rel}")
                continue
            if rel in seen:
                problems.append(f"duplicate staged file path: {rel}")
                continue
            seen.add(rel)
            listed.append((rel, item))
        if not raw_files:
            problems.append("build manifest has no staged files")
    for rel, item in listed:
        size = item.get("bytes")
        if isinstance(size, bool) or not isinstance(size, int) or size < 0:
            problems.append(f"invalid staged file size: {rel}")
            continue
        expected_sha = item.get("sha256")
        if not isinstance(expected_sha, str) or not expected_sha:
            problems.append(f"invalid staged file sha256: {rel}")
            continue
        path = stage_dir / rel
        try:
            if not path.is_file():
                problems.append(f"staged file is missing: {rel}")
                continue
            actual_size = path.stat().st_size
            actual_sha = sha256_file(path)
        except OSError:
            problems.append(f"staged file is unreadable: {rel}")
            continue
        matched = True
        if actual_size != size:
            problems.append(f"staged file size drift: {rel}")
            matched = False
        if actual_sha != expected_sha:
            problems.append(f"staged file sha256 drift: {rel}")
            matched = False
        if matched:
            validated.add(rel)
    for key in ("binary", "frontend"):
        if key not in included or included.get(key) is None:
            problems.append(f"build manifest missing included.{key}")
    if not included.get("icons"):
        problems.append("build manifest missing included.icons")
    binary = included.get("binary")
    if "binary" in included and binary is not None:
        if not isinstance(binary, dict):
            problems.append("build manifest included.binary must be an object")
        else:
            binary_rel = binary.get("path")
            if not isinstance(binary_rel, str) or not _is_canonical_stage_relpath(binary_rel):
                problems.append("staged binary path is unsafe")
            else:
                try:
                    path = stage_dir / binary_rel
                    if not path.is_file() or path.stat().st_size <= 0:
                        problems.append("staged binary is missing or empty")
                    elif binary_rel not in validated:
                        problems.append(
                            f"staged binary path is not indexed in included.files: {binary_rel}"
                        )
                except OSError:
                    problems.append("staged binary is missing or empty")
    frontend = included.get("frontend")
    if "frontend" in included and frontend is not None:
        if not isinstance(frontend, dict):
            problems.append("build manifest included.frontend must be an object")
        else:
            frontend_files = frontend.get("files")
            if not isinstance(frontend_files, list):
                problems.append("build manifest included.frontend.files must be a list")
            else:
                for rel in frontend_files:
                    if not isinstance(rel, str) or not _is_canonical_stage_relpath(rel):
                        problems.append("staged frontend file path is unsafe")
                        continue
                    try:
                        if not (stage_dir / rel).is_file():
                            problems.append(f"staged frontend file missing: {rel}")
                        elif rel not in validated:
                            problems.append(
                                f"staged frontend file path is not indexed in included.files: {rel}"
                            )
                    except OSError:
                        problems.append(f"staged frontend file missing: {rel}")
    return problems


def validate_manifest(
    root: Path,
    oracle: dict,
    cell: dict,
    manifest: dict,
    manifest_path: Path,
    manifests: dict[str, dict],
    identity: dict,
    harness,
) -> list[str]:
    if not isinstance(manifest, dict):
        return ["build manifest must be an object"]
    problems: list[str] = []

    def require(condition: bool, message: str) -> None:
        if not condition:
            problems.append(message)

    def as_dict(value) -> dict:
        return value if isinstance(value, dict) else {}

    require(manifest.get("schema_version") == SCHEMA_VERSION, "schema_version must be 1")
    require(manifest.get("manifest_kind") == MANIFEST_KIND, "manifest_kind mismatch")
    require(manifest.get("cell_id") == cell["id"], "cell_id mismatch")
    require(manifest.get("profile") == cell["profile"], "profile mismatch")
    require(manifest.get("platforms") == cell["platforms"], "platforms mismatch")
    require(manifest.get("stage") == cell["stage"], "stage mismatch")
    require(manifest.get("strength") == cell["strength"], "strength mismatch")
    require(manifest.get("gate") == (cell["strength"] == "gate"), "gate flag mismatch")

    expected_mode = "build" if cell.get("group") == "build" else "seed-only"
    package_value = manifest.get("package")
    if isinstance(package_value, dict):
        package = package_value
        version_ok = True
        try:
            version, _ = package_version(root)
        except (OSError, PackagingError, ValueError):
            require(False, "package version could not be resolved")
            version_ok = False
            version = ""
        require(package.get("mode") == expected_mode, f"package.mode must be {expected_mode}")
        if version_ok:
            require(package.get("version") == version, "package.version differs from repository version")
        asset_name = package.get("asset_name")
        target = package.get("target")
        if not isinstance(target, str):
            require(False, "package.target must be a string")
        elif version_ok:
            try:
                expected_asset_name = render_asset_name(
                    identity["update_asset_name"], version, cell["profile"], target
                )
            except PackagingError as error:
                require(False, f"package asset_name is invalid: {error}")
            else:
                require(
                    asset_name == expected_asset_name,
                    "asset_name does not match update asset template",
                )
        if isinstance(asset_name, str):
            require(f"_{cell['profile']}_" in asset_name, "asset_name must include profile ID")
        else:
            require(False, "package.asset_name must be a string")
        require(package.get("asset_name_template") == identity["update_asset_name"], "asset_name_template mismatch")
        require(package.get("format") == "+".join(PACKAGE_FORMATS.get(item, "unknown") for item in cell["platforms"]), "package format mismatch")
        require(package.get("directory") == f"{cell['profile']}/{cell['id']}", "package directory must be profile/cell scoped")
        if expected_mode == "build":
            require(package.get("artifact_status") == "staged_profile_build_output", "artifact_status mismatch")
            require(package.get("native_installer_built") is False, "staging must not claim native installer evidence")
        else:
            require(package.get("artifact_status") == "seed_only_requires_platform_build", "seed-only artifact_status mismatch")

    identifier = as_dict(manifest.get("identifier_source"))
    require(identifier.get("path") == identity["path"], "identifier source path mismatch")
    require(identifier.get("sha256") == identity["sha256"], "identifier source sha256 drift")
    for field in (
        "product_name", "bundle_id", "application_id", "data_path",
        "service_identifier", "virtual_device_identifier", "default_server",
        "update_channel_prefix", "update_asset_name",
    ):
        require(identifier.get(field) == identity[field], f"identifier_source.{field} mismatch")
    tauri_config = as_dict(identifier.get("tauri_config"))
    require(tauri_config.get("product_name_matches") is True, "tauri productName mismatch")
    require(tauri_config.get("identifier_matches") is True, "tauri identifier mismatch")

    seed = as_dict(manifest.get("seed"))
    expected_units = [list(unit) for unit in cell["expected_units"]]
    require(seed.get("stage") == cell["stage"], "seed.stage mismatch")
    require(seed.get("profile_stage") == oracle.get("profile_stages", {}).get(cell["profile"]), "seed.profile_stage mismatch")
    require(seed.get("units") == expected_units, "seed units differ from independent oracle")
    require(seed.get("unit_count") == len(expected_units), "seed unit_count mismatch")
    require(seed.get("oracle_match") is True, "seed.oracle_match must be true")
    seed_source = as_dict(seed.get("source"))
    require(seed_source.get("independent_of_rust_implementation") is True, "seed source must be independent oracle")
    require(seed_source.get("path") == "crates/rete-module/seeds/profile_matrix.json", "seed source path mismatch")
    require(seed.get("shared_retained") == cell.get("shared_retained", []), "seed shared_retained mismatch")
    require(seed.get("excluded_modules") == cell.get("excluded_modules", []), "seed excluded_modules mismatch")
    require(seed.get("build_features") == cell.get("build_definition", {}).get("features", []), "seed build_features mismatch")
    require(seed.get("test_exclusion") == cell.get("exclusion"), "seed test_exclusion mismatch")
    if "expected_diff_from_full" in cell:
        require(seed.get("expected_diff_from_full") == cell["expected_diff_from_full"], "seed expected_diff_from_full mismatch")

    expected_assets, expected_services = module_assets_services(root, cell, manifests, identity)
    included_value = manifest.get("included")
    if isinstance(included_value, dict):
        require(included_value.get("assets") == expected_assets, "included assets differ from seed-derived packaging assets")
        require(included_value.get("services") == expected_services, "included services differ from seed-derived packaging services")

    lifecycle = as_dict(manifest.get("lifecycle"))
    managed_entries = as_dict(lifecycle.get("managed_entries"))
    profile_switch = as_dict(lifecycle.get("profile_switch"))
    require(managed_entries.get("assets") == [item["name"] for item in expected_assets], "lifecycle managed assets mismatch")
    require(managed_entries.get("services") == [item["name"] for item in expected_services], "lifecycle managed services mismatch")
    require(profile_switch.get("removes_stale_assets") is True, "profile switch must remove stale assets")
    require(profile_switch.get("removes_stale_services") is True, "profile switch must remove stale services")
    require(profile_switch.get("preserves_user_data") is True, "profile switch must preserve user data")
    expected_lifecycle = lifecycle_plan(cell["platforms"], expected_assets, expected_services)
    require(lifecycle.get("installer_hooks") == expected_lifecycle["installer_hooks"], "installer_hooks mismatch")
    require(lifecycle.get("install_actions") == expected_lifecycle["install_actions"], "install_actions mismatch")
    require(lifecycle.get("uninstall_actions") == expected_lifecycle["uninstall_actions"], "uninstall_actions mismatch")
    require(lifecycle.get("profile_switch") == expected_lifecycle["profile_switch"], "profile_switch plan mismatch")
    if cell["profile"] in {"controller", "agent"}:
        require(not expected_assets and not expected_services, f"{cell['profile']} profile must not carry host-only lifecycle entries")

    expected_permissions = permission_summary(root, cell, manifests, harness)
    permissions = as_dict(manifest.get("permissions"))
    store = as_dict(permissions.get("store"))
    require(permissions.get("store_platform") == expected_permissions["store_platform"], "store_platform flag mismatch")
    require(store.get("expected") == expected_permissions["store"]["expected"], "store expected permissions mismatch")
    require(store.get("actual") == expected_permissions["store"]["actual"], "store actual permissions mismatch")
    require(permissions.get("module_expected") == expected_permissions["module_expected"], "module expected permissions mismatch")
    if cell["strength"] == "gate":
        require(store.get("ok") == expected_permissions["store"]["ok"], "gate store permission comparison mismatch")
        require(not store.get("missing") and not store.get("extra"), "gate store permissions must match declarations")

    for key, allowed in (("signing", SIGNING_STATUSES), ("notarization", NOTARIZATION_STATUSES)):
        record = as_dict(manifest.get(key))
        status = record.get("status")
        require(isinstance(status, str) and status in allowed, f"{key}.status invalid")
        require(bool(record.get("scope")), f"{key}.scope missing")
        require(bool(record.get("evidence")), f"{key}.evidence missing")
        require(bool(record.get("handoff")), f"{key}.handoff missing")

    inspection = as_dict(manifest.get("artifact_inspection"))
    if expected_mode == "build":
        require(inspection.get("status") == "pass", "build artifact inspection must pass")
        binary_bytes = inspection.get("binary_bytes")
        require(
            isinstance(binary_bytes, int) and not isinstance(binary_bytes, bool) and binary_bytes > 0,
            "build inspection binary_bytes must be positive",
        )
        artifact_count = inspection.get("artifact_count")
        require(
            isinstance(artifact_count, int) and not isinstance(artifact_count, bool) and artifact_count > 0,
            "build inspection artifact_count must be positive",
        )
        require(inspection.get("excluded_artifact_violations") == 0, "build inspection violations must be 0")
        require(inspection.get("positive_include") is True, "build inspection positive include must pass")
        require(inspection.get("expected_unit_count") == len(expected_units), "build inspection expected unit count mismatch")
        require(inspection.get("observed_unit_count") == len(expected_units), "build inspection observed unit count mismatch")
        bundle_rel = inspection.get("bundle_path")
        bundle_ok = False
        if isinstance(bundle_rel, str) and bundle_rel:
            try:
                bundle_ok = (manifest_path.parent / bundle_rel).is_file()
            except (OSError, ValueError):
                bundle_ok = False
        require(bundle_ok, "build inspection bundle path missing")
        avoid_false_gate = as_dict(manifest.get("platform_build_evidence"))
        require(avoid_false_gate.get("native_installer_built") is False, "staging must not claim native installer built")
        require(avoid_false_gate.get("signing_or_notarization_performed") is False, "staging must not claim signing evidence")
    else:
        require(inspection.get("status") == "seed_only_no_build_artifacts", "seed-only inspection status mismatch")
        require(inspection.get("positive_include") == "seed_calculation_cells_verified_by_oracle", "seed-only positive inclusion marker mismatch")

    problems.extend(manifest_file_index(manifest, manifest_path))
    return problems


def check_collisions(manifests: list[tuple[Path, dict]]) -> list[str]:
    problems: list[str] = []
    directories: dict[str, str] = {}
    profile_targets: dict[tuple[str, str], str] = {}
    for _path, manifest in manifests:
        if not isinstance(manifest, dict):
            continue
        package = manifest.get("package")
        if not isinstance(package, dict):
            continue
        cell_id = manifest.get("cell_id")
        profile = manifest.get("profile")
        directory = package.get("directory")
        target = package.get("target")
        asset_name = package.get("asset_name")
        if not all(
            isinstance(value, str)
            for value in (cell_id, profile, directory, target, asset_name)
        ):
            continue
        if directory in directories and directories[directory] != cell_id:
            problems.append(f"package directory collision: {directory} ({directories[directory]} vs {cell_id})")
        directories[directory] = cell_id
        key = (profile, target)
        if key in profile_targets and profile_targets[key] != asset_name:
            problems.append(f"profile/target asset name collision: {key}")
        profile_targets[key] = asset_name
    for (profile_a, target), name_a in profile_targets.items():
        for (profile_b, target_b), name_b in profile_targets.items():
            if profile_a != profile_b and target == target_b and name_a == name_b:
                problems.append(
                    f"asset name collision across profiles {profile_a}/{profile_b} for target {target}"
                )
    return problems


def verify_artifacts(
    root: Path,
    cells_root: Path,
    cell_ids: list[str] | None = None,
    allow_missing: bool = False,
) -> list[str]:
    root = root.resolve()
    cells_root = cells_root.resolve()
    oracle = load_oracle(root)
    manifests_map = load_harness(root).load_manifests(
        root / "crates" / "rete-module" / "seeds" / "manifests.json"
    )
    harness = load_harness(root)
    identity = identity_snapshot(root)
    problems: list[str] = []
    selected = cell_ids or [cell["id"] for cell in oracle["cells"]]
    loaded: list[tuple[Path, dict, dict]] = []
    for cell_id in selected:
        try:
            cell = find_cell(oracle, cell_id)
        except PackagingError as error:
            problems.append(str(error))
            continue
        cell_dir = cells_root / cell_id
        manifest_path = cell_dir / MANIFEST_NAME
        if not manifest_path.exists():
            if not allow_missing:
                problems.append(f"{cell_id}: packaging manifest missing: {manifest_path}")
            continue
        try:
            manifest = load_json(manifest_path)
        except Exception as error:  # noqa: BLE001
            problems.append(f"{cell_id}: cannot read packaging manifest: {error}")
            continue
        problems.extend(
            f"{cell_id}: {problem}"
            for problem in validate_manifest(
                root, oracle, cell, manifest, manifest_path, manifests_map, identity, harness
            )
        )
        loaded.append((manifest_path, manifest, cell))

    problems.extend(check_collisions([(path, manifest) for path, manifest, _cell in loaded]))
    if not problems:
        problems.extend(simulate_lifecycle_checks(root, oracle, manifests_map, identity))

    tokens = harness.build_token_index(manifests_map)
    observed_by_cell: dict[str, set[tuple[str, str]]] = {}
    bundles: dict[str, tuple[dict, Path]] = {}
    for _manifest_path, manifest, cell in loaded:
        if cell.get("group") != "build":
            continue
        bundle_path = cells_root / cell["id"] / "bundle.json"
        if not bundle_path.exists():
            problems.append(f"{cell['id']}: artifact bundle missing: {bundle_path}")
            continue
        bundle = load_json(bundle_path)
        bundles[cell["id"]] = (bundle, bundle_path)
        observed, _positive = harness.infer_observed_units(bundle, cell, manifests_map, tokens)
        observed_by_cell[cell["id"]] = observed
    for _manifest_path, manifest, cell in loaded:
        if cell.get("group") != "build":
            continue
        if cell["id"] not in bundles:
            continue
        bundle, _bundle_path = bundles[cell["id"]]
        expected = harness.unit_set(cell["expected_units"])
        observed = observed_by_cell[cell["id"]]
        if observed != expected:
            problems.append(
                f"{cell['id']}: observed units differ from oracle: "
                f"missing={harness.unit_list(expected - observed)} extra={harness.unit_list(observed - expected)}"
            )
        full_observed = None
        if "expected_diff_from_full" in cell:
            platform_suffix = cell["id"].rsplit("-", 1)[-1]
            full_id = f"full-{platform_suffix}"
            full_cell = find_cell(oracle, full_id)
            if full_id in bundles:
                full_bundle, _ = bundles[full_id]
                full_observed, _ = harness.infer_observed_units(
                    full_bundle, full_cell, manifests_map, tokens
                )
            elif cell_ids is None:
                problems.append(f"{cell['id']}: full reference bundle {full_id} missing for diff oracle")
        inspection = harness.inspect_bundle(
            cell, bundle, manifests_map, tokens, observed_full=full_observed
        )
        if inspection["violations"]:
            problems.append(f"{cell['id']}: excluded artifact violations: {inspection['violations']}")
        if full_observed is not None and not inspection.get("diff_ok"):
            problems.append(
                f"{cell['id']}: diff from full differs from oracle: "
                f"expected={cell.get('expected_diff_from_full')} observed={inspection.get('observed_diff_from_full')}"
            )
        if not all(inspection.get("positive_by_unit", {}).get(unit) for unit in expected):
            problems.append(f"{cell['id']}: positive inclusion check failed")
        store_platform = bool(set(cell["platforms"]) & harness.STORE_PLATFORMS)
        if store_platform:
            expected_store = harness.expected_store_permissions(cell, manifests_map)
            actual_store = harness.parse_repo_store_permissions(
                root, cell["platforms"], cell.get("profile")
            ) or {}
            actual_store = {
                key: value
                for key, value in actual_store.items()
                if key in expected_store or key in harness.STORE_PERMISSION_ALIASES
            }
            missing = sorted(set(expected_store) - set(actual_store))
            extra = sorted(set(actual_store) - set(expected_store))
            if missing or extra:
                if cell["strength"] == "gate":
                    problems.append(
                        f"{cell['id']}: store permission mismatch missing={missing} extra={extra}"
                    )
                else:
                    # Deferred cells record the comparison without blocking the M2 gate.
                    pass
    return problems


def validate_contract(root: Path) -> tuple[list[str], dict]:
    problems: list[str] = []
    oracle = load_oracle(root)
    manifests = load_harness(root).load_manifests(
        root / "crates" / "rete-module" / "seeds" / "manifests.json"
    )
    harness = load_harness(root)
    identity = identity_snapshot(root)

    if oracle.get("stage") != "M2":
        problems.append(f"oracle stage is {oracle.get('stage')!r}, expected 'M2'")
    if oracle.get("profile_stages") != {profile: "M2" for profile in oracle.get("profile_stages", {})}:
        problems.append(f"profile stages are not all M2: {oracle.get('profile_stages')}")
    counts = oracle.get("counts", {})
    if counts != {
        "cells": 19,
        "build_cells": 15,
        "seed_calc_cells": 4,
        "gate_strength_cells": 12,
        "deferred_cells": 7,
    }:
        problems.append(f"oracle counts mismatch: {counts}")
    gate_cells = {cell["id"] for cell in oracle.get("cells", []) if cell.get("strength") == "gate"}
    if gate_cells != M2_GATE_CELLS:
        problems.append(
            f"M2 gate cell set mismatch: missing={sorted(M2_GATE_CELLS - gate_cells)} "
            f"extra={sorted(gate_cells - M2_GATE_CELLS)}"
        )

    generator_path = root / "crates" / "rete-module" / "scripts" / "generate_profile_matrix.py"
    spec = importlib.util.spec_from_file_location(f"profile_matrix_generator_{abs(hash(str(root)))}", generator_path)
    if spec is None or spec.loader is None:
        problems.append("cannot load profile matrix generator")
        entries: dict = {}
        stages: dict = {}
    else:
        generator = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(generator)
        _modules, entries, stages, _deps = generator.parse_prd(root)
        if any(stage != 2 for stage in stages.values()):
            problems.append(f"PRD-1 profile stage table is not M2: {stages}")
        all_units = {
            (unit[0], unit[1])
            for cell in oracle.get("cells", [])
            for unit in cell.get("expected_units", [])
        }
        m3_plus = [module for module, entry in entries.items() if entry["entry_stage"] > 2]
        if not m3_plus:
            problems.append("entry table has no M3+ modules to verify stage filtering")
        for module in m3_plus:
            present = any(module == unit_module for unit_module, _ in all_units)
            if present:
                problems.append(f"M3+ module {module} entered an M2 seed despite the stage filter")

    profile_rs = (root / "crates" / "rete-module" / "src" / "profile.rs").read_text(encoding="utf-8")
    if not re.search(r"pub const CURRENT_STAGE:\s*Stage\s*=\s*Stage\(2\);", profile_rs):
        problems.append("profile.rs CURRENT_STAGE is not Stage(2)")
    if not re.search(r"pub const GATE_CELL_COUNT:\s*usize\s*=\s*12;", profile_rs):
        problems.append("profile.rs GATE_CELL_COUNT is not 12")
    if not re.search(r"pub const DEFERRED_CELL_COUNT:\s*usize\s*=\s*7;", profile_rs):
        problems.append("profile.rs DEFERRED_CELL_COUNT is not 7")

    if not identity["tauri_config"]["product_name_matches"]:
        problems.append("tauri.conf.json productName drifts from base identity")
    if not identity["tauri_config"]["identifier_matches"]:
        problems.append("tauri.conf.json identifier drifts from base identity")
    template = identity["update_asset_name"]
    for token in ("{version}", "{profile}", "{target}"):
        if template.count(token) != 1:
            problems.append(f"update_asset_name template missing {token} exactly once")
    if not problems:
        version, _ = package_version(root)
        targets = ("windows", "macos", "linux", "android", "ios")
        names_by_target: dict[str, set[str]] = {target: set() for target in targets}
        for profile in ("full", "controller", "agent"):
            for target in targets:
                try:
                    name = render_asset_name(template, version, profile, target)
                except PackagingError as error:
                    problems.append(str(error))
                    continue
                if f"_{profile}_" not in name:
                    problems.append(f"asset name {name} does not include profile {profile}")
                names_by_target[target].add(name)
        for target, names in names_by_target.items():
            if len(names) != 3:
                problems.append(f"asset name collision across profiles for {target}: {sorted(names)}")

    hook_expectations = {
        "client/src-tauri/windows/hooks.nsh": ("--uninstall", "--uninstall-vdd"),
        "client/src-tauri/src/uninstall.rs": ("PrivilegedHelperTools", "tccutil"),
        "client/src-tauri/linux/prerm": ("start-stop-daemon",),
    }
    for rel, tokens in hook_expectations.items():
        hook_path = root / rel
        if not hook_path.exists():
            problems.append(f"installer lifecycle hook missing: {rel}")
            continue
        hook_text = hook_path.read_text(encoding="utf-8", errors="replace")
        for token in tokens:
            if token not in hook_text:
                problems.append(f"installer lifecycle hook {rel} missing {token}")
    for platform in ("Windows", "Macos", "Linux"):
        for profile in ("full", "controller", "agent"):
            for rel in platform_required_files(root, platform, profile):
                if not (root / rel).exists():
                    problems.append(f"required packaging file missing: {rel}")
        icons = icon_sources(root, platform)
        if not icons:
            problems.append(f"no icons declared for {platform}")
        for icon in icons:
            if Path(icon).suffix.lower() not in ICON_SUFFIXES[platform]:
                problems.append(f"icon {icon} has wrong platform suffix for {platform}")

    for cell in oracle.get("cells", []):
        if cell["group"] != "build":
            continue
        expected_assets, expected_services = module_assets_services(
            root, cell, manifests, identity
        )
        lifecycle = lifecycle_plan(cell["platforms"], expected_assets, expected_services)
        stale = {
            (entry["kind"], entry["name"])
            for entry in lifecycle["profile_switch"]["stale_entries_on_switch_away"]
        }
        for service in expected_services:
            if service.get("residual_on_profile_switch") and ("service", service["name"]) not in stale:
                problems.append(f"{cell['id']}: residual service missing from switch plan")
        for asset in expected_assets:
            if asset.get("residual_on_profile_switch") and ("asset", asset["name"]) not in stale:
                problems.append(f"{cell['id']}: residual asset missing from switch plan")
        if cell["strength"] == "gate" and bool(set(cell["platforms"]) & harness.STORE_PLATFORMS):
            expected_store = harness.expected_store_permissions(cell, manifests)
            actual_store = harness.parse_repo_store_permissions(
                root, cell["platforms"], cell.get("profile")
            ) or {}
            actual_store = {
                key: value
                for key, value in actual_store.items()
                if key in expected_store or key in harness.STORE_PERMISSION_ALIASES
            }
            missing = sorted(set(expected_store) - set(actual_store))
            extra = sorted(set(actual_store) - set(expected_store))
            if missing or extra:
                problems.append(
                    f"{cell['id']}: gate store permission mismatch missing={missing} extra={extra}"
                )

    problems.extend(simulate_lifecycle_checks(root, oracle, manifests, identity))
    return problems, {
        "cells": len(oracle.get("cells", [])),
        "gate_cells": len(gate_cells),
        "deferred_cells": len(oracle.get("cells", [])) - len(gate_cells),
        "stage": oracle.get("stage"),
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=DEFAULT_ROOT)
    parser.add_argument("--validate-contract", action="store_true")
    parser.add_argument("--verify-artifacts", action="store_true")
    parser.add_argument("--cells-root", type=Path, default=None)
    parser.add_argument("--cells", default=None, help="comma-separated cell ids for verification")
    parser.add_argument("--allow-missing", action="store_true")
    parser.add_argument("--cell", default=None)
    parser.add_argument("--mode", choices=("build", "seed-only"), default="build")
    parser.add_argument("--out-dir", type=Path, default=None)
    parser.add_argument("--seed-json", type=Path, default=None)
    parser.add_argument("--bundle", type=Path, default=None)
    parser.add_argument("--frontend-dist", type=Path, default=None)
    parser.add_argument("--binary", type=Path, default=None)
    parser.add_argument("--packages-root", type=Path, default=None)
    parser.add_argument("--version", default=None)
    parser.add_argument("--target", default=None)
    parser.add_argument("--signing-status", default=None)
    parser.add_argument("--notarization-status", default=None)
    parser.add_argument("--lifecycle-apply", choices=("install", "uninstall"), default=None)
    parser.add_argument("--state-dir", type=Path, default=None)
    parser.add_argument("--manifest", type=Path, default=None)
    args = parser.parse_args(argv)
    root = args.root.resolve()

    if args.validate_contract:
        problems, info = validate_contract(root)
        if problems:
            print(f"FAIL: profile packaging contract ({len(problems)} problem(s))", file=sys.stderr)
            for problem in problems:
                print(f"  {problem}", file=sys.stderr)
            return 1
        print(
            f"OK: profile packaging contract ({info['cells']} cells, "
            f"{info['gate_cells']} gate, {info['deferred_cells']} deferred, "
            f"stage={info['stage']}, lifecycle ok, store permissions gate ok)"
        )
        return 0

    if args.verify_artifacts:
        if args.cells_root is None:
            parser.error("--verify-artifacts requires --cells-root")
        cell_ids = [item.strip() for item in args.cells.split(",") if item.strip()] if args.cells else None
        problems = verify_artifacts(
            root,
            args.cells_root.resolve(),
            cell_ids=cell_ids,
            allow_missing=args.allow_missing,
        )
        if problems:
            print(f"FAIL: profile packaging artifacts ({len(problems)} problem(s))", file=sys.stderr)
            for problem in problems:
                print(f"  {problem}", file=sys.stderr)
            return 1
        print("OK: profile packaging artifacts and manifests verified")
        return 0

    if args.lifecycle_apply:
        if args.state_dir is None:
            parser.error("--lifecycle-apply requires --state-dir")
        if args.lifecycle_apply == "uninstall":
            result = lifecycle_uninstall(args.state_dir.resolve())
        else:
            if args.manifest is None:
                parser.error("--lifecycle-apply install requires --manifest")
            result = lifecycle_install(args.state_dir.resolve(), load_json(args.manifest.resolve()))
        print(json.dumps(result, ensure_ascii=True, indent=1))
        return 0

    if args.cell:
        if args.out_dir is None or args.seed_json is None:
            parser.error("--cell requires --out-dir and --seed-json")
        try:
            manifest = package_cell(
                root,
                args.cell,
                mode=args.mode,
                out_dir=args.out_dir.resolve(),
                seed_json=args.seed_json.resolve(),
                bundle=args.bundle.resolve() if args.bundle else None,
                frontend_dist=args.frontend_dist.resolve() if args.frontend_dist else None,
                binary=args.binary.resolve() if args.binary else None,
                packages_root=args.packages_root.resolve() if args.packages_root else None,
                version_override=args.version,
                target_override=args.target,
                signing_status=args.signing_status,
                notarization_status=args.notarization_status,
            )
        except PackagingError as error:
            print(f"FAIL: {error}", file=sys.stderr)
            return 1
        print(
            f"OK: packaged {args.cell} ({args.mode}) as "
            f"{manifest['package']['asset_name']} -> {manifest['package']['directory']}"
        )
        return 0

    parser.error("choose --validate-contract, --verify-artifacts, --cell, or --lifecycle-apply")


if __name__ == "__main__":
    raise SystemExit(main())
