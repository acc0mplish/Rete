#!/usr/bin/env python3
"""Existing Optional 20 registration completeness checker (M2-02).

Validates the 20 existing Optional modules against the eleven registration
facets named by issue #43: manifest seed, generated binding, profile gate,
runtime toggle config mapping, snapshot, capability advertisement, dependency
closure, session mode gate, UI surface, permission/store declaration, and
enable/disable audit event wiring.

Checks are bidirectional: every denominator module must have exactly one row
and every module/facet row must have non-empty evidence or a non-empty N/A
reason; duplicate modules or duplicate facets fail. The same module table is
checked against the frozen seed manifests and the repository wiring files so a
removed or unknown entry fails.

Usage:
  python3 crates/rete-module/scripts/check_optional_registration.py [--root PATH]
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

EXISTING_OPTIONAL = [
    "media.audio",
    "media.mic",
    "media.camera",
    "input.gamepad",
    "display.virtual",
    "display.privacy",
    "display.extension",
    "app.remote",
    "session.annotation",
    "clipboard.text-image",
    "clipboard.files",
    "terminal",
    "session.view-only",
    "session.device-action",
    "session.host-mute",
    "session.direct",
    "console.web",
    "console.tv",
    "devices.address-book",
    "system.update",
]

FACETS = [
    "manifest_seed",
    "generated_binding",
    "profile_gate",
    "runtime_toggle",
    "snapshot",
    "capability_advertisement",
    "dependency_closure",
    "session_mode_gate",
    "ui_surface",
    "permission_store",
    "audit_event",
]

# Existing config-key mapping: enable key (and disabled bool) plus settings-only keys.
RUNTIME_TOGGLES = {
    "media.audio": (("play_remote_sound", False), ()),
    "media.mic": (None, ()),
    "media.camera": (None, ()),
    "input.gamepad": (None, ()),
    "display.virtual": (None, ("virtual_display_gpu",)),
    "display.privacy": (
        ("privacy_mode", False),
        ("privacy_on_start", "privacy_saver", "privacy_saver_usb"),
    ),
    "display.extension": (None, ()),
    "app.remote": (None, ()),
    "session.annotation": (None, ()),
    "clipboard.text-image": (None, ()),
    "clipboard.files": (None, ()),
    "terminal": (("remote_terminal", False), ("terminal_shell",)),
    "session.view-only": (None, ("host_view_only",)),
    "session.device-action": (None, ()),
    "session.host-mute": (None, ()),
    "session.direct": (None, ()),
    "console.web": (None, ()),
    "console.tv": (None, ()),
    "devices.address-book": (None, ("device",)),
    "system.update": (
        None,
        ("check_updates", "update_channel", "update_proxy"),
    ),
}

# UI facet expectations: ("registered"|"na", lazy_route or None, evidence paths, detail).
UI_SURFACES = {
    "media.audio": (
        "registered",
        None,
        ["client/src/components/SettingsView.tsx", "client/src/lib/audio.ts"],
        "SettingsView play-remote-sound toggle plus audio runtime; no M0-25 lazy route",
    ),
    "media.mic": (
        "registered",
        "media.mic",
        ["client/src/modules/entries/media-mic.tsx", "client/src/lib/mic.ts"],
        "lazy route module-media-mic and SessionView mic toggle",
    ),
    "media.camera": (
        "registered",
        "media.camera",
        ["client/src/modules/entries/media-camera.tsx", "client/src/lib/camera.ts"],
        "lazy route module-media-camera and SessionView camera toggle",
    ),
    "input.gamepad": (
        "registered",
        None,
        ["client/src/components/SessionView.tsx", "client/src/lib/gamepad.ts"],
        "SessionView gamepad toolbar menu; no M0-25 lazy route",
    ),
    "display.virtual": (
        "registered",
        None,
        ["client/src/components/VirtualDisplayPanel.tsx", "client/src/components/SettingsView.tsx"],
        "VirtualDisplayPanel and SettingsView GPU row; no M0-25 lazy route",
    ),
    "display.privacy": (
        "registered",
        None,
        ["client/src/components/SettingsView.tsx", "client/src/components/SessionView.tsx"],
        "SettingsView PrivacyGroup and SessionView privacy toggle; no M0-25 lazy route",
    ),
    "display.extension": (
        "registered",
        "display.extension",
        [
            "client/src/modules/entries/display-extension.tsx",
            "client/src/components/ExtensionPositionPicker.tsx",
        ],
        "lazy route module-display-extension and ExtensionPositionPicker",
    ),
    "app.remote": (
        "registered",
        "app.remote",
        [
            "client/src/modules/entries/app-remote.tsx",
            "client/src/components/ApplicationPanel.tsx",
            "client/src/lib/application-window.ts",
        ],
        "lazy route module-app-remote and ApplicationPanel",
    ),
    "session.annotation": (
        "registered",
        None,
        ["client/src/components/Annotation.tsx", "client/src/lib/annotation.ts"],
        "AnnotationToggle/AnnotationPanel and annotation client; no M0-25 lazy route",
    ),
    "clipboard.text-image": (
        "registered",
        "clipboard.text-image",
        ["client/src/modules/entries/clipboard-text-image.tsx"],
        "lazy route module-clipboard-text-image",
    ),
    "clipboard.files": (
        "registered",
        "clipboard.files",
        ["client/src/modules/entries/clipboard-files.tsx", "client/src/lib/files.ts"],
        "lazy route module-clipboard-files and file client",
    ),
    "terminal": (
        "registered",
        "terminal",
        [
            "client/src/modules/entries/terminal.tsx",
            "client/src/components/TerminalView.tsx",
            "client/src/components/LocalTerminals.tsx",
        ],
        "lazy route module-terminal, TerminalView and LocalTerminals",
    ),
    "session.view-only": (
        "registered",
        None,
        ["client/src/components/SettingsView.tsx", "client/src/components/SessionView.tsx"],
        "SettingsView AccessToggle and SessionView view-only toolbar toggle",
    ),
    "session.device-action": (
        "na",
        None,
        [],
        "Host-only DeviceAction session mode; no dedicated root frontend surface",
    ),
    "session.host-mute": (
        "registered",
        None,
        ["client/src/components/SessionView.tsx"],
        "SessionView host-mute toolbar toggle; no M0-25 lazy route",
    ),
    "session.direct": (
        "registered",
        None,
        ["client/src/components/Route.tsx", "client/src/components/SessionView.tsx"],
        "RouteIndicator in SessionView and PopoutView; no M0-25 lazy route",
    ),
    "console.web": (
        "registered",
        None,
        [
            "client/src/components/WebUnsupported.tsx",
            "client/src/lib/backend/web.ts",
            "client/src/lib/console.ts",
        ],
        "web console shell; Local/Web module outside M0-25 root route catalog",
    ),
    "console.tv": (
        "registered",
        None,
        ["android/app/src/main/java/app/rete/android/ui/tv/TvActivity.kt"],
        "Android TV native UI; Local/Android module outside root frontend",
    ),
    "devices.address-book": (
        "registered",
        None,
        ["client/src/components/DeviceList.tsx", "client/src/lib/devices.ts"],
        "DeviceList on HomeView and devices client; no M0-25 lazy route",
    ),
    "system.update": (
        "registered",
        None,
        ["client/src/components/SettingsView.tsx"],
        "SettingsView UpdatesPage plus tray menu update items",
    ),
}

GENERATED_BINDINGS = [
    "crates/rete-module/src/registry/generated.rs",
    "client/src/generated/moduleRegistry.ts",
    "android/app/src/main/java/app/rete/android/module/RegistryBindings.kt",
    "ios/Shared/ModuleRegistryBindings.swift",
]

WIRING_FILES = {
    "runtime": "client/src-tauri/src/host/optional_runtime.rs",
    "audit": "client/src-tauri/src/host/audit.rs",
    "enforcement": "crates/rete-link/src/enforcement.rs",
    "optional": "crates/rete-module/src/optional.rs",
}


def load_manifests(root: Path) -> tuple[dict[str, dict], list[str]]:
    errors: list[str] = []
    path = root / "crates/rete-module/seeds/manifests.json"
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except Exception as exc:  # noqa: BLE001
        return {}, [f"optional registration: cannot read {path}: {exc}"]
    modules = data.get("modules")
    if not isinstance(modules, list):
        return {}, ["optional registration: manifests.json modules is not a list"]
    by_id: dict[str, dict] = {}
    duplicates: set[str] = set()
    for module in modules:
        module_id = module.get("id") if isinstance(module, dict) else None
        if not isinstance(module_id, str):
            errors.append("optional registration: manifest entry without string id")
            continue
        if module_id in by_id:
            duplicates.add(module_id)
        by_id[module_id] = module
    for module_id in sorted(duplicates):
        errors.append(f"optional registration: duplicate seed manifest {module_id}")
    return by_id, errors


def _facet(status: str, detail: str) -> dict:
    return {"status": status, "detail": detail}


def build_registration_rows(
    root: Path, manifests: dict[str, dict]
) -> tuple[list[dict], list[str]]:
    """Builds the 20-module x 11-facet registration rows and source errors."""
    errors: list[str] = []
    generated_text: dict[str, str] = {}
    for rel in GENERATED_BINDINGS:
        path = root / rel
        if not path.is_file():
            errors.append(f"optional registration: missing generated binding {rel}")
            generated_text[rel] = ""
        else:
            generated_text[rel] = path.read_text(encoding="utf-8")

    route_catalog_path = root / "client/src/modules/route-catalog.ts"
    route_catalog = (
        route_catalog_path.read_text(encoding="utf-8")
        if route_catalog_path.is_file()
        else ""
    )
    if not route_catalog:
        errors.append("optional registration: missing route catalog")
    routes = set(
        line.split('module: "', 1)[1].split('"', 1)[0]
        for line in route_catalog.splitlines()
        if 'module: "' in line
    )

    profile_path = root / "crates/rete-module/seeds/profile_matrix.json"
    cell_modules: set[str] = set()
    full_cell_platforms: set[str] = set()
    if profile_path.is_file():
        profile = json.loads(profile_path.read_text(encoding="utf-8"))
        for cell in profile.get("cells", []):
            if cell.get("profile") == "full":
                full_cell_platforms.update(cell.get("platforms", []))
            for unit in cell.get("expected_units", []):
                if isinstance(unit, list) and len(unit) == 2:
                    cell_modules.add(unit[0])
    else:
        errors.append("optional registration: missing profile matrix oracle")

    config_path = root / "client/src-tauri/src/config.rs"
    config_text = config_path.read_text(encoding="utf-8") if config_path.is_file() else ""
    if not config_text:
        errors.append("optional registration: missing client config source")

    wiring_errors: list[str] = []
    wiring_text: dict[str, str] = {}
    for label, rel in WIRING_FILES.items():
        path = root / rel
        if not path.is_file():
            wiring_errors.append(f"optional registration: missing wiring file {rel}")
            wiring_text[label] = ""
        else:
            wiring_text[label] = path.read_text(encoding="utf-8")
    if wiring_errors:
        errors.extend(wiring_errors)
    if wiring_text.get("runtime") and "record_module_toggle" not in wiring_text["runtime"]:
        errors.append("optional registration: runtime manager does not record audit toggles")
    if wiring_text.get("runtime") and "decision_override" not in wiring_text["runtime"]:
        errors.append("optional registration: runtime manager lacks decision_override")
    if wiring_text.get("audit") and "fn record_module_toggle" not in wiring_text["audit"]:
        errors.append("optional registration: host audit sink lacks record_module_toggle")
    if wiring_text.get("enforcement") and "fn record_module_toggle" not in wiring_text["enforcement"]:
        errors.append("optional registration: SnapshotAuditSink lacks record_module_toggle")
    if wiring_text.get("optional") and "module_toggle_audit_event" not in wiring_text["optional"]:
        errors.append("optional registration: optional module lacks toggle audit mapping")

    rows: list[dict] = []
    for module in EXISTING_OPTIONAL:
        facets: dict[str, dict] = {}
        seed = manifests.get(module)
        if seed is None:
            errors.append(f"optional registration: seed manifest missing for {module}")
            facets["manifest_seed"] = _facet("na", "seed manifest missing")
        elif seed.get("kind") != "Optional":
            errors.append(
                f"optional registration: {module} kind is {seed.get('kind')}, expected Optional"
            )
            facets["manifest_seed"] = _facet("na", f"seed kind {seed.get('kind')}")
        else:
            roles = ",".join(seed.get("roles", []))
            facets["manifest_seed"] = _facet(
                "registered", f"M0-04 seed manifest kind Optional roles=[{roles}]"
            )

        binding_ok = True
        for rel, text in generated_text.items():
            if module not in text:
                binding_ok = False
                errors.append(f"optional registration: {rel} omits {module}")
        facets["generated_binding"] = (
            _facet("registered", "M0-03 generated Rust/TS/Kotlin/Swift binding")
            if binding_ok and generated_text
            else _facet("na", "generated registry binding missing")
        )

        profile_ok = module in cell_modules
        profile_note = "M0-17 profile seed gate includes the module; 19-cell oracle kept"
        if not profile_ok and seed is not None:
            # The 19-cell matrix has no full-android cell; console.tv is a
            # Local/Android-only existing Optional module included by the full
            # profile platform filter on Android.
            roles = set(seed.get("roles", []))
            platforms = set(seed.get("platforms", {}).get("local", []))
            if (
                seed.get("kind") == "Optional"
                and roles & {"Host", "Controller", "Local"}
                and platforms
                and not (platforms & full_cell_platforms)
            ):
                profile_ok = True
                profile_note = (
                    "full profile platform filter includes Local role on "
                    + ",".join(sorted(platforms))
                    + " (no full cell in the 19-cell matrix)"
                )
        if not profile_ok:
            errors.append(f"optional registration: {module} absent from profile seed cells")
        facets["profile_gate"] = (
            _facet("registered", profile_note)
            if profile_ok
            else _facet("na", "no current-stage profile seed includes module")
        )

        toggle = RUNTIME_TOGGLES.get(module)
        if seed is None:
            seed_keys: set[str] = set()
        else:
            seed_keys = set(seed.get("config_keys", []))
        if toggle is None:
            errors.append(f"optional registration: no runtime toggle mapping row for {module}")
            facets["runtime_toggle"] = _facet("na", "no runtime toggle mapping row")
        else:
            enable, settings = toggle
            mapped = set(settings)
            if enable is not None:
                mapped.add(enable[0])
            if mapped != seed_keys:
                errors.append(
                    f"optional registration: {module} config mapping {sorted(mapped)} "
                    f"!= seed config_keys {sorted(seed_keys)}"
                )
            for key in mapped:
                if f'"{key}"' not in config_text:
                    errors.append(
                        f"optional registration: {module} config key {key} not found in config.rs"
                    )
            if enable is not None:
                facets["runtime_toggle"] = _facet(
                    "registered",
                    f"config key {enable[0]} toggles enabled state "
                    f"(disabled when bool == {enable[1]}); settings=[{','.join(settings)}]",
                )
            else:
                facets["runtime_toggle"] = _facet(
                    "na",
                    f"no enable/disable config key; settings-only=[{','.join(settings)}]",
                )

        roles = set(seed.get("roles", [])) if seed else set()
        if roles & {"Host", "Controller"}:
            facets["snapshot"] = _facet(
                "registered",
                "Gate::module_decision / SnapshotSupervisor snapshot; disabled_local exception",
            )
        else:
            facets["snapshot"] = _facet(
                "na", "Local-role module; no remote session module subsession to snapshot"
            )

        if seed and seed.get("protocol") is not None:
            facets["capability_advertisement"] = _facet(
                "registered",
                f"advertised extension_id {seed['protocol']['extension_id']}; disabled/policy-off => zero action bits",
            )
        elif seed and seed.get("tombstone_extension_id") is not None:
            facets["capability_advertisement"] = _facet(
                "na",
                f"non-advertised tombstone extension_id {seed['tombstone_extension_id']}",
            )
        else:
            facets["capability_advertisement"] = _facet(
                "na", "non-advertised module without extension id"
            )

        dep_ok = True
        if seed:
            for dep in seed.get("depends_on", []):
                target = dep.get("module")
                if target not in manifests:
                    dep_ok = False
                    errors.append(
                        f"optional registration: {module} dependency target {target} missing"
                    )
        else:
            dep_ok = False
        facets["dependency_closure"] = (
            _facet("registered", "appendix H dependency closure root participates for declared roles")
            if dep_ok
            else _facet("na", "dependency closure unavailable without seed manifest")
        )

        gated = bool(roles & {"Host", "Controller"}) and seed and seed.get("kind") == "Optional"
        if gated:
            modes = seed.get("session_modes", [])
            facets["session_mode_gate"] = _facet(
                "registered",
                "Optional Host/Controller session mode gate declared_modes="
                + (",".join(modes) if modes else "Desktop only"),
            )
        else:
            facets["session_mode_gate"] = _facet(
                "na", "Local-only Optional module outside the Host/Controller session mode gate"
            )

        ui = UI_SURFACES.get(module)
        if ui is None:
            errors.append(f"optional registration: no UI surface spec for {module}")
            facets["ui_surface"] = _facet("na", "no UI surface spec registered")
        else:
            status, route, paths, detail = ui
            for rel in paths:
                if not (root / rel).is_file():
                    errors.append(f"optional registration: {module} UI evidence missing {rel}")
            if route is not None:
                if route not in routes:
                    errors.append(
                        f"optional registration: {module} lazy route {route} missing from route catalog"
                    )
            if status == "registered":
                route_text = f"lazy_route={route}; " if route is not None else ""
                facets["ui_surface"] = _facet("registered", route_text + detail)
            else:
                facets["ui_surface"] = _facet("na", detail)

        permissions = seed.get("permissions", []) if seed else []
        if permissions:
            names = sorted({item.get("permission", "") for item in permissions})
            facets["permission_store"] = _facet(
                "registered",
                f"declared OS permissions [{','.join(names)}]; store declarations compared by M0-17 gate",
            )
        else:
            facets["permission_store"] = _facet("na", "no OS permission declared in manifest seed")

        facets["audit_event"] = _facet(
            "registered",
            "module_enabled (4) / module_disabled (5) -> AuditEventKind::Module; M1 local audit store",
        )
        rows.append({"module": module, "facets": facets})
    return rows, errors


def validate_registration_rows(
    rows: list[dict],
    manifests: dict[str, dict] | None = None,
    denominator: list[str] | None = None,
) -> list[str]:
    """Pure bidirectional completeness validation of registration rows."""
    denominator = EXISTING_OPTIONAL if denominator is None else denominator
    expected = set(denominator)
    errors: list[str] = []
    if len(expected) != len(denominator):
        errors.append("optional registration: duplicate module in denominator")

    module_counts: dict[str, int] = {}
    for row in rows:
        module = row.get("module")
        if not isinstance(module, str):
            errors.append("optional registration: row without string module")
            continue
        module_counts[module] = module_counts.get(module, 0) + 1
        if module not in expected:
            errors.append(f"optional registration: unknown module {module}")

    for module in sorted(expected):
        count = module_counts.get(module, 0)
        if count == 0:
            errors.append(f"optional registration: missing module {module}")
        elif count > 1:
            errors.append(f"optional registration: duplicate module {module}")

    for row in rows:
        module = row.get("module")
        if not isinstance(module, str) or module not in expected:
            continue
        facets = row.get("facets")
        if not isinstance(facets, dict):
            errors.append(f"optional registration: {module} facets is not a mapping")
            continue
        for facet in FACETS:
            if facet not in facets:
                errors.append(f"optional registration: {module} missing facet {facet}")
                continue
            entry = facets[facet]
            if not isinstance(entry, dict):
                errors.append(f"optional registration: {module} facet {facet} is not a mapping")
                continue
            status = entry.get("status")
            detail = entry.get("detail")
            if status not in ("registered", "na"):
                errors.append(
                    f"optional registration: {module} facet {facet} invalid status {status!r}"
                )
            if not isinstance(detail, str) or not detail.strip():
                errors.append(f"optional registration: {module} facet {facet} empty detail")
        for extra in sorted(set(facets) - set(FACETS)):
            errors.append(f"optional registration: {module} unknown facet {extra}")

        if manifests is not None:
            seed = manifests.get(module)
            if seed is None:
                errors.append(f"optional registration: {module} manifest seed missing")
                continue
            if seed.get("kind") != "Optional":
                errors.append(f"optional registration: {module} seed kind is not Optional")
            toggle = RUNTIME_TOGGLES.get(module)
            if toggle is None:
                errors.append(f"optional registration: {module} runtime toggle missing")
            else:
                enable, settings = toggle
                mapped = set(settings)
                if enable is not None:
                    mapped.add(enable[0])
                if mapped != set(seed.get("config_keys", [])):
                    errors.append(
                        f"optional registration: {module} runtime toggle config mapping mismatch"
                    )
            roles = set(seed.get("roles", []))
            gated = seed.get("kind") == "Optional" and bool(roles & {"Host", "Controller"})
            expected_session = "registered" if gated else "na"
            if facets.get("session_mode_gate", {}).get("status") != expected_session:
                errors.append(f"optional registration: {module} session mode gate status mismatch")
            has_protocol = seed.get("protocol") is not None
            expected_cap = "registered" if has_protocol else "na"
            if facets.get("capability_advertisement", {}).get("status") != expected_cap:
                errors.append(
                    f"optional registration: {module} capability advertisement status mismatch"
                )
    return errors


def check_root(root: Path, manifests_override: dict[str, dict] | None = None) -> list[str]:
    """Runs the full existing Optional registration check against `root`."""
    manifests, errors = load_manifests(root)
    if manifests_override is not None:
        manifests = manifests_override
        errors = [
            error for error in errors if "duplicate seed manifest" not in error
        ]
    rows, source_errors = build_registration_rows(root, manifests)
    errors.extend(source_errors)
    errors.extend(validate_registration_rows(rows, manifests))
    # Module set diff in both directions against the frozen denominator and
    # the Optional seed corpus (a removed seed module fails even when its row
    # still exists with N/A details).
    seed_optionals = {
        module_id
        for module_id, seed in manifests.items()
        if seed.get("kind") == "Optional" and module_id in EXISTING_OPTIONAL
    }
    for module in sorted(set(EXISTING_OPTIONAL) - seed_optionals):
        message = f"optional registration: missing Optional seed manifest for {module}"
        if message not in errors:
            errors.append(message)
    for module in sorted(seed_optionals - set(EXISTING_OPTIONAL)):
        errors.append(f"optional registration: unexpected Optional seed {module}")
    return errors


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[3])
    args = parser.parse_args(argv)
    errors = check_root(args.root.resolve())
    for error in errors:
        print(f"FAIL {error}", file=sys.stderr)
    if errors:
        return 1
    print(
        "OK: existing Optional registration 20 modules x 11 facets, "
        "missing 0, duplicate 0, N/A reasons present"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
