#!/usr/bin/env python3
"""M0-17 artifact inspection harness and 19-cell profile matrix runner.

The harness consumes:
  * the frozen oracle `crates/airhand-module/seeds/profile_matrix.json`,
    generated independently from PRD-1 section 7 and appendix H;
  * the M0-04 manifest seeds for module-owned action strings, permissions,
    code path tokens, and protocol tokens;
  * optional artifact bundles produced by real profile builds or by the
    bidirectional test fixtures.

Artifact bundle format (`<artifacts-root>/<cell-id>.json`):

    {
      "build": {"succeeded": true},
      "binary": {"bytes": 123456},
      "artifacts": [
        {"kind": "symbol", "name": "TermHost", "content": "..."},
        {"kind": "action", "name": "SetRemoteTerminal"},
        {"kind": "permission", "name": "NSMicrophoneUsageDescription"},
        {"kind": "dependency", "name": "opus"},
        {"kind": "chunk", "name": "xterm"},
        {"kind": "string", "name": "host/terminal"}
      ]
    }

Run:
  python3 crates/airhand-module/scripts/m0_17_harness.py --provisional \
      --out crates/airhand-module/reports/m0-17-provisional-matrix.json
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from pathlib import Path

ROLES = ["Host", "Controller", "Relay", "Agent", "Local", "Server"]
PLATFORMS = ["Windows", "Macos", "Linux", "Android", "Ios", "Web", "Server"]
PROFILE_ROLES = {
    "full": ["Host", "Controller", "Local"],
    "controller": ["Controller", "Local"],
    "agent": ["Agent"],
    "relay": ["Relay", "Server"],
    "web-console": ["Controller", "Local", "Server"],
}
GENERIC_TOKENS = {
    "host",
    "controller",
    "relay",
    "agent",
    "local",
    "server",
    "src",
    "client",
    "web",
    "android",
    "ios",
    "crates",
    "tests",
    "lib",
    "mod.rs",
    "lib.rs",
    "main.rs",
    "index.ts",
    "console.rs",
    "gate.rs",
    "files.rs",
    "terminal.rs",
    "mod",
    "airhand-link",
    "airhand-proto",
    "airhand-mobile",
}

MODULE_ALIASES = {
    "terminal": [
        "xterm",
        "@xterm",
        "terminalview",
        "localterminals",
        "term-text",
        "remote_terminal",
        "termhost",
        "sessionterms",
        "pty",
        "shells",
    ],
    "media.mic": [
        "microphone",
        "mic-encoder",
        "mic-worklet",
        "mic.ts",
        "host/mic",
        "micsink",
        "remote_mic",
        "mic_capture",
    ],
    "media.opus": ["opus", "opus.ts", "libopus"],
    "usb.dock": ["usb.dock", "dock.rs", "host/dock", "airhand-dock", "usbip"],
    "codec.riv": ["codec.riv", "riv", "riv-hybrid"],
    "clipboard.backend": ["clipboard.backend"],
    "display.topology": ["display.topology"],
    "session.diagnostics": ["session.diagnostics"],
    "media.metal-decode": ["media.metal-decode"],
    "core.proto": ["core.proto"],
    "core.link": ["core.link"],
}

# Canonical Permission token -> store/artifact aliases.
PERMISSION_ALIASES = {
    "Microphone": [
        "microphone",
        "android.permission.RECORD_AUDIO".lower(),
        "nsmicrophoneusagedescription",
        "nsaudiocaptureusagedescription",
        "com.apple.security.device.audio-input",
    ],
    "Camera": [
        "camera",
        "android.permission.CAMERA".lower(),
        "nscamerausagedescription",
        "com.apple.security.device.camera",
    ],
    "Accessibility": ["accessibility", "android.permission.BIND_ACCESSIBILITY_SERVICE".lower()],
    "ScreenCapture": [
        "screencapture",
        "nsscreencaptureusagedescription",
        "android.permission.FOREGROUND_SERVICE_MEDIA_PROJECTION".lower(),
        "mediaprojection",
    ],
    "InputInjection": ["inputinjection"],
    "DriverInstall": ["driverinstall"],
    "Autostart": ["autostart"],
    "FileAccess": ["fileaccess"],
    "NetworkListen": ["networklisten", "nslocalnetworkusagedescription"],
}

# Store manifest aliases that participate in the store permission comparison.
STORE_PERMISSION_ALIASES = {
    "Microphone": {
        "android.permission.RECORD_AUDIO",
        "nsmicrophoneusagedescription",
        "nsaudiocaptureusagedescription",
        "com.apple.security.device.audio-input",
    },
    "Camera": {
        "android.permission.CAMERA",
        "nscamerausagedescription",
        "com.apple.security.device.camera",
    },
    "ScreenCapture": {
        "nsscreencaptureusagedescription",
        "android.permission.FOREGROUND_SERVICE_MEDIA_PROJECTION",
    },
}

STORE_PLATFORMS = {"Android", "Ios", "Macos"}


def alias_to_permission(value: str) -> str | None:
    lowered = value.lower()
    for permission, aliases in PERMISSION_ALIASES.items():
        if lowered in aliases or lowered == permission.lower():
            return permission
    return None


def repo_root() -> Path:
    return Path(__file__).resolve().parents[3]


def default_oracle() -> Path:
    return Path(__file__).resolve().parents[1] / "seeds" / "profile_matrix.json"


def default_manifests() -> Path:
    return Path(__file__).resolve().parents[1] / "seeds" / "manifests.json"


def default_pilot_targets(repo: Path | None = None) -> Path:
    """M0-20 finalized test-build target lists consumed by this harness."""
    root = repo if repo is not None else repo_root()
    return root / "client" / "src" / "modules" / "pilot-targets.json"


def load_pilot_targets(path: Path | None = None) -> dict:
    target_path = path if path is not None else default_pilot_targets()
    data = json.loads(target_path.read_text(encoding="utf-8"))
    return data.get("test_builds", {})


_AUTO = object()
_RUST_PILOT_TARGETS: dict[tuple[str, int, int], dict] = {}


def load_rust_pilot_targets(repo: Path | None = None) -> dict:
    """Loads the frozen Rust TEST_BUILD_TARGETS table via the module binary."""
    root = (repo if repo is not None else repo_root()).resolve()
    binary = root / "crates" / "airhand-module" / "src" / "bin" / "airhand-pilot-targets.rs"
    source = root / "crates" / "airhand-module" / "src" / "pilot.rs"
    key = (
        str(root),
        binary.stat().st_mtime_ns if binary.exists() else 0,
        source.stat().st_mtime_ns if source.exists() else 0,
    )
    if key in _RUST_PILOT_TARGETS:
        return _RUST_PILOT_TARGETS[key]
    env = dict(os.environ)
    env["CARGO_TARGET_DIR"] = str(root / "target" / "m0-20-pilot")
    result = subprocess.run(
        [
            "cargo",
            "run",
            "-q",
            "-p",
            "airhand-module",
            "--bin",
            "airhand-pilot-targets",
        ],
        cwd=root,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=180,
        env=env,
    )
    if result.returncode != 0:
        raise RuntimeError(f"airhand-pilot-targets failed: {result.stderr.strip()}")
    data = json.loads(result.stdout)
    targets = data.get("test_builds", {})
    _RUST_PILOT_TARGETS[key] = targets
    return targets


def _diff_json(expected, actual, path: str, problems: list[str]) -> None:
    if type(expected) is not type(actual):
        problems.append(
            f"{path}: type mismatch JSON={type(actual).__name__} Rust={type(expected).__name__}"
        )
        return
    if isinstance(expected, dict):
        for key in sorted(set(expected) | set(actual)):
            child = f"{path}.{key}" if path else key
            if key not in expected:
                problems.append(f"{child}: missing from Rust TEST_BUILD_TARGETS (JSON={json.dumps(actual[key])[:160]})")
            elif key not in actual:
                problems.append(f"{child}: missing from pilot-targets.json (Rust={json.dumps(expected[key])[:160]})")
            else:
                _diff_json(expected[key], actual[key], child, problems)
    elif isinstance(expected, list):
        if expected != actual:
            problems.append(
                f"{path}: JSON={json.dumps(actual)[:200]} != Rust={json.dumps(expected)[:200]}"
            )
    elif expected != actual:
        problems.append(f"{path}: JSON={json.dumps(actual)} != Rust={json.dumps(expected)}")


def _permission_ownership(manifest: dict, value: str, other: dict) -> bool:
    for entry in manifest.get("permissions", []):
        if entry.get("permission") != value:
            continue
        for candidate in other.get("permissions", []):
            if candidate.get("permission") != value:
                continue
            if set(entry.get("roles", [])) & set(candidate.get("roles", [])) and set(
                entry.get("platforms", [])
            ) & set(candidate.get("platforms", [])):
                return True
    return False


def pilot_permission_sets(module_id: str, manifests: dict[str, dict]) -> tuple[set[str], dict[str, set[str]]]:
    """Returns (exclusive, shared={permission: owners}) for one module."""
    manifest = manifests[module_id]
    exclusive: set[str] = set()
    shared: dict[str, set[str]] = {}
    permissions = {entry.get("permission") for entry in manifest.get("permissions", [])}
    for permission in sorted(value for value in permissions if value):
        owners = {
            other_id
            for other_id, other in manifests.items()
            if other_id != module_id and _permission_ownership(manifest, permission, other)
        }
        if owners:
            shared[permission] = owners
        else:
            exclusive.add(permission)
    return exclusive, shared


def pilot_target_problems(
    oracle: dict,
    targets: dict,
    manifests: dict[str, dict],
    rust_targets: object = _AUTO,
) -> list[str]:
    """Checks that M0-20 target lists match M0-17 cells, manifests and Rust."""
    problems: list[str] = []
    if rust_targets is _AUTO:
        try:
            rust_targets = load_rust_pilot_targets()
        except Exception as error:  # noqa: BLE001 - reported as target problem
            problems.append(f"Rust TEST_BUILD_TARGETS unavailable: {error}")
            rust_targets = None
    elif rust_targets is None:
        pass
    if isinstance(rust_targets, dict):
        _diff_json(rust_targets, targets, "", problems)
    elif rust_targets is not None:
        problems.append("Rust TEST_BUILD_TARGETS was not a mapping")

    gate_cells = [cell for cell in oracle["cells"] if cell.get("exclusion")]
    oracle_features = {cell["exclusion"] for cell in gate_cells}
    if set(targets) != oracle_features:
        problems.append(
            f"pilot target features {sorted(targets)} != oracle test builds {sorted(oracle_features)}"
        )
    repo = repo_root()
    registry_path = repo / "client" / "src" / "generated" / "moduleRegistry.ts"
    registry_text = registry_path.read_text(encoding="utf-8") if registry_path.exists() else ""
    for feature, target in targets.items():
        module_id = target.get("module")
        if module_id not in manifests:
            problems.append(f"{feature}: unknown module {module_id}")
            continue
        manifest = manifests[module_id]
        exclusive = target.get("exclusive", {})
        deferred = target.get("m1_deferred")
        if not isinstance(deferred, dict):
            problems.append(f"{feature}: missing m1_deferred mapping")
            deferred = {}
        excluded_units = [list(unit) for unit in target.get("excluded_units", [])]
        if not excluded_units:
            problems.append(f"{feature}: empty excluded_units")
        for action in exclusive.get("actions", []):
            if action not in manifest.get("actions", []):
                problems.append(f"{feature}: action {action} not owned by {module_id}")
        for field in ("commands", "config_keys"):
            for value in exclusive.get(field, []):
                manifest_field = "commands" if field == "commands" else "config_keys"
                if value not in manifest.get(manifest_field, []):
                    problems.append(f"{feature}: {field[:-1]} {value} not owned by {module_id}")
            for value in deferred.get(field, []):
                manifest_field = "commands" if field == "commands" else "config_keys"
                if value not in manifest.get(manifest_field, []):
                    problems.append(f"{feature}: deferred {field[:-1]} {value} not owned by {module_id}")
        all_commands = set(exclusive.get("commands", []))
        deferred_commands = set(deferred.get("commands", []))
        if all_commands & deferred_commands:
            problems.append(f"{feature}: commands both exclusive and m1_deferred: {sorted(all_commands & deferred_commands)}")
        unclassified_commands = set(manifest.get("commands", [])) - (all_commands | deferred_commands)
        if unclassified_commands:
            problems.append(
                f"{feature}: unclassified manifest commands {sorted(unclassified_commands)}"
            )
        all_keys = set(exclusive.get("config_keys", []))
        deferred_keys = set(deferred.get("config_keys", []))
        if all_keys & deferred_keys:
            problems.append(f"{feature}: config_keys both exclusive and m1_deferred: {sorted(all_keys & deferred_keys)}")
        unclassified_keys = set(manifest.get("config_keys", [])) - (all_keys | deferred_keys)
        if unclassified_keys:
            problems.append(
                f"{feature}: unclassified manifest config_keys {sorted(unclassified_keys)}"
            )
        unclassified_actions = set(manifest.get("actions", [])) - set(exclusive.get("actions", []))
        if unclassified_actions:
            problems.append(
                f"{feature}: unclassified manifest actions {sorted(unclassified_actions)}"
            )
        if not isinstance(deferred.get("reason"), str) or not deferred.get("reason", "").strip():
            problems.append(f"{feature}: m1_deferred reason missing")
        if not deferred.get("commands") and not deferred.get("config_keys") and not deferred.get("reason"):
            problems.append(f"{feature}: empty m1_deferred entry")

        chunks = exclusive.get("chunks", [])
        if not chunks or any(not isinstance(item, str) or not item for item in chunks):
            problems.append(f"{feature}: exclusive.chunks must be a non-empty string list")
        entries = exclusive.get("module_entries", [])
        if not entries:
            problems.append(f"{feature}: exclusive.module_entries is empty")
        for entry in entries:
            if not (repo / entry).exists():
                problems.append(f"{feature}: module entry does not exist: {entry}")
        declared_paths = {
            path
            for paths in manifest.get("role_code_paths", {}).values()
            for path in paths
        }
        for path in exclusive.get("code_paths", []):
            if path not in declared_paths:
                problems.append(f"{feature}: code path {path} not owned by {module_id}")
            if not (repo / path.rstrip("/")).exists():
                problems.append(f"{feature}: code path does not exist: {path}")
        patterns = exclusive.get("file_patterns", [])
        if not patterns or len(set(patterns)) != len(patterns):
            problems.append(f"{feature}: exclusive.file_patterns must be a non-empty unique list")
        for pattern in patterns:
            if (
                not isinstance(pattern, str)
                or not pattern
                or pattern != pattern.lower()
                or "/" in pattern
                or "." in pattern
            ):
                problems.append(f"{feature}: invalid exclusive.file_patterns entry {pattern!r}")
        strings = exclusive.get("strings", [])
        if not strings or len(set(strings)) != len(strings):
            problems.append(f"{feature}: exclusive.strings must be a non-empty unique list")
        registry_lower = registry_text.lower()
        for value in strings:
            if not isinstance(value, str) or not value:
                problems.append(f"{feature}: empty exclusive.strings entry")
                continue
            if value.lower() in registry_lower:
                problems.append(
                    f"{feature}: exclusive string {value!r} is retained in generated moduleRegistry metadata"
                )
            for field in ("actions", "commands", "config_keys"):
                if value in manifest.get(field, []):
                    problems.append(
                        f"{feature}: exclusive string {value!r} collides with retained manifest {field}"
                    )
        # Permission ownership: exclusive permissions must be exactly the
        # excluded module's unshared claims; shared permissions must name every
        # other module that keeps the claim alive.
        expected_exclusive, expected_shared = pilot_permission_sets(module_id, manifests)
        declared_exclusive = exclusive.get("permissions", [])
        if set(declared_exclusive) != expected_exclusive:
            problems.append(
                f"{feature}: exclusive.permissions {sorted(declared_exclusive)} != expected {sorted(expected_exclusive)}"
            )
        shared_permissions = target.get("shared_retained", {}).get("permissions", [])
        seen_shared: set[str] = set()
        for entry in shared_permissions:
            if not isinstance(entry, dict):
                problems.append(f"{feature}: shared_retained.permissions entry must be a mapping")
                continue
            permission = entry.get("permission")
            shared_with = entry.get("shared_with", [])
            reason = entry.get("reason", "")
            if permission in seen_shared:
                problems.append(f"{feature}: duplicate shared permission {permission}")
            seen_shared.add(permission)
            if permission not in expected_shared:
                problems.append(
                    f"{feature}: shared permission {permission} is not shared by {module_id} with other modules"
                )
                continue
            if sorted(shared_with) != sorted(expected_shared[permission]):
                problems.append(
                    f"{feature}: shared permission {permission} owners {sorted(shared_with)} != {sorted(expected_shared[permission])}"
                )
            if not isinstance(reason, str) or not reason.strip():
                problems.append(f"{feature}: shared permission {permission} reason missing")
        missing_shared = sorted(set(expected_shared) - seen_shared)
        if missing_shared:
            problems.append(f"{feature}: missing shared_retained.permissions entries {missing_shared}")

        for shared_module in target.get("shared_retained", {}).get("modules", []):
            if shared_module not in manifests:
                problems.append(f"{feature}: unknown shared module {shared_module}")
        for artifact in target.get("shared_retained", {}).get("artifacts", []):
            if not artifact:
                problems.append(f"{feature}: empty shared artifact")
        for dependency in target.get("shared_retained", {}).get("dependencies", []):
            if not dependency:
                problems.append(f"{feature}: empty shared dependency")
        cells = [cell for cell in gate_cells if cell["exclusion"] == feature]
        if len(cells) != 3:
            problems.append(f"{feature}: expected 3 desktop cells, got {len(cells)}")
        for cell in cells:
            build = cell.get("build_definition", {})
            cargo = target.get("cargo", {})
            if build.get("cargo_workspace") != cargo.get("workspace"):
                problems.append(f"{cell['id']}: cargo workspace mismatch")
            if build.get("no_default_features") != cargo.get("no_default_features"):
                problems.append(f"{cell['id']}: no_default_features mismatch")
            if build.get("features") != cargo.get("features"):
                problems.append(
                    f"{cell['id']}: build features {build.get('features')} != target {cargo.get('features')}"
                )
            if target.get("frontend", {}).get("features") != [feature]:
                problems.append(f"{feature}: frontend feature list mismatch")
            if target.get("frontend", {}).get("excluded_route_modules") != [module_id]:
                problems.append(f"{feature}: frontend route exclusion mismatch")
            if cell.get("excluded_units") != excluded_units:
                problems.append(f"{cell['id']}: excluded_units mismatch")
            if cell.get("expected_diff_from_full") != excluded_units:
                problems.append(f"{cell['id']}: expected_diff_from_full mismatch")
            if module_id not in cell.get("excluded_modules", []):
                problems.append(f"{cell['id']}: module {module_id} not marked excluded")
            if cell.get("strength") != "gate":
                problems.append(f"{cell['id']}: test build cell must be gate strength")
            expected_units = unit_set(cell["expected_units"])
            full = next(
                (item for item in oracle["cells"] if item["id"] == f"full-{cell['id'].rsplit('-', 1)[-1]}"),
                None,
            )
            if full is not None:
                full_units = unit_set(full["expected_units"])
                for shared_module in target.get("shared_retained", {}).get("modules", []):
                    full_shared = {unit for unit in full_units if unit[0] == shared_module}
                    if not full_shared:
                        continue
                    missing = sorted(full_shared - expected_units)
                    if missing:
                        problems.append(
                            f"{cell['id']}: shared module {shared_module} lost units {unit_list(set(missing))}"
                        )
    return problems

def load_oracle(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def load_manifests(path: Path) -> dict[str, dict]:
    data = json.loads(path.read_text(encoding="utf-8"))
    return {module["id"]: module for module in data["modules"]}


def unit_set(units: list[list[str]]) -> set[tuple[str, str]]:
    return {(module, role) for module, role in units}


def unit_list(units: set[tuple[str, str]]) -> list[list[str]]:
    order = {role: index for index, role in enumerate(ROLES)}
    return [[module, role] for module, role in sorted(units, key=lambda unit: (unit[0], order[unit[1]]))]


def role_path_tokens(module: dict) -> dict[str, set[str]]:
    out: dict[str, set[str]] = {role.lower(): set() for role in ROLES}
    for role_key, paths in module.get("role_code_paths", {}).items():
        bucket = out.setdefault(role_key, set())
        for path in paths:
            cleaned = path.rstrip("/")
            if not cleaned:
                continue
            parts = cleaned.split("/")
            last = parts[-1]
            if last.lower() not in GENERIC_TOKENS:
                bucket.add(last.lower())
                stem = last.rsplit(".", 1)[0]
                if len(stem) >= 2 and stem.lower() not in GENERIC_TOKENS:
                    bucket.add(stem.lower())
            if len(parts) >= 2:
                pair = "/".join(parts[-2:]).lower()
                if pair not in GENERIC_TOKENS:
                    bucket.add(pair)
            if "/" in cleaned:
                bucket.add(cleaned.lower())
    return out


def build_token_index(manifests: dict[str, dict]) -> dict:
    module_tokens: dict[str, set[str]] = {}
    role_tokens: dict[str, dict[str, set[str]]] = {}
    action_owners: dict[str, set[str]] = {}
    permission_owners: dict[str, set[str]] = {}
    dependency_owners: dict[str, set[str]] = {}
    token_owners: dict[str, set[str]] = {}
    for module_id, module in manifests.items():
        tokens: set[str] = {module_id.lower()}
        tokens.update(alias.lower() for alias in MODULE_ALIASES.get(module_id, []))
        for action in module.get("actions", []):
            lowered = action.lower()
            tokens.add(lowered)
            action_owners.setdefault(lowered, set()).add(module_id)
        for variant in module.get("protocol_variants", []):
            tokens.add(variant.lower())
        for command in module.get("commands", []):
            if command.lower() not in GENERIC_TOKENS:
                tokens.add(command.lower())
        for key in module.get("config_keys", []):
            if len(key) >= 4 and key.lower() not in GENERIC_TOKENS:
                tokens.add(key.lower())
        paths = role_path_tokens(module)
        role_tokens[module_id] = paths
        for values in paths.values():
            tokens.update(values)
        module_tokens[module_id] = tokens
        for token in tokens:
            token_owners.setdefault(token, set()).add(module_id)
        for entry in module.get("permissions", []):
            canonical = alias_to_permission(entry["permission"])
            if canonical is not None:
                permission_owners.setdefault(canonical, set()).add(module_id)
    dep_map = {
        "opus": "media.opus",
        "opus.ts": "media.opus",
        "libopus": "media.opus",
        "media.opus": "media.opus",
        "airhand-dock": "usb.dock",
        "usbip": "usb.dock",
        "usb.dock": "usb.dock",
        "dock.rs": "usb.dock",
        "riv": "codec.riv",
        "riv-hybrid": "codec.riv",
        "codec.riv": "codec.riv",
        "clipboard.backend": "clipboard.backend",
        "display.topology": "display.topology",
        "session.diagnostics": "session.diagnostics",
        "media.metal-decode": "media.metal-decode",
    }
    for alias, module_id in dep_map.items():
        dependency_owners.setdefault(alias.lower(), set()).add(module_id)
    return {
        "module_tokens": module_tokens,
        "role_tokens": role_tokens,
        "action_owners": action_owners,
        "permission_owners": permission_owners,
        "dependency_owners": dependency_owners,
        "token_owners": token_owners,
    }


def text_tokens(text: str) -> set[str]:
    """Tokenizes artifact text on separators while keeping path/filename words."""
    lowered = text.lower()
    words: set[str] = set()
    for raw in re.split(r"[^a-z0-9._/-]+", lowered):
        if not raw:
            continue
        words.add(raw)
        if "." in raw:
            words.add(raw.rsplit(".", 1)[0])
        if "/" in raw:
            parts = raw.split("/")
            for start in range(len(parts)):
                suffix = "/".join(parts[start:])
                words.add(suffix)
                if "." in suffix:
                    words.add(suffix.rsplit(".", 1)[0])
    return words


def owner_modules(artifact: dict, manifest_tokens: dict) -> set[str]:
    kind = artifact.get("kind", "")
    name = str(artifact.get("name", ""))
    content = str(artifact.get("content", ""))
    text = f"{name} {content}"
    if kind == "permission":
        canonical = alias_to_permission(name) or alias_to_permission(content)
        if canonical is None:
            return set()
        return set(manifest_tokens["permission_owners"].get(canonical, set()))
    if kind == "action":
        lowered = name.lower()
        owners = set(manifest_tokens["action_owners"].get(lowered, set()))
        if owners:
            return owners
    if kind == "dependency":
        owners = set(manifest_tokens["dependency_owners"].get(name.lower(), set()))
        if owners:
            return owners
    owners: set[str] = set()
    token_owners = manifest_tokens["token_owners"]
    for word in text_tokens(text):
        owners.update(token_owners.get(word, set()))
    return owners


def marker_unit(artifact: dict) -> tuple[str, str] | None:
    name = str(artifact.get("name", ""))
    match = re.match(r"^([a-z][a-z0-9.-]*)@(Host|Controller|Relay|Agent|Local|Server)$", name)
    if match:
        return match.group(1), match.group(2)
    return None


def possible_roles(module: dict, profile: str, platforms: list[str]) -> list[str]:
    profile_roles = set(PROFILE_ROLES.get(profile, ROLES))
    out = []
    for role in module.get("roles", []):
        if role not in profile_roles:
            continue
        role_platforms = set(module.get("platforms", {}).get(role.lower(), []))
        if role_platforms & set(platforms):
            out.append(role)
    return out


def infer_observed_units(
    bundle: dict,
    cell: dict,
    manifests: dict[str, dict],
    manifest_tokens: dict,
) -> tuple[set[tuple[str, str]], dict[tuple[str, str], list[dict]]]:
    observed: set[tuple[str, str]] = set()
    positive_by_unit: dict[tuple[str, str], list[dict]] = {}
    artifacts = bundle.get("artifacts", [])
    marker_units = [
        (unit, artifact)
        for artifact in artifacts
        if (unit := marker_unit(artifact)) is not None
    ]
    use_markers = bool(marker_units)
    if use_markers:
        for unit, artifact in marker_units:
            observed.add(unit)
            positive_by_unit.setdefault(unit, []).append(artifact)
    for artifact in artifacts:
        marker = marker_unit(artifact)
        if marker:
            continue
        if use_markers:
            continue
        owners = owner_modules(artifact, manifest_tokens)
        artifact_words = text_tokens(f"{artifact.get('name', '')} {artifact.get('content', '')}")
        if artifact.get("kind") == "permission":
            canonical = alias_to_permission(str(artifact.get("name", ""))) or alias_to_permission(
                str(artifact.get("content", ""))
            )
            for module_id, module in manifests.items():
                if module_id not in owners:
                    continue
                for entry in module.get("permissions", []):
                    if alias_to_permission(entry["permission"]) != canonical:
                        continue
                    for role in entry.get("roles", []):
                        if role in possible_roles(module, cell["profile"], cell["platforms"]):
                            unit = (module_id, role)
                            observed.add(unit)
                            positive_by_unit.setdefault(unit, []).append(artifact)
        for module_id in owners:
            module = manifests[module_id]
            matched_roles: set[str] = set()
            for role in possible_roles(module, cell["profile"], cell["platforms"]):
                tokens = manifest_tokens["role_tokens"].get(module_id, {}).get(role.lower(), set())
                if artifact_words & tokens:
                    matched_roles.add(role)
            if not matched_roles and artifact.get("kind") in {"symbol", "string", "chunk", "action"}:
                matched_roles = set(possible_roles(module, cell["profile"], cell["platforms"]))
            for role in matched_roles:
                unit = (module_id, role)
                observed.add(unit)
                positive_by_unit.setdefault(unit, []).append(artifact)
    return observed, positive_by_unit


def expected_module_permissions(cell: dict, manifests: dict[str, dict]) -> dict[str, set[str]]:
    platforms = set(cell["platforms"])
    expected: dict[str, set[str]] = {}
    for module_id, role in unit_set(cell["expected_units"]):
        module = manifests[module_id]
        for entry in module.get("permissions", []):
            if role not in entry.get("roles", []):
                continue
            role_platforms = set(module.get("platforms", {}).get(role.lower(), []))
            entry_platforms = set(entry.get("platforms", []))
            if not (platforms & role_platforms & entry_platforms):
                continue
            canonical = alias_to_permission(entry["permission"])
            if canonical is not None:
                expected.setdefault(canonical, set()).add(entry["permission"])
    return expected


def expected_store_permissions(cell: dict, manifests: dict[str, dict]) -> dict[str, set[str]]:
    platforms = set(cell["platforms"])
    if not (platforms & STORE_PLATFORMS):
        return {}
    expected = expected_module_permissions(cell, manifests)
    return {
        permission: raw
        for permission, raw in expected.items()
        if permission in STORE_PERMISSION_ALIASES
    }


def macos_profile_plists(repo: Path, profile: str | None) -> list[Path]:
    """Returns the Info.plist files Tauri merges for the profile build.

    Tauri always merges the base ``Info.plist`` and then the configured
    ``bundle.macOS.infoPlist`` extension. ``build.rs`` and the Tauri CLI
    wrapper select ``Info.<profile>.plist`` for the effective profile, so the
    repository permission check must read the same merge set instead of only
    the base file.
    """
    plist_dir = repo / "client" / "src-tauri"
    # Prefer the checked-in base file: build.rs generates the ignored
    # ``Info.plist`` for the active build profile so tauri-codegen dev
    # embeddings include usage descriptions. Fixtures that still write only
    # ``Info.plist`` keep working through the fallback.
    base = plist_dir / "Info.base.plist"
    if not base.exists():
        base = plist_dir / "Info.plist"
    paths = [base]
    effective = (profile or "full").strip() or "full"
    profile_plist = plist_dir / f"Info.{effective}.plist"
    if profile_plist not in paths:
        paths.append(profile_plist)
    return paths


def parse_repo_store_permissions(
    repo: Path,
    platforms: list[str],
    profile: str | None = None,
) -> dict[str, str] | None:
    if not (set(platforms) & STORE_PLATFORMS):
        return None
    found: dict[str, str] = {}
    platform_set = set(platforms)
    if "Android" in platform_set:
        manifest = repo / "android" / "app" / "src" / "main" / "AndroidManifest.xml"
        if manifest.exists():
            text = manifest.read_text(encoding="utf-8")
            for name in re.findall(r'android:name="(android\.permission\.[A-Z0-9_]+)"', text):
                canonical = alias_to_permission(name)
                if canonical in STORE_PERMISSION_ALIASES:
                    found[canonical] = name
    if "Ios" in platform_set:
        project = repo / "ios" / "project.yml"
        if project.exists():
            text = project.read_text(encoding="utf-8")
            if "NSMicrophoneUsageDescription:" in text:
                found["Microphone"] = "NSMicrophoneUsageDescription"
            if "NSCameraUsageDescription:" in text:
                found["Camera"] = "NSCameraUsageDescription"
            if "NSScreenCaptureUsageDescription:" in text:
                found["ScreenCapture"] = "NSScreenCaptureUsageDescription"
    if "Macos" in platform_set:
        texts = [
            path.read_text(encoding="utf-8")
            for path in macos_profile_plists(repo, profile)
            if path.exists()
        ]
        text = "\n".join(texts)
        if "<key>NSMicrophoneUsageDescription</key>" in text:
            found["Microphone"] = "NSMicrophoneUsageDescription"
        if "<key>NSCameraUsageDescription</key>" in text:
            found["Camera"] = "NSCameraUsageDescription"
        if "<key>NSScreenCaptureUsageDescription</key>" in text:
            found["ScreenCapture"] = "NSScreenCaptureUsageDescription"
    return found


def bundle_permissions(bundle: dict) -> dict[str, list[str]] | None:
    permissions: dict[str, list[str]] = {}
    seen = False
    for artifact in bundle.get("artifacts", []):
        if artifact.get("kind") != "permission":
            continue
        seen = True
        name = str(artifact.get("name", ""))
        canonical = alias_to_permission(name)
        if canonical is not None:
            permissions.setdefault(canonical, []).append(name)
    return permissions if seen else None


def inspect_bundle(
    cell: dict,
    bundle: dict,
    manifests: dict[str, dict],
    manifest_tokens: dict,
    observed_full: set[tuple[str, str]] | None = None,
) -> dict:
    expected_units = unit_set(cell["expected_units"])
    excluded_modules = set(cell.get("excluded_modules", []))
    shared_retained = unit_set(cell.get("shared_retained", []))
    observed_units, positive_by_unit = infer_observed_units(bundle, cell, manifests, manifest_tokens)
    artifacts = bundle.get("artifacts", [])
    violations: list[dict] = []
    shared_retained_classified: list[dict] = []
    excluded_actions = set()
    for module_id in excluded_modules:
        for action in manifests[module_id].get("actions", []):
            excluded_actions.add(action.lower())

    for artifact in artifacts:
        kind = artifact.get("kind", "")
        name = str(artifact.get("name", ""))
        content = str(artifact.get("content", ""))
        marker = marker_unit(artifact)
        owners = {marker[0]} if marker else owner_modules(artifact, manifest_tokens)
        included_owners = owners & {module for module, _ in expected_units}
        excluded_owners = owners & excluded_modules
        lowered_name = name.lower()
        artifact_words = text_tokens(f"{name} {content}")
        if kind == "action" and lowered_name in excluded_actions:
            excluded_owners |= {owner for owner in owners if owner in excluded_modules} or {"<action>"}
        if kind in {"action", "string", "symbol", "chunk"} and excluded_actions & artifact_words:
            excluded_owners |= {"<action>"}
        if excluded_owners and included_owners:
            shared_retained_classified.append(
                {
                    "kind": kind,
                    "name": name,
                    "excluded_owners": sorted(excluded_owners),
                    "included_owners": sorted(included_owners),
                }
            )
        elif excluded_owners:
            violations.append(
                {
                    "type": "excluded_artifact",
                    "kind": kind,
                    "name": name,
                    "owners": sorted(excluded_owners),
                }
            )

    # Shared dependency retention check: expected retained units must be observed.
    missing_retained = sorted(unit for unit in shared_retained if unit not in observed_units)
    for module_id, role in missing_retained:
        violations.append(
            {
                "type": "shared_dependency_missing",
                "module": module_id,
                "role": role,
            }
        )

    # Action string retention check for excluded modules.
    observed_action_words: set[str] = set()
    for artifact in artifacts:
        if artifact.get("kind") in {"action", "string", "symbol", "chunk"}:
            observed_action_words |= text_tokens(
                f"{artifact.get('name', '')} {artifact.get('content', '')}"
            )
    for action in sorted(excluded_actions & observed_action_words):
        if not any(item.get("type") == "excluded_action" and item.get("name") == action for item in violations):
            violations.append({"type": "excluded_action", "name": action})

    # Permission comparison. Store manifests compare only store-declared
    # permissions; other artifact bundles compare module permission tokens.
    store_platform = bool(set(cell["platforms"]) & STORE_PLATFORMS)
    expected_permissions = (
        expected_store_permissions(cell, manifests)
        if store_platform
        else expected_module_permissions(cell, manifests)
    )
    actual_permissions = bundle_permissions(bundle)
    store_report = {
        "compared": False,
        "scope": "store" if store_platform else "module",
        "expected": sorted(expected_permissions),
        "actual": [],
        "missing": [],
        "extra": [],
    }
    if store_platform or actual_permissions is not None:
        actual = actual_permissions or {}
        if store_platform and actual_permissions is not None:
            actual = {
                permission: values
                for permission, values in actual_permissions.items()
                if permission in STORE_PERMISSION_ALIASES
            }
        if store_platform or actual_permissions is not None:
            store_report["compared"] = True
            store_report["actual"] = sorted(actual)
            missing = sorted(set(expected_permissions) - set(actual))
            extra = sorted(set(actual) - set(expected_permissions))
            store_report["missing"] = missing
            store_report["extra"] = extra
            for permission in missing:
                violations.append({"type": "store_permission_missing", "permission": permission})
            for permission in extra:
                violations.append({"type": "store_permission_extra", "permission": permission})

    observed_diff = None
    diff_ok = None
    if observed_full is not None and "expected_diff_from_full" in cell:
        expected_diff = unit_set(cell["expected_diff_from_full"])
        observed_diff_set = observed_full - observed_units
        observed_diff = unit_list(observed_diff_set)
        diff_ok = observed_diff_set == expected_diff
    return {
        "observed_units": observed_units,
        "positive_by_unit": positive_by_unit,
        "violations": violations,
        "shared_retained_classified": shared_retained_classified,
        "store_permissions": store_report,
        "observed_diff_from_full": observed_diff,
        "diff_ok": diff_ok,
    }


def find_bundle(artifacts_root: Path | None, cell_id: str) -> Path | None:
    if artifacts_root is None:
        return None
    file_path = artifacts_root / f"{cell_id}.json"
    if file_path.exists():
        return file_path
    dir_path = artifacts_root / cell_id / "bundle.json"
    if dir_path.exists():
        return dir_path
    return None


def run_rust_seed(repo: Path, cell: dict) -> set[tuple[str, str]]:
    command = [
        "cargo",
        "run",
        "-q",
        "-p",
        "airhand-module",
        "--bin",
        "airhand-profile-seed",
        "--",
        cell["profile"],
        ",".join(cell["platforms"]),
        cell["stage"],
    ]
    if cell.get("exclusion"):
        command.extend(["--exclude", cell["exclusion"]])
    env = dict(os.environ)
    # Isolated target directory avoids stale rlibs when several worktrees share
    # a CARGO_TARGET_DIR; airhand-module has no dependencies, so this is cheap.
    env["CARGO_TARGET_DIR"] = str(repo / "target" / "m0-17-seed")
    result = subprocess.run(
        command,
        cwd=repo,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=180,
        env=env,
    )
    if result.returncode != 0:
        raise RuntimeError(f"seed binary failed for {cell['id']}: {result.stderr.strip()}")
    data = json.loads(result.stdout)
    return unit_set(data["units"])


def normalize_binding_compile_result(result) -> dict | None:
    """Normalizes an optional external binding compile result for seed cells."""
    if result is None:
        return None
    if isinstance(result, bool):
        status = "pass" if result else "fail"
        normalized = {"status": status, "succeeded": result}
    elif isinstance(result, str):
        token = result.strip().lower()
        status = "pass" if token in {"pass", "ok", "success", "succeeded"} else (
            "fail" if token in {"fail", "failed", "error"} else "not_run"
        )
        normalized = {"status": status}
    elif isinstance(result, dict):
        if "status" in result:
            token = str(result["status"]).strip().lower()
            status = "pass" if token in {"pass", "ok", "success", "succeeded"} else (
                "fail" if token in {"fail", "failed", "error"} else "not_run"
            )
        elif "succeeded" in result:
            status = "pass" if result["succeeded"] else "fail"
        else:
            status = "not_run"
        normalized = {**result, "status": status}
    else:
        normalized = {"status": "not_run"}
    return normalized


def evaluate_cell(
    cell: dict,
    manifests: dict[str, dict],
    manifest_tokens: dict,
    artifacts_root: Path | None,
    seed_provider,
    observed_by_cell: dict[str, set[tuple[str, str]]],
    store_repo: Path | None = None,
    binding_compile_result=None,
) -> dict:
    expected_units = unit_set(cell["expected_units"])
    criteria: dict[str, dict] = {}
    detail: dict = {
        "id": cell["id"],
        "profile": cell["profile"],
        "platforms": cell["platforms"],
        "platform_label": cell["platform_label"],
        "group": cell["group"],
        "strength": cell["strength"],
        "stage": cell["stage"],
        "criterion_4_basis": cell["criterion_4_basis"],
        "expected_count": len(expected_units),
        "excluded_module_count": len(cell.get("excluded_modules", [])),
        "shared_retained": cell.get("shared_retained", []),
        "build_definition": cell.get("build_definition"),
        "criteria": criteria,
        "blocking": cell["strength"] == "gate",
    }
    seed_error = None
    computed_units: set[tuple[str, str]] | None = None
    try:
        computed_units = seed_provider(cell)
    except Exception as error:  # noqa: BLE001 - recorded in the run report
        seed_error = str(error)

    if cell["group"] == "seed_calc":
        binding_normalized = None
        if cell.get("binding_compile"):
            binding_normalized = normalize_binding_compile_result(binding_compile_result)
            detail["binding_compile"] = {
                "required": True,
                "status": binding_normalized["status"] if binding_normalized else "not_run",
                "supplied": binding_normalized is not None,
            }
        if computed_units is None:
            criteria["1"] = {"status": "fail", "detail": f"seed calculation failed: {seed_error}"}
            criteria["2"] = {"status": "fail", "detail": "seed calculation unavailable"}
            criteria["3"] = {"status": "fail", "detail": "seed calculation unavailable"}
            criteria["4"] = {"status": "fail", "detail": "seed calculation unavailable"}
        else:
            if cell.get("binding_compile"):
                binding_status = binding_normalized["status"] if binding_normalized else "not_run"
                if binding_status == "pass":
                    criteria["1"] = {
                        "status": "pass",
                        "detail": "seed calculation and binding compile succeeded",
                        "seed_calculation": "pass",
                        "binding_compile": "pass",
                    }
                elif binding_status == "fail":
                    criteria["1"] = {
                        "status": "fail",
                        "detail": "binding compile failed",
                        "seed_calculation": "pass",
                        "binding_compile": "fail",
                    }
                else:
                    criteria["1"] = {
                        "status": "not_run",
                        "detail": "seed calculation succeeded; binding compile result not supplied",
                        "seed_calculation": "pass",
                        "binding_compile": "not_run",
                    }
            else:
                criteria["1"] = {"status": "pass", "detail": "seed calculation succeeded"}
            if computed_units == expected_units:
                criteria["2"] = {"status": "pass", "detail": "inclusion list matches independent oracle"}
            else:
                criteria["2"] = {
                    "status": "fail",
                    "detail": "inclusion list differs from independent oracle",
                    "missing": unit_list(expected_units - computed_units),
                    "extra": unit_list(computed_units - expected_units),
                }
            if expected_units:
                criteria["3"] = {"status": "pass", "detail": "expected inclusion list is non-empty"}
            else:
                criteria["3"] = {"status": "fail", "detail": "expected inclusion list is empty"}
            excluded_modules = set(cell.get("excluded_modules", []))
            excluded_units = {(module, role) for module, role in computed_units if module in excluded_modules}
            missing_retained = sorted(
                unit for unit in unit_set(cell.get("shared_retained", [])) if unit not in computed_units
            )
            if not excluded_units and not missing_retained:
                criteria["4"] = {
                    "status": "pass",
                    "detail": "excluded modules absent; shared dependencies retained in seed",
                }
            else:
                criteria["4"] = {
                    "status": "fail",
                    "detail": "seed exclusion or shared-retention check failed",
                    "excluded_present": unit_list(excluded_units),
                    "missing_shared_retained": unit_list(set(missing_retained)),
                }
        detail["computed_units"] = unit_list(computed_units or set())
    else:
        bundle_path = find_bundle(artifacts_root, cell["id"])
        if bundle_path is None:
            for key in ("1", "2", "3", "4"):
                criteria[key] = {"status": "not_run", "detail": "no artifact bundle for provisional run"}
            if computed_units is not None:
                detail["seed_precheck"] = {
                    "status": "pass" if computed_units == expected_units else "fail",
                    "computed_count": len(computed_units),
                    "missing": unit_list(expected_units - computed_units),
                    "extra": unit_list(computed_units - expected_units),
                }
            else:
                detail["seed_precheck"] = {"status": "fail", "detail": seed_error}
        else:
            bundle = json.loads(bundle_path.read_text(encoding="utf-8"))
            build = bundle.get("build", {})
            if build.get("succeeded"):
                criteria["1"] = {"status": "pass", "detail": "build succeeded"}
            else:
                criteria["1"] = {"status": "fail", "detail": "build did not succeed"}
            inspection = inspect_bundle(
                cell,
                bundle,
                manifests,
                manifest_tokens,
                observed_full=observed_by_cell.get(f"full-{cell['id'].rsplit('-', 1)[-1]}"),
            )
            observed_units = inspection["observed_units"]
            observed_by_cell[cell["id"]] = observed_units
            detail["observed_units"] = unit_list(observed_units)
            if "observed_diff_from_full" in inspection:
                detail["observed_diff_from_full"] = inspection["observed_diff_from_full"]
                detail["diff_ok"] = inspection["diff_ok"]
            detail["criterion_4"] = {
                "violations": inspection["violations"],
                "shared_retained_classified": inspection["shared_retained_classified"],
                "store_permissions": inspection["store_permissions"],
            }
            # Criterion 2: observed units match oracle and cross-cell diff matches.
            if observed_units == expected_units:
                criteria["2"] = {"status": "pass", "detail": "observed inclusion list matches independent oracle"}
            else:
                criteria["2"] = {
                    "status": "fail",
                    "detail": "observed inclusion list differs from independent oracle",
                    "missing": unit_list(expected_units - observed_units),
                    "extra": unit_list(observed_units - expected_units),
                }
            if "expected_diff_from_full" in cell:
                if inspection["diff_ok"] is None:
                    criteria["2"]["status"] = "fail"
                    criteria["2"]["detail"] += "; full reference bundle missing for diff check"
                elif not inspection["diff_ok"]:
                    criteria["2"]["status"] = "fail"
                    criteria["2"]["detail"] += "; cross-cell diff differs from expected diff"
                    criteria["2"]["expected_diff"] = cell["expected_diff_from_full"]
                    criteria["2"]["observed_diff"] = inspection["observed_diff_from_full"]
            # Criterion 3: positive inclusion (no empty binary pass).
            binary = bundle.get("binary", {})
            binary_bytes = binary.get("bytes", 0)
            artifacts = bundle.get("artifacts", [])
            missing_positive = sorted(
                unit
                for unit in expected_units
                if unit not in observed_units
                or not inspection["positive_by_unit"].get(unit)
            )
            if binary_bytes <= 0 or not artifacts:
                criteria["3"] = {
                    "status": "fail",
                    "detail": "empty binary or artifact bundle",
                    "binary_bytes": binary_bytes,
                    "artifact_count": len(artifacts),
                }
            elif missing_positive:
                criteria["3"] = {
                    "status": "fail",
                    "detail": "expected dedicated artifacts missing",
                    "missing_positive_units": unit_list(set(missing_positive)),
                }
            else:
                criteria["3"] = {
                    "status": "pass",
                    "detail": "all expected units have dedicated artifacts",
                    "binary_bytes": binary_bytes,
                    "artifact_count": len(artifacts),
                }
            # Criterion 4: excluded artifacts 0 and shared deps retained.
            if inspection["violations"]:
                criteria["4"] = {
                    "status": "fail",
                    "detail": "excluded artifacts or store permission mismatch",
                    "violations": inspection["violations"],
                }
            else:
                criteria["4"] = {
                    "status": "pass",
                    "detail": "excluded artifacts 0; shared dependencies retained and distinguished",
                    "shared_retained_classified_count": len(inspection["shared_retained_classified"]),
                }
    statuses = [criteria[key]["status"] for key in ("1", "2", "3", "4")]
    if all(status == "pass" for status in statuses):
        verdict = "pass"
    elif any(status == "fail" for status in statuses):
        verdict = "fail" if cell["strength"] == "gate" else "deferred_fail"
    else:
        verdict = "not_run"
    detail["verdict"] = verdict
    return detail


def run_matrix(
    repo: Path,
    oracle_path: Path | None = None,
    manifests_path: Path | None = None,
    artifacts_root: Path | None = None,
    seed_provider=None,
    provisional: bool = False,
    enforce_gate: bool = False,
    store_repo: Path | None = None,
    binding_compile_results: dict[str, object] | None = None,
    pilot_targets_path: Path | None = None,
) -> dict:
    oracle_path = oracle_path or default_oracle()
    manifests_path = manifests_path or default_manifests()
    oracle = load_oracle(oracle_path)
    manifests = load_manifests(manifests_path)
    manifest_tokens = build_token_index(manifests)
    pilot_targets_file = pilot_targets_path or default_pilot_targets(repo)
    pilot_targets = load_pilot_targets(pilot_targets_file) if pilot_targets_file.exists() else {}
    rust_pilot_targets = None
    rust_pilot_error = None
    if pilot_targets:
        try:
            rust_pilot_targets = load_rust_pilot_targets(repo)
        except Exception as error:  # noqa: BLE001 - recorded as target problem
            rust_pilot_error = str(error)
    pilot_problems = (
        pilot_target_problems(oracle, pilot_targets, manifests, rust_targets=rust_pilot_targets)
        if pilot_targets
        else ["missing M0-20 pilot target list"]
    )
    if rust_pilot_error and not pilot_problems:
        pilot_problems.append(f"Rust TEST_BUILD_TARGETS unavailable: {rust_pilot_error}")
    if seed_provider is None:
        seed_provider = lambda cell: run_rust_seed(repo, cell)
    observed_by_cell: dict[str, set[tuple[str, str]]] = {}
    results: list[dict] = []
    # Evaluate full cells first so test/controller/agent diff checks have a reference.
    ordered = sorted(
        oracle["cells"],
        key=lambda cell: (0 if cell["profile"] == "full" and not cell.get("exclusion") else 1),
    )
    for cell in ordered:
        results.append(
            evaluate_cell(
                cell,
                manifests,
                manifest_tokens,
                artifacts_root,
                seed_provider,
                observed_by_cell,
                store_repo=store_repo,
                binding_compile_result=(binding_compile_results or {}).get(cell["id"]),
            )
        )
    by_id = {result["id"]: result for result in results}
    # Optional repo store manifest comparison for build cells with no bundle permissions.
    if store_repo is not None:
        for cell in oracle["cells"]:
            result = by_id[cell["id"]]
            if cell["group"] != "build" or result["criteria"]["1"]["status"] != "pass":
                continue
            if "criterion_4" not in result:
                continue
            actual = parse_repo_store_permissions(
                store_repo, cell["platforms"], cell.get("profile")
            )
            if actual is None:
                continue
            expected = expected_store_permissions(cell, manifests)
            missing = sorted(set(expected) - set(actual))
            extra = sorted(set(actual) - set(expected))
            result["criterion_4"]["store_permissions"]["repo_manifests"] = {
                "expected": sorted(expected),
                "actual": sorted(actual),
                "missing": missing,
                "extra": extra,
            }
            for permission in missing:
                result["criterion_4"]["violations"].append(
                    {"type": "repo_store_permission_missing", "permission": permission}
                )
            for permission in extra:
                result["criterion_4"]["violations"].append(
                    {"type": "repo_store_permission_extra", "permission": permission}
                )
            if result["criterion_4"]["violations"]:
                result["criteria"]["4"] = {
                    "status": "fail",
                    "detail": "repo store permission declaration mismatch",
                    "violations": result["criterion_4"]["violations"],
                }
                has_fail = any(result["criteria"][key]["status"] == "fail" for key in ("1", "2", "3", "4"))
                if has_fail:
                    result["verdict"] = "fail" if cell["strength"] == "gate" else "deferred_fail"
    if pilot_problems:
        for result in results:
            if result.get("blocking"):
                result["criteria"]["4"] = {
                    "status": "fail",
                    "detail": "M0-20 pilot target list mismatch",
                    "pilot_target_problems": pilot_problems,
                }
                result["verdict"] = "fail"
    # Restore oracle cell order in the report.
    order = {cell["id"]: index for index, cell in enumerate(oracle["cells"])}
    results.sort(key=lambda result: order[result["id"]])
    gate_cells = sum(1 for result in results if result["blocking"])
    gate_pass = sum(
        1 for result in results if result["blocking"] and result["verdict"] == "pass"
    )
    gate_fail = sum(
        1 for result in results if result["blocking"] and result["verdict"] == "fail"
    )
    gate_not_run = sum(
        1 for result in results if result["blocking"] and result["verdict"] == "not_run"
    )
    if gate_not_run:
        gate_status = "not_evaluated"
    elif gate_fail:
        gate_status = "fail"
    elif gate_pass == gate_cells:
        gate_status = "pass"
    else:
        gate_status = "partial"
    summary = {
        "cells": len(results),
        "pass": sum(1 for result in results if result["verdict"] == "pass"),
        "fail": sum(1 for result in results if result["verdict"] == "fail"),
        "not_run": sum(1 for result in results if result["verdict"] == "not_run"),
        "deferred_fail": sum(1 for result in results if result["verdict"] == "deferred_fail"),
        "gate_cells": gate_cells,
        "gate_pass": gate_pass,
        "gate_fail": gate_fail,
        "gate_not_run": gate_not_run,
        "gate_status": gate_status,
    }
    if provisional:
        evidence_status = "provisional_not_gate_evidence"
        evidence_reason = (
            "M0-17 provisional harness run: build cells without artifact bundles are not_run; "
            "gate-strength cells in this report are not gate passes. Final 19-cell matrix "
            "execution is owned by M0-19 and gate evidence by M0-21."
        )
    elif gate_status == "pass":
        evidence_status = "gate_evidence"
        evidence_reason = "all gate-strength cells passed in this run"
    else:
        evidence_status = "not_gate_evidence"
        evidence_reason = (
            "gate-strength cells are incomplete or failing; this report is not gate evidence. "
            "Final matrix execution is owned by M0-19 and gate evidence by M0-21."
        )
    for result in results:
        result["evidence_status"] = evidence_status
        result["counts_as_gate_pass"] = bool(
            evidence_status == "gate_evidence" and result["blocking"] and result["verdict"] == "pass"
        )
    report = {
        "schema_version": 1,
        "harness": "crates/airhand-module/scripts/m0_17_harness.py",
        "oracle": str(oracle_path.relative_to(repo)) if oracle_path.is_absolute() and repo in oracle_path.parents else str(oracle_path),
        "provisional": provisional,
        "evidence_status": evidence_status,
        "evidence_reason": evidence_reason,
        "stage": oracle["stage"],
        "counts": oracle["counts"],
        "summary": summary,
        "gate_evidence": {
            "status": evidence_status,
            "gate_status": gate_status,
            "reason": evidence_reason,
            "gate_cells": gate_cells,
            "gate_cells_pass": gate_pass,
            "gate_cells_fail": gate_fail,
            "gate_cells_not_run": gate_not_run,
            "final_execution_owner": "M0-19",
            "gate_evidence_owner": "M0-21",
        },
        "cells": results,
        "note": (
            "PROVISIONAL / NOT GATE EVIDENCE: this report is from M0-17 harness scaffolding. "
            "Build cells without artifact bundles are not_run and gate-strength cells are not "
            "gate passes. Final 19-cell matrix execution is owned by M0-19; M0-21 owns gate evidence."
            if provisional
            else "M0-17 harness report. Final 19-cell matrix execution is owned by M0-19; "
            "M0-21 owns gate evidence."
        ),
        "pilot_targets": {
            "path": str(pilot_targets_file),
            "features": sorted(pilot_targets),
            "problems": pilot_problems,
            "ok": not pilot_problems,
        },
        "final_matrix_owner": "M0-19 (CI) for final matrix execution; M0-21 for gate evidence",
    }
    if enforce_gate:
        gate_failures = [
            result["id"]
            for result in results
            if result["blocking"] and result["verdict"] != "pass"
        ]
        report["enforce_gate"] = {"enforced": True, "failures": gate_failures}
        if gate_failures:
            report["enforce_gate"]["ok"] = False
        else:
            report["enforce_gate"]["ok"] = True
    return report


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, default=repo_root())
    parser.add_argument("--oracle", type=Path, default=None)
    parser.add_argument("--manifests", type=Path, default=None)
    parser.add_argument("--artifacts-root", type=Path, default=None)
    parser.add_argument("--out", type=Path, default=None)
    parser.add_argument("--provisional", action="store_true")
    parser.add_argument("--enforce-gate", action="store_true")
    parser.add_argument("--check-store-manifests", action="store_true")
    parser.add_argument("--pilot-targets", type=Path, default=None)
    parser.add_argument(
        "--binding-compile-result",
        action="append",
        default=[],
        metavar="CELL=pass|fail",
        help="supply the binding compile result for controller mobile seed cells",
    )
    args = parser.parse_args()
    repo = args.repo.resolve()
    oracle_path = args.oracle.resolve() if args.oracle else default_oracle()
    manifests_path = args.manifests.resolve() if args.manifests else default_manifests()
    artifacts_root = args.artifacts_root.resolve() if args.artifacts_root else None
    binding_compile_results: dict[str, str] = {}
    for item in args.binding_compile_result:
        cell_id, separator, status = item.partition("=")
        if not separator or not cell_id or status not in {"pass", "fail", "not_run"}:
            parser.error(f"invalid --binding-compile-result: {item}")
        binding_compile_results[cell_id] = status
    report = run_matrix(
        repo,
        oracle_path=oracle_path,
        manifests_path=manifests_path,
        artifacts_root=artifacts_root,
        provisional=args.provisional,
        enforce_gate=args.enforce_gate,
        store_repo=repo if args.check_store_manifests else None,
        binding_compile_results=binding_compile_results,
        pilot_targets_path=args.pilot_targets.resolve() if args.pilot_targets else None,
    )
    text = json.dumps(report, ensure_ascii=True, indent=1) + "\n"
    if args.out:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(text, encoding="utf-8")
    summary = report["summary"]
    print(
        f"M0-17 matrix: {summary['cells']} cells; pass={summary['pass']} "
        f"fail={summary['fail']} not_run={summary['not_run']} "
        f"deferred_fail={summary['deferred_fail']}; gate={summary['gate_pass']}/{summary['gate_cells']} "
        f"pass, gate_fail={summary['gate_fail']}, gate_not_run={summary['gate_not_run']}, "
        f"gate_status={summary['gate_status']}; evidence={report['evidence_status']}"
    )
    for cell in report["cells"]:
        statuses = ",".join(f"{key}:{cell['criteria'][key]['status']}" for key in ("1", "2", "3", "4"))
        print(f"  {cell['id']:28} {cell['strength']:8} {cell['verdict']:13} {statuses}")
    if args.enforce_gate and not report["enforce_gate"]["ok"]:
        print(f"GATE FAIL: {report['enforce_gate']['failures']}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
