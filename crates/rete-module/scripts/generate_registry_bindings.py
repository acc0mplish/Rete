#!/usr/bin/env python3
"""Generate Rust/TS/Kotlin/Swift registry bindings from the frozen manifest seeds.

M0-03: the manifest source is `crates/rete-module/seeds/manifests.json`,
produced by the M0-04 seed generator. Bindings are explicit compile-time
declarations: static arrays/enums and an explicit app registry list. Dynamic
registration and reflection are intentionally absent.

Generated outputs (all repository-relative, written by default, compared by
--check):

* crates/rete-module/src/registry/generated.rs
* client/src/generated/moduleRegistry.ts
* android/app/src/main/java/app/rete/android/module/RegistryBindings.kt
* ios/Shared/ModuleRegistryBindings.swift

Usage (from anywhere):
    python3 crates/rete-module/scripts/generate_registry_bindings.py
    python3 crates/rete-module/scripts/generate_registry_bindings.py --check

Drift means the manifest source or a generated binding was edited without
regenerating all four outputs; --check exits non-zero and names each drift
path. `--root` redirects the output root and default source location, which
the drift test uses with a temporary copy.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
SOURCE_REL = "crates/rete-module/seeds/manifests.json"
RUST_OUT_REL = "crates/rete-module/src/registry/generated.rs"
TS_OUT_REL = "client/src/generated/moduleRegistry.ts"
KOTLIN_OUT_REL = (
    "android/app/src/main/java/app/rete/android/module/RegistryBindings.kt"
)
SWIFT_OUT_REL = "ios/Shared/ModuleRegistryBindings.swift"
OUTPUT_RELS = (RUST_OUT_REL, TS_OUT_REL, KOTLIN_OUT_REL, SWIFT_OUT_REL)

EXPECTED_MODULE_COUNT = 61
EXPECTED_SCHEMA_VERSION = 1
EXPECTED_FIELD_COUNT = 40

ROLE_KEYS = ("host", "controller", "relay", "agent", "local", "server")
ROLE_NAMES = ("Host", "Controller", "Relay", "Agent", "Local", "Server")
PLATFORM_NAMES = ("Windows", "Macos", "Linux", "Android", "Ios", "Web", "Server")
PERMISSION_NAMES = (
    "Microphone",
    "Camera",
    "Accessibility",
    "ScreenCapture",
    "InputInjection",
    "DriverInstall",
    "Autostart",
    "FileAccess",
    "NetworkListen",
)
SESSION_MODE_NAMES = (
    "Desktop",
    "Terminal",
    "Application",
    "ViewOnly",
    "Extension",
    "DeviceAction",
    "ModuleStandalone",
)
READ_ONLY_NAMES = ("OutputOnly", "DownloadOnly", "InjectBlocked", "ViewOnly")
MODULE_KIND_NAMES = ("Core", "Shared", "Optional", "Platform", "Server")
SHARING_NAMES = ("Exclusive", "Shared", "PerController")
RUNTIME_PATH_NAMES = ("UsbDevicePath", "DirectPath", "RelayPath", "LocalNetwork")
LANE_NAMES = ("Control", "Bulk")
DROP_POLICY_NAMES = ("Never", "CoalesceLatest", "DropOldest")
ASSET_KIND_NAMES = ("Driver", "Helper", "Installer")
SERVICE_KIND_NAMES = ("Accessibility", "Foreground", "Broadcast", "SystemService")
UI_SURFACE_NAMES = ("Menu", "Toolbar", "Settings", "SessionTab")
LIFECYCLE_HOOK_NAMES = (
    "OnEnable",
    "OnDisable",
    "OnPolicyDeny",
    "OnEntitlementExpire",
)
AUDIT_EVENT_NAMES = ("session", "module", "policy", "approval")
AUDIT_EVENT_RUST = {
    "session": "Session",
    "module": "Module",
    "policy": "Policy",
    "approval": "Approval",
}

SCHEMA_FIELDS = (
    "schema_version",
    "id",
    "version",
    "kind",
    "depends_on",
    "conflicts_with",
    "platforms",
    "roles",
    "entitlement",
    "sharing",
    "permissions",
    "protocol",
    "tombstone_extension_id",
    "protocol_variants",
    "commands",
    "config_keys",
    "actions",
    "advertised_actions",
    "notice_kinds",
    "shared_fields",
    "provisional_declarations",
    "read_only_semantics",
    "advertise_priority",
    "session_modes",
    "coalesce_key",
    "role_code_paths",
    "policy_tags",
    "default_enabled",
    "settings_schema",
    "settings_version",
    "data_version",
    "migration",
    "data_retention",
    "shared_data",
    "assets",
    "services",
    "ui_surfaces",
    "audit_events",
    "lifecycle_hooks",
    "max_datagram_rate_per_sec",
)
assert len(SCHEMA_FIELDS) == EXPECTED_FIELD_COUNT

RUST_SUPER_TYPES = (
    "AppRegistry",
    "RegistryAdvertisedActions",
    "RegistryAssetRef",
    "RegistryBuildWhen",
    "RegistryDependency",
    "RegistryEntry",
    "RegistryMigrationRef",
    "RegistryPermission",
    "RegistryProtocol",
    "RegistryRoleCodePaths",
    "RegistryRolePlatforms",
    "RegistryServiceRef",
    "RegistrySettingKey",
    "RegistrySettingKind",
    "RegistrySettingsSchema",
    "RegistrySharedField",
)
RUST_MANIFEST_TYPES = (
    "AssetKind",
    "DataRetention",
    "DropPolicy",
    "Lane",
    "LifecycleHook",
    "ModuleKind",
    "Permission",
    "Platform",
    "ReadOnlyKind",
    "Role",
    "RuntimePath",
    "ServiceKind",
    "SessionMode",
    "Sharing",
    "UiSurface",
)
RUST_AUDIT_TYPE = "AuditEventKind"

WIDTH = 100
HAN_RE = re.compile("[\u3400-\u4dbf\u4e00-\u9fff]")


class GenerationError(Exception):
    """Raised when the manifest source is invalid or output is unsafe."""


def require(condition: bool, message: str) -> None:
    if not condition:
        raise GenerationError(message)


# ---------------------------------------------------------------------------
# Source loading and validation
# ---------------------------------------------------------------------------


def as_dict(value: object, where: str) -> dict:
    require(isinstance(value, dict), f"{where}: expected object")
    return value


def as_list(value: object, where: str) -> list:
    require(isinstance(value, list), f"{where}: expected list")
    return value


def as_str(value: object, where: str) -> str:
    require(isinstance(value, str), f"{where}: expected string")
    require(
        all(0x20 <= ord(ch) <= 0x7E for ch in value),
        f"{where}: expected printable ASCII string",
    )
    return value


def as_bool(value: object, where: str) -> bool:
    require(isinstance(value, bool), f"{where}: expected boolean")
    return value


def as_int(value: object, where: str, lo: int, hi: int) -> int:
    require(
        isinstance(value, int) and not isinstance(value, bool),
        f"{where}: expected integer",
    )
    require(lo <= value <= hi, f"{where}: expected {lo}..={hi}, got {value}")
    return value


def as_enum(value: object, allowed: tuple[str, ...], where: str) -> str:
    require(
        isinstance(value, str) and value in allowed,
        f"{where}: expected one of {list(allowed)}, got {value!r}",
    )
    return value


def as_str_list(value: object, where: str) -> list[str]:
    items = as_list(value, where)
    return [as_str(item, f"{where}[{index}]") for index, item in enumerate(items)]


def as_enum_list(
    value: object, allowed: tuple[str, ...], where: str
) -> list[str]:
    items = as_list(value, where)
    return [
        as_enum(item, allowed, f"{where}[{index}]")
        for index, item in enumerate(items)
    ]


def exact_keys(obj: dict, keys: set[str], where: str) -> None:
    actual = set(obj.keys())
    require(
        actual == keys,
        f"{where}: expected keys {sorted(keys)}, got {sorted(actual)}",
    )


def normalize_setting_kind(raw: object, where: str) -> dict:
    kind = as_dict(raw, where)
    tag = as_enum(
        kind.get("kind"), ("Bool", "Int", "String", "Enum"), f"{where}.kind"
    )
    if tag == "Bool":
        exact_keys(kind, {"kind"}, where)
        return {"tag": "Bool"}
    if tag == "Int":
        exact_keys(kind, {"kind", "min", "max"}, where)
        return {
            "tag": "Int",
            "min": as_int(kind["min"], f"{where}.min", -(2**63), 2**63 - 1),
            "max": as_int(kind["max"], f"{where}.max", -(2**63), 2**63 - 1),
        }
    if tag == "String":
        exact_keys(kind, {"kind", "max_bytes"}, where)
        return {
            "tag": "String",
            "max_bytes": as_int(
                kind["max_bytes"], f"{where}.max_bytes", 0, 2**32 - 1
            ),
        }
    exact_keys(kind, {"kind", "values"}, where)
    values = as_str_list(kind["values"], f"{where}.values")
    require(values, f"{where}.values: expected at least one value")
    return {"tag": "Enum", "values": values}


def normalize_settings_schema(raw: object, where: str) -> dict | None:
    if raw is None:
        return None
    schema = as_dict(raw, where)
    exact_keys(schema, {"keys"}, where)
    raw_keys = as_list(schema["keys"], f"{where}.keys")
    keys = []
    seen = set()
    for index, item in enumerate(raw_keys):
        item_where = f"{where}.keys[{index}]"
        key_obj = as_dict(item, item_where)
        key_name = as_str(key_obj.get("key"), f"{item_where}.key")
        require(key_name, f"{item_where}.key: empty key")
        require(key_name not in seen, f"{item_where}.key: duplicate {key_name}")
        seen.add(key_name)
        keys.append(
            {
                "key": key_name,
                "kind": normalize_setting_kind(
                    {k: v for k, v in key_obj.items() if k != "key"},
                    item_where,
                ),
            }
        )
    return {"keys": keys}


def normalize_data_retention(raw: object, where: str) -> dict:
    if isinstance(raw, str):
        tag = as_enum(
            raw,
            ("KeepOnDisable", "DeleteOnDisable", "KeepDays"),
            where,
        )
        require(tag != "KeepDays", f"{where}: KeepDays requires a day count")
        return {"tag": tag}
    obj = as_dict(raw, where)
    for key in ("KeepDays", "keep_days"):
        if set(obj.keys()) == {key}:
            days = as_int(obj[key], f"{where}.{key}", 0, 2**32 - 1)
            return {"tag": "KeepDays", "days": days}
    raise GenerationError(f"{where}: unsupported data_retention shape")


def normalize_module_id_list(
    raw: object, where: str, known_ids: set[str]
) -> list[str]:
    items = as_str_list(raw, where)
    for index, item in enumerate(items):
        require(
            item in known_ids,
            f"{where}[{index}]: unknown module id {item!r}",
        )
    return items


def normalize_platforms(raw: object, where: str) -> dict[str, list[str]]:
    obj = as_dict(raw, where)
    exact_keys(obj, set(ROLE_KEYS), where)
    return {
        key: as_enum_list(obj[key], PLATFORM_NAMES, f"{where}.{key}")
        for key in ROLE_KEYS
    }


def normalize_protocol(raw: object, where: str) -> dict | None:
    if raw is None:
        return None
    obj = as_dict(raw, where)
    exact_keys(
        obj,
        {
            "extension_id",
            "wire_min",
            "wire_max",
            "wire_security_floor",
            "lanes",
            "max_frame_bytes",
            "queue_bytes",
            "drop_policy",
            "max_subsessions",
        },
        where,
    )
    return {
        "extension_id": as_int(
            obj["extension_id"], f"{where}.extension_id", 0, 2**16 - 1
        ),
        "wire_min": as_int(obj["wire_min"], f"{where}.wire_min", 0, 2**16 - 1),
        "wire_max": as_int(obj["wire_max"], f"{where}.wire_max", 0, 2**16 - 1),
        "wire_security_floor": as_int(
            obj["wire_security_floor"], f"{where}.wire_security_floor", 0, 2**16 - 1
        ),
        "lanes": as_enum_list(obj["lanes"], LANE_NAMES, f"{where}.lanes"),
        "max_frame_bytes": as_int(
            obj["max_frame_bytes"], f"{where}.max_frame_bytes", 0, 2**32 - 1
        ),
        "queue_bytes": as_int(
            obj["queue_bytes"], f"{where}.queue_bytes", 0, 2**32 - 1
        ),
        "drop_policy": as_enum(
            obj["drop_policy"], DROP_POLICY_NAMES, f"{where}.drop_policy"
        ),
        "max_subsessions": as_int(
            obj["max_subsessions"], f"{where}.max_subsessions", 0, 2**8 - 1
        ),
    }


def normalize_depends_on(
    raw: object, where: str, known_ids: set[str]
) -> list[dict]:
    items = as_list(raw, where)
    result = []
    for index, item in enumerate(items):
        item_where = f"{where}[{index}]"
        obj = as_dict(item, item_where)
        exact_keys(
            obj,
            {"module", "for_role", "target_role", "build_when", "runtime_when"},
            item_where,
        )
        module = as_str(obj["module"], f"{item_where}.module")
        require(module in known_ids, f"{item_where}.module: unknown {module!r}")
        build_raw = as_dict(obj["build_when"], f"{item_where}.build_when")
        exact_keys(
            build_raw,
            {"platforms", "roles", "for_role"},
            f"{item_where}.build_when",
        )
        build_when = {
            "platforms": as_enum_list(
                build_raw["platforms"],
                PLATFORM_NAMES,
                f"{item_where}.build_when.platforms",
            ),
            "roles": as_enum_list(
                build_raw["roles"],
                ROLE_NAMES,
                f"{item_where}.build_when.roles",
            ),
            "for_role": as_enum(
                build_raw["for_role"],
                ROLE_NAMES,
                f"{item_where}.build_when.for_role",
            ),
        }
        runtime_raw = obj["runtime_when"]
        runtime_when = (
            None
            if runtime_raw is None
            else as_enum(
                runtime_raw, RUNTIME_PATH_NAMES, f"{item_where}.runtime_when"
            )
        )
        result.append(
            {
                "module": module,
                "for_role": as_enum(
                    obj["for_role"], ROLE_NAMES, f"{item_where}.for_role"
                ),
                "target_role": as_enum(
                    obj["target_role"], ROLE_NAMES, f"{item_where}.target_role"
                ),
                "build_when": build_when,
                "runtime_when": runtime_when,
            }
        )
    return result


def normalize_permissions(raw: object, where: str) -> list[dict]:
    items = as_list(raw, where)
    result = []
    for index, item in enumerate(items):
        item_where = f"{where}[{index}]"
        obj = as_dict(item, item_where)
        exact_keys(obj, {"permission", "platforms", "roles"}, item_where)
        result.append(
            {
                "permission": as_enum(
                    obj["permission"],
                    PERMISSION_NAMES,
                    f"{item_where}.permission",
                ),
                "platforms": as_enum_list(
                    obj["platforms"],
                    PLATFORM_NAMES,
                    f"{item_where}.platforms",
                ),
                "roles": as_enum_list(
                    obj["roles"], ROLE_NAMES, f"{item_where}.roles"
                ),
            }
        )
    return result


def normalize_advertised_actions(raw: object, where: str) -> dict:
    obj = as_dict(raw, where)
    exact_keys(obj, {"host", "controller"}, where)
    return {
        "host": as_str_list(obj["host"], f"{where}.host"),
        "controller": as_str_list(obj["controller"], f"{where}.controller"),
    }


def normalize_shared_fields(raw: object, where: str) -> list[dict]:
    items = as_list(raw, where)
    result = []
    for index, item in enumerate(items):
        item_where = f"{where}[{index}]"
        obj = as_dict(item, item_where)
        exact_keys(obj, {"record", "field", "version"}, item_where)
        result.append(
            {
                "record": as_str(obj["record"], f"{item_where}.record"),
                "field": as_str(obj["field"], f"{item_where}.field"),
                "version": as_int(
                    obj["version"], f"{item_where}.version", 0, 2**32 - 1
                ),
            }
        )
    return result


def normalize_role_keys_lists(raw: object, where: str) -> dict[str, list[str]]:
    obj = as_dict(raw, where)
    exact_keys(obj, set(ROLE_KEYS), where)
    return {
        key: as_str_list(obj[key], f"{where}.{key}") for key in ROLE_KEYS
    }


def normalize_migration(raw: object, where: str) -> dict | None:
    if raw is None:
        return None
    obj = as_dict(raw, where)
    exact_keys(obj, {"from", "to", "path"}, where)
    path = as_str(obj["path"], f"{where}.path")
    require(
        not path.startswith("/")
        and ".." not in path.split("/")
        and "\\" not in path,
        f"{where}.path: expected repo-relative '/' path",
    )
    return {
        "from": as_int(obj["from"], f"{where}.from", 0, 2**32 - 1),
        "to": as_int(obj["to"], f"{where}.to", 0, 2**32 - 1),
        "path": path,
    }


def normalize_asset_ref(raw: object, where: str) -> dict:
    obj = as_dict(raw, where)
    exact_keys(obj, {"name", "kind", "platforms"}, where)
    return {
        "name": as_str(obj["name"], f"{where}.name"),
        "kind": as_enum(obj["kind"], ASSET_KIND_NAMES, f"{where}.kind"),
        "platforms": as_enum_list(
            obj["platforms"], PLATFORM_NAMES, f"{where}.platforms"
        ),
    }


def normalize_service_ref(raw: object, where: str) -> dict:
    obj = as_dict(raw, where)
    exact_keys(obj, {"name", "kind", "platforms"}, where)
    return {
        "name": as_str(obj["name"], f"{where}.name"),
        "kind": as_enum(obj["kind"], SERVICE_KIND_NAMES, f"{where}.kind"),
        "platforms": as_enum_list(
            obj["platforms"], PLATFORM_NAMES, f"{where}.platforms"
        ),
    }


def normalize_ref_list(raw: object, where: str, normalizer) -> list[dict]:
    items = as_list(raw, where)
    return [
        normalizer(item, f"{where}[{index}]")
        for index, item in enumerate(items)
    ]


def normalize_audit_events(raw: object, where: str) -> list[str]:
    items = as_list(raw, where)
    result = []
    for index, item in enumerate(items):
        text = as_str(item, f"{where}[{index}]")
        normalized = text.lower()
        require(
            normalized in AUDIT_EVENT_NAMES,
            f"{where}[{index}]: unknown audit event kind {text!r}",
        )
        result.append(normalized)
    return result


def normalize_manifest(raw: object, known_ids: set[str], index: int) -> dict:
    obj = as_dict(raw, f"modules[{index}]")
    module_label = obj.get("id")
    where = (
        f"module {module_label}"
        if isinstance(module_label, str)
        else f"modules[{index}]"
    )
    exact_keys(obj, set(SCHEMA_FIELDS), where)
    module_id = as_str(obj["id"], f"{where}.id")
    require(
        re.fullmatch(r"[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*", module_id) is not None,
        f"{where}.id: invalid module identifier {module_id!r}",
    )
    require(
        all(
            not segment.startswith("-") and not segment.endswith("-")
            for segment in module_id.split(".")
        ),
        f"{where}.id: hyphen-edged segment in {module_id!r}",
    )
    where = f"module {module_id}"
    entitlement_raw = obj["entitlement"]
    entitlement = (
        None
        if entitlement_raw is None
        else as_str(entitlement_raw, f"{where}.entitlement")
    )
    tombstone_raw = obj["tombstone_extension_id"]
    tombstone = (
        None
        if tombstone_raw is None
        else as_int(tombstone_raw, f"{where}.tombstone_extension_id", 0, 2**16 - 1)
    )
    read_only_raw = obj["read_only_semantics"]
    read_only = (
        None
        if read_only_raw is None
        else as_enum(read_only_raw, READ_ONLY_NAMES, f"{where}.read_only_semantics")
    )
    coalesce_raw = obj["coalesce_key"]
    coalesce = (
        None
        if coalesce_raw is None
        else as_str(coalesce_raw, f"{where}.coalesce_key")
    )
    datagram_rate_raw = obj["max_datagram_rate_per_sec"]
    datagram_rate = (
        None
        if datagram_rate_raw is None
        else as_int(
            datagram_rate_raw,
            f"{where}.max_datagram_rate_per_sec",
            0,
            2**32 - 1,
        )
    )
    return {
        "schema_version": as_int(
            obj["schema_version"], f"{where}.schema_version", 0, 2**32 - 1
        ),
        "id": module_id,
        "version": as_str(obj["version"], f"{where}.version"),
        "kind": as_enum(obj["kind"], MODULE_KIND_NAMES, f"{where}.kind"),
        "depends_on": normalize_depends_on(
            obj["depends_on"], f"{where}.depends_on", known_ids
        ),
        "conflicts_with": normalize_module_id_list(
            obj["conflicts_with"], f"{where}.conflicts_with", known_ids
        ),
        "platforms": normalize_platforms(obj["platforms"], f"{where}.platforms"),
        "roles": as_enum_list(obj["roles"], ROLE_NAMES, f"{where}.roles"),
        "entitlement": entitlement,
        "sharing": as_enum(obj["sharing"], SHARING_NAMES, f"{where}.sharing"),
        "permissions": normalize_permissions(
            obj["permissions"], f"{where}.permissions"
        ),
        "protocol": normalize_protocol(obj["protocol"], f"{where}.protocol"),
        "tombstone_extension_id": tombstone,
        "protocol_variants": as_str_list(
            obj["protocol_variants"], f"{where}.protocol_variants"
        ),
        "commands": as_str_list(obj["commands"], f"{where}.commands"),
        "config_keys": as_str_list(obj["config_keys"], f"{where}.config_keys"),
        "actions": as_str_list(obj["actions"], f"{where}.actions"),
        "advertised_actions": normalize_advertised_actions(
            obj["advertised_actions"], f"{where}.advertised_actions"
        ),
        "notice_kinds": as_str_list(obj["notice_kinds"], f"{where}.notice_kinds"),
        "shared_fields": normalize_shared_fields(
            obj["shared_fields"], f"{where}.shared_fields"
        ),
        "provisional_declarations": as_str_list(
            obj["provisional_declarations"], f"{where}.provisional_declarations"
        ),
        "read_only_semantics": read_only,
        "advertise_priority": as_int(
            obj["advertise_priority"], f"{where}.advertise_priority", 0, 2**8 - 1
        ),
        "session_modes": as_enum_list(
            obj["session_modes"], SESSION_MODE_NAMES, f"{where}.session_modes"
        ),
        "coalesce_key": coalesce,
        "role_code_paths": normalize_role_keys_lists(
            obj["role_code_paths"], f"{where}.role_code_paths"
        ),
        "policy_tags": as_str_list(obj["policy_tags"], f"{where}.policy_tags"),
        "default_enabled": as_bool(
            obj["default_enabled"], f"{where}.default_enabled"
        ),
        "settings_schema": normalize_settings_schema(
            obj["settings_schema"], f"{where}.settings_schema"
        ),
        "settings_version": as_int(
            obj["settings_version"], f"{where}.settings_version", 0, 2**32 - 1
        ),
        "data_version": as_int(
            obj["data_version"], f"{where}.data_version", 0, 2**32 - 1
        ),
        "migration": normalize_migration(obj["migration"], f"{where}.migration"),
        "data_retention": normalize_data_retention(
            obj["data_retention"], f"{where}.data_retention"
        ),
        "shared_data": as_str_list(obj["shared_data"], f"{where}.shared_data"),
        "assets": normalize_ref_list(
            obj["assets"], f"{where}.assets", normalize_asset_ref
        ),
        "services": normalize_ref_list(
            obj["services"], f"{where}.services", normalize_service_ref
        ),
        "ui_surfaces": as_enum_list(
            obj["ui_surfaces"], UI_SURFACE_NAMES, f"{where}.ui_surfaces"
        ),
        "audit_events": normalize_audit_events(
            obj["audit_events"], f"{where}.audit_events"
        ),
        "lifecycle_hooks": as_enum_list(
            obj["lifecycle_hooks"], LIFECYCLE_HOOK_NAMES, f"{where}.lifecycle_hooks"
        ),
        "max_datagram_rate_per_sec": datagram_rate,
    }


def load_manifests(source: Path) -> list[dict]:
    try:
        raw = json.loads(source.read_text(encoding="utf-8"))
    except FileNotFoundError as error:
        raise GenerationError(f"missing manifest source {source}") from error
    except json.JSONDecodeError as error:
        raise GenerationError(f"invalid JSON in {source}: {error}") from error
    doc = as_dict(raw, "manifest source")
    require(
        doc.get("schema_version") == EXPECTED_SCHEMA_VERSION,
        f"manifest source: expected schema_version {EXPECTED_SCHEMA_VERSION}",
    )
    raw_modules = as_list(doc.get("modules"), "manifest source.modules")
    require(
        len(raw_modules) == EXPECTED_MODULE_COUNT,
        f"manifest source: expected {EXPECTED_MODULE_COUNT} modules, "
        f"got {len(raw_modules)}",
    )
    raw_ids = [
        as_str(as_dict(item, f"modules[{index}]").get("id"), f"modules[{index}].id")
        for index, item in enumerate(raw_modules)
    ]
    require(
        len(set(raw_ids)) == len(raw_ids),
        "manifest source: duplicate module ids",
    )
    known_ids = set(raw_ids)
    modules = [
        normalize_manifest(item, known_ids, index)
        for index, item in enumerate(raw_modules)
    ]
    for module in modules:
        require(
            module["schema_version"] == EXPECTED_SCHEMA_VERSION,
            f"module {module['id']}: expected schema_version {EXPECTED_SCHEMA_VERSION}",
        )
    return modules


# ---------------------------------------------------------------------------
# Generic pretty-printing nodes
# ---------------------------------------------------------------------------


class Raw:
    __slots__ = ("text",)

    def __init__(self, text: str) -> None:
        self.text = text


class Seq:
    __slots__ = ("items", "open", "close", "empty", "trailing_comma")

    def __init__(
        self,
        items: list,
        open_: str,
        close: str,
        empty: str | None = None,
        trailing_comma: bool = True,
    ) -> None:
        self.items = items
        self.open = open_
        self.close = close
        self.empty = empty
        self.trailing_comma = trailing_comma


class Rec:
    __slots__ = (
        "prefix",
        "fields",
        "open",
        "close",
        "sep",
        "trailing_comma",
        "inline_space",
    )

    def __init__(
        self,
        prefix: str,
        fields: list[tuple[str, object]],
        open_: str,
        close: str,
        sep: str,
        trailing_comma: bool = True,
        inline_space: bool = False,
    ) -> None:
        self.prefix = prefix
        self.fields = fields
        self.open = open_
        self.close = close
        self.sep = sep
        self.trailing_comma = trailing_comma
        self.inline_space = inline_space


class Wrap:
    __slots__ = ("pre", "node", "post")

    def __init__(self, pre: str, node: object, post: str) -> None:
        self.pre = pre
        self.node = node
        self.post = post


def inline_value(node: object) -> str | None:
    if isinstance(node, Raw):
        return node.text
    if isinstance(node, Wrap):
        inner = inline_value(node.node)
        return None if inner is None else node.pre + inner + node.post
    if isinstance(node, Seq):
        if not node.items:
            if node.empty is not None:
                return node.empty
            return node.open + node.close
        parts = []
        for item in node.items:
            text = inline_value(item)
            if text is None:
                return None
            parts.append(text)
        return node.open + ", ".join(parts) + node.close
    if isinstance(node, Rec):
        if not node.fields:
            return node.prefix + node.open + node.close
        parts = []
        for label, value in node.fields:
            text = inline_value(value)
            if text is None:
                return None
            parts.append(f"{label}{node.sep}{text}")
        joined = ", ".join(parts)
        if node.inline_space:
            return f"{node.prefix}{node.open} {joined} {node.close}"
        return f"{node.prefix}{node.open}{joined}{node.close}"
    raise TypeError(f"unsupported node {type(node)!r}")


def render_node(node: object, pad: int, indent_unit: int) -> list[str]:
    pad_str = " " * pad
    inline = inline_value(node)
    if inline is not None and pad + len(inline) <= WIDTH:
        return [pad_str + inline]
    if isinstance(node, Wrap):
        lines = render_node(node.node, pad, indent_unit)
        lines[0] = pad_str + node.pre + lines[0][pad:]
        lines[-1] += node.post
        return lines
    if isinstance(node, Seq):
        if not node.items:
            empty = node.empty if node.empty is not None else node.open + node.close
            return [pad_str + empty]
        lines = [pad_str + node.open]
        inner = pad + indent_unit
        for index, item in enumerate(node.items):
            item_lines = render_node(item, inner, indent_unit)
            if node.trailing_comma or index < len(node.items) - 1:
                item_lines[-1] += ","
            lines.extend(item_lines)
        lines.append(pad_str + node.close)
        return lines
    if isinstance(node, Rec):
        if not node.fields:
            return [pad_str + node.prefix + node.open + node.close]
        lines = [pad_str + node.prefix + node.open]
        inner = pad + indent_unit
        inner_str = " " * inner
        for index, (label, value) in enumerate(node.fields):
            value_lines = render_node(value, inner, indent_unit)
            first = inner_str + label + node.sep + value_lines[0][inner:]
            field_lines = [first] + value_lines[1:]
            if node.trailing_comma or index < len(node.fields) - 1:
                field_lines[-1] += ","
            lines.extend(field_lines)
        lines.append(pad_str + node.close)
        return lines
    raise TypeError(f"unsupported node {type(node)!r}")


# ---------------------------------------------------------------------------
# Identifier and literal helpers
# ---------------------------------------------------------------------------


def quote(text: str) -> str:
    return json.dumps(text, ensure_ascii=True)


def kotlin_str(text: str) -> str:
    return json.dumps(text, ensure_ascii=True).replace("$", "\\$")


def camel(name: str) -> str:
    parts = name.split("_")
    return parts[0] + "".join(part.capitalize() for part in parts[1:])


def app_field(name: str) -> str:
    if name == "protocol":
        return "protocolSpec"
    return camel(name)


def rust_variant(module_id: str) -> str:
    return "".join(part.capitalize() for part in module_id.replace("-", ".").split("."))


def kotlin_constant(value: str) -> str:
    return re.sub(r"(?<!^)(?=[A-Z])", "_", value).upper().replace("-", "_")


def kotlin_module_constant(module_id: str) -> str:
    return module_id.replace(".", "_").replace("-", "_").upper()


def swift_case(value: str) -> str:
    if value == "Extension":
        return "extensionMode"
    base = re.sub(r"(?<!^)(?=[A-Z])", "_", value).lower()
    parts = base.split("_")
    return parts[0] + "".join(part.capitalize() for part in parts[1:])


def swift_module_case(module_id: str) -> str:
    parts = module_id.replace("-", ".").split(".")
    return parts[0] + "".join(part.capitalize() for part in parts[1:])


def rust_strings(values: list[str], *, prefix: str = "") -> Seq:
    return Seq([Raw(prefix + quote(v)) for v in values], "&[", "]", "&[]")


def ts_strings(values: list[str]) -> Seq:
    return Seq([Raw(quote(v)) for v in values], "[", "]", "[]")


def kotlin_strings(values: list[str]) -> Seq:
    return Seq([Raw(kotlin_str(v)) for v in values], "listOf(", ")", "emptyList()")


def swift_strings(values: list[str]) -> Seq:
    return Seq([Raw(quote(v)) for v in values], "[", "]", "[]", False)


# ---------------------------------------------------------------------------
# Rust rendering
# ---------------------------------------------------------------------------


def rust_platforms(values: list[str]) -> Seq:
    return Seq([Raw(f"Platform::{v}") for v in values], "&[", "]", "&[]")


def rust_dependency(dep: dict) -> Rec:
    build = dep["build_when"]
    build_when = Rec(
        "RegistryBuildWhen",
        [
            ("platforms", rust_platforms(build["platforms"])),
            ("roles", Seq([Raw(f"Role::{v}") for v in build["roles"]], "&[", "]", "&[]")),
            ("for_role", Raw(f"Role::{build['for_role']}")),
        ],
        " {",
        "}",
        ": ",
        True,
        True,
    )
    runtime = (
        Raw("None")
        if dep["runtime_when"] is None
        else Raw(f"Some(RuntimePath::{dep['runtime_when']})")
    )
    return Rec(
        "RegistryDependency",
        [
            ("module", Raw(f"ModuleId::{rust_variant(dep['module'])}")),
            ("for_role", Raw(f"Role::{dep['for_role']}")),
            ("target_role", Raw(f"Role::{dep['target_role']}")),
            ("build_when", build_when),
            ("runtime_when", runtime),
        ],
        " {",
        "}",
        ": ",
        True,
        True,
    )


def rust_permission(permission: dict) -> Rec:
    return Rec(
        "RegistryPermission",
        [
            ("permission", Raw(f"Permission::{permission['permission']}")),
            ("platforms", rust_platforms(permission["platforms"])),
            (
                "roles",
                Seq(
                    [Raw(f"Role::{v}") for v in permission["roles"]],
                    "&[",
                    "]",
                    "&[]",
                ),
            ),
        ],
        " {",
        "}",
        ": ",
        True,
        True,
    )


def rust_protocol(protocol: dict) -> Wrap:
    record = Rec(
        "RegistryProtocol",
        [
            ("extension_id", Raw(str(protocol["extension_id"]))),
            ("wire_min", Raw(str(protocol["wire_min"]))),
            ("wire_max", Raw(str(protocol["wire_max"]))),
            ("wire_security_floor", Raw(str(protocol["wire_security_floor"]))),
            (
                "lanes",
                Seq(
                    [Raw(f"Lane::{v}") for v in protocol["lanes"]],
                    "&[",
                    "]",
                    "&[]",
                ),
            ),
            ("max_frame_bytes", Raw(str(protocol["max_frame_bytes"]))),
            ("queue_bytes", Raw(str(protocol["queue_bytes"]))),
            ("drop_policy", Raw(f"DropPolicy::{protocol['drop_policy']}")),
            ("max_subsessions", Raw(str(protocol["max_subsessions"]))),
        ],
        " {",
        "}",
        ": ",
        True,
        True,
    )
    return Wrap("Some(", record, ")")


def rust_setting_kind(kind: dict) -> object:
    tag = kind["tag"]
    if tag == "Bool":
        return Raw("RegistrySettingKind::Bool")
    if tag == "Int":
        return Rec(
            "RegistrySettingKind::Int",
            [("min", Raw(str(kind["min"]))), ("max", Raw(str(kind["max"])))],
            " {",
            "}",
            ": ",
            True,
            True,
        )
    if tag == "String":
        return Rec(
            "RegistrySettingKind::String",
            [("max_bytes", Raw(str(kind["max_bytes"])))],
            " {",
            "}",
            ": ",
            True,
            True,
        )
    return Wrap(
        "RegistrySettingKind::Enum(",
        Seq([Raw(quote(v)) for v in kind["values"]], "&[", "]", "&[]"),
        ")",
    )


def rust_settings_schema(schema: dict | None) -> object:
    if schema is None:
        return Raw("None")
    keys = Seq(
        [
            Rec(
                "RegistrySettingKey",
                [
                    ("key", Raw(quote(item["key"]))),
                    ("kind", rust_setting_kind(item["kind"])),
                ],
                " {",
                "}",
                ": ",
                True,
                True,
            )
            for item in schema["keys"]
        ],
        "&[",
        "]",
        "&[]",
    )
    return Wrap("Some(", Rec("RegistrySettingsSchema", [("keys", keys)], " {", "}", ": ", True, True), ")")


def rust_data_retention(retention: dict) -> Raw:
    if retention["tag"] == "KeepDays":
        return Raw(f"DataRetention::KeepDays({retention['days']})")
    return Raw(f"DataRetention::{retention['tag']}")


def rust_role_paths(paths: dict[str, list[str]]) -> Rec:
    return Rec(
        "RegistryRoleCodePaths",
        [(key, rust_strings(paths[key])) for key in ROLE_KEYS],
        " {",
        "}",
        ": ",
        True,
        True,
    )


def rust_manifest_entry(module: dict) -> Rec:
    action_prefix = ""
    if module["id"] == "terminal":
        action_prefix = '#[cfg(not(feature = "test-no-terminal"))] '
    fields: list[tuple[str, object]] = [
        ("schema_version", Raw(str(module["schema_version"]))),
        ("id", Raw(f"ModuleId::{rust_variant(module['id'])}")),
        ("version", Raw(quote(module["version"]))),
        ("kind", Raw(f"ModuleKind::{module['kind']}")),
        (
            "depends_on",
            Seq([rust_dependency(dep) for dep in module["depends_on"]], "&[", "]", "&[]"),
        ),
        (
            "conflicts_with",
            Seq(
                [Raw(f"ModuleId::{rust_variant(v)}") for v in module["conflicts_with"]],
                "&[",
                "]",
                "&[]",
            ),
        ),
        (
            "platforms",
            Rec(
                "RegistryRolePlatforms",
                [
                    (key, rust_platforms(module["platforms"][key])) for key in ROLE_KEYS
                ],
                " {",
                "}",
                ": ",
                True,
                True,
            ),
        ),
        (
            "roles",
            Seq([Raw(f"Role::{v}") for v in module["roles"]], "&[", "]", "&[]"),
        ),
        (
            "entitlement",
            Raw(
                "None"
                if module["entitlement"] is None
                else f"Some({quote(module['entitlement'])})"
            ),
        ),
        ("sharing", Raw(f"Sharing::{module['sharing']}")),
        (
            "permissions",
            Seq(
                [rust_permission(item) for item in module["permissions"]],
                "&[",
                "]",
                "&[]",
            ),
        ),
        (
            "protocol",
            Raw("None")
            if module["protocol"] is None
            else rust_protocol(module["protocol"]),
        ),
        (
            "tombstone_extension_id",
            Raw(
                "None"
                if module["tombstone_extension_id"] is None
                else f"Some({module['tombstone_extension_id']})"
            ),
        ),
        ("protocol_variants", rust_strings(module["protocol_variants"])),
        ("commands", rust_strings(module["commands"])),
        ("config_keys", rust_strings(module["config_keys"])),
        ("actions", rust_strings(module["actions"], prefix=action_prefix)),
        (
            "advertised_actions",
            Rec(
                "RegistryAdvertisedActions",
                [
                    ("host", rust_strings(module["advertised_actions"]["host"])),
                    (
                        "controller",
                        rust_strings(module["advertised_actions"]["controller"]),
                    ),
                ],
                " {",
                "}",
                ": ",
                True,
                True,
            ),
        ),
        ("notice_kinds", rust_strings(module["notice_kinds"])),
        (
            "shared_fields",
            Seq(
                [
                    Rec(
                        "RegistrySharedField",
                        [
                            ("record", Raw(quote(item["record"]))),
                            ("field", Raw(quote(item["field"]))),
                            ("version", Raw(str(item["version"]))),
                        ],
                        " {",
                        "}",
                        ": ",
                        True,
                        True,
                    )
                    for item in module["shared_fields"]
                ],
                "&[",
                "]",
                "&[]",
            ),
        ),
        (
            "provisional_declarations",
            rust_strings(module["provisional_declarations"]),
        ),
        (
            "read_only_semantics",
            Raw(
                "None"
                if module["read_only_semantics"] is None
                else f"Some(ReadOnlyKind::{module['read_only_semantics']})"
            ),
        ),
        ("advertise_priority", Raw(str(module["advertise_priority"]))),
        (
            "session_modes",
            Seq(
                [Raw(f"SessionMode::{v}") for v in module["session_modes"]],
                "&[",
                "]",
                "&[]",
            ),
        ),
        (
            "coalesce_key",
            Raw(
                "None"
                if module["coalesce_key"] is None
                else f"Some({quote(module['coalesce_key'])})"
            ),
        ),
        ("role_code_paths", rust_role_paths(module["role_code_paths"])),
        ("policy_tags", rust_strings(module["policy_tags"])),
        ("default_enabled", Raw("true" if module["default_enabled"] else "false")),
        ("settings_schema", rust_settings_schema(module["settings_schema"])),
        ("settings_version", Raw(str(module["settings_version"]))),
        ("data_version", Raw(str(module["data_version"]))),
        (
            "migration",
            Raw("None")
            if module["migration"] is None
            else Wrap(
                "Some(",
                Rec(
                    "RegistryMigrationRef",
                    [
                        ("from", Raw(str(module["migration"]["from"]))),
                        ("to", Raw(str(module["migration"]["to"]))),
                        ("path", Raw(quote(module["migration"]["path"]))),
                    ],
                    " {",
                    "}",
                    ": ",
                    True,
                    True,
                ),
                ")",
            ),
        ),
        ("data_retention", rust_data_retention(module["data_retention"])),
        ("shared_data", rust_strings(module["shared_data"])),
        (
            "assets",
            Seq(
                [
                    Rec(
                        "RegistryAssetRef",
                        [
                            ("name", Raw(quote(item["name"]))),
                            ("kind", Raw(f"AssetKind::{item['kind']}")),
                            ("platforms", rust_platforms(item["platforms"])),
                        ],
                        " {",
                        "}",
                        ": ",
                        True,
                        True,
                    )
                    for item in module["assets"]
                ],
                "&[",
                "]",
                "&[]",
            ),
        ),
        (
            "services",
            Seq(
                [
                    Rec(
                        "RegistryServiceRef",
                        [
                            ("name", Raw(quote(item["name"]))),
                            ("kind", Raw(f"ServiceKind::{item['kind']}")),
                            ("platforms", rust_platforms(item["platforms"])),
                        ],
                        " {",
                        "}",
                        ": ",
                        True,
                        True,
                    )
                    for item in module["services"]
                ],
                "&[",
                "]",
                "&[]",
            ),
        ),
        (
            "ui_surfaces",
            Seq(
                [Raw(f"UiSurface::{v}") for v in module["ui_surfaces"]],
                "&[",
                "]",
                "&[]",
            ),
        ),
        (
            "audit_events",
            Seq(
                [
                    Raw(f"AuditEventKind::{AUDIT_EVENT_RUST[v]}")
                    for v in module["audit_events"]
                ],
                "&[",
                "]",
                "&[]",
            ),
        ),
        (
            "lifecycle_hooks",
            Seq(
                [Raw(f"LifecycleHook::{v}") for v in module["lifecycle_hooks"]],
                "&[",
                "]",
                "&[]",
            ),
        ),
        (
            "max_datagram_rate_per_sec",
            Raw(
                "None"
                if module["max_datagram_rate_per_sec"] is None
                else f"Some({module['max_datagram_rate_per_sec']})"
            ),
        ),
    ]
    return Rec("RegistryEntry", fields, " {", "}", ": ", True, True)


def render_rust(modules: list[dict]) -> str:
    registry_lines = ["pub static REGISTRY: [RegistryEntry; 61] = ["]
    for module in modules:
        entry_lines = render_node(rust_manifest_entry(module), 4, 4)
        entry_lines[-1] += ","
        registry_lines.extend(entry_lines)
    registry_lines.append("];")
    registry_text = "\n".join(registry_lines)

    all_variants = [rust_variant(module["id"]) for module in modules]
    enum_lines = [
        "/// Compile-time module identifier derived from the manifest registry.",
        "#[rustfmt::skip]",
        "#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]",
        "pub enum ModuleId {",
    ]
    for module in modules:
        enum_lines.append(f"    /// `{module['id']}`")
        enum_lines.append(f"    {rust_variant(module['id'])},")
    enum_lines.append("}")
    enum_lines.append("")

    impl_lines = [
        "/// Compile-time operations on the generated module identifiers.",
        "#[rustfmt::skip]",
        "impl ModuleId {",
        "    /// All module identifiers in manifest declaration order.",
        "    pub const ALL: [ModuleId; 61] = [",
    ]
    for variant in all_variants:
        impl_lines.append(f"        ModuleId::{variant},")
    impl_lines.extend(
        [
            "    ];",
            "",
            "    /// Returns the manifest identifier string.",
            "    pub const fn as_str(self) -> &'static str {",
            "        match self {",
        ]
    )
    for module, variant in zip(modules, all_variants):
        impl_lines.append(f"            ModuleId::{variant} => {quote(module['id'])},")
    impl_lines.extend(
        [
            "        }",
            "    }",
            "",
            "    /// Resolves a manifest identifier string to its compile-time id.",
            "    pub fn parse(value: &str) -> Option<Self> {",
            "        let id = match value {",
        ]
    )
    for module, variant in zip(modules, all_variants):
        impl_lines.append(f"            {quote(module['id'])} => ModuleId::{variant},")
    impl_lines.extend(
        [
            "            _ => return None,",
            "        };",
            "        Some(id)",
            "    }",
            "}",
            "",
        ]
    )

    app_lines = [
        "/// Explicit compile-time registry declared by the generated bindings.",
        "///",
        "/// Apps consume this list statically; dynamic registration and reflection",
        "/// are forbidden.",
        "#[rustfmt::skip]",
        "pub static APP_REGISTRY: AppRegistry = AppRegistry::new(&[",
    ]
    for variant in all_variants:
        app_lines.append(f"    ModuleId::{variant},")
    app_lines.extend(
        [
            "]);",
            "",
            "/// Looks up a generated registry entry by compile-time module identifier.",
            "pub fn entry(id: ModuleId) -> Option<&'static RegistryEntry> {",
            "    REGISTRY.iter().find(|entry| entry.id == id)",
            "}",
            "",
        ]
    )

    combined = registry_text + "\n" + "\n".join(enum_lines) + "\n".join(impl_lines)
    used_super = [
        name
        for name in RUST_SUPER_TYPES
        if name == "AppRegistry"
        or name == "RegistryEntry"
        or re.search(rf"\b{name}\b", combined)
    ]
    used_manifest = [
        name
        for name in RUST_MANIFEST_TYPES
        if re.search(rf"\b{name}::", registry_text)
    ]
    audit_used = re.search(rf"\b{RUST_AUDIT_TYPE}::", registry_text) is not None
    import_lines = [f"use super::{name};" for name in used_super]
    if audit_used:
        import_lines.append(f"use crate::audit::{RUST_AUDIT_TYPE};")
    import_lines.extend(
        f"use crate::manifest::{name};" for name in used_manifest
    )

    header = [
        "//! Generated module registry bindings for the 61 catalog manifests (M0-03).",
        "//!",
        "//! Source: `crates/rete-module/seeds/manifests.json`, produced by the",
        "//! M0-04 seed generator `generate_seed_manifests.py`. Generated by",
        "//! `crates/rete-module/scripts/generate_registry_bindings.py`; do not",
        "//! edit by hand. Run the script with `--check` to verify drift.",
        "//!",
        "//! Every list is an explicit compile-time declaration. Dynamic",
        "//! registration and reflection are intentionally absent.",
    ]
    if import_lines:
        header.append("")
        header.extend(import_lines)
    header.append("")

    return "\n".join(
        header
        + enum_lines[:-1]
        + [""]
        + impl_lines[:-1]
        + [
            "",
            "/// The 61 generated manifest entries in manifest declaration order.",
            "#[rustfmt::skip]",
            registry_text,
            "",
            "\n".join(app_lines),
        ]
    )


# ---------------------------------------------------------------------------
# TypeScript rendering
# ---------------------------------------------------------------------------


def ts_obj(fields: list[tuple[str, object]]) -> Rec:
    return Rec("", fields, "{", "}", ": ", True, True)


def ts_array(items: list) -> Seq:
    return Seq(items, "[", "]", "[]", True)


def ts_dependency(dep: dict) -> Rec:
    build = dep["build_when"]
    return ts_obj(
        [
            ("module", Raw(quote(dep["module"]))),
            ("forRole", Raw(quote(dep["for_role"]))),
            ("targetRole", Raw(quote(dep["target_role"]))),
            (
                "buildWhen",
                ts_obj(
                    [
                        ("platforms", ts_array([Raw(quote(v)) for v in build["platforms"]])),
                        ("roles", ts_array([Raw(quote(v)) for v in build["roles"]])),
                        ("forRole", Raw(quote(build["for_role"]))),
                    ]
                ),
            ),
            (
                "runtimeWhen",
                Raw("null")
                if dep["runtime_when"] is None
                else Raw(quote(dep["runtime_when"])),
            ),
        ]
    )


def ts_permission(permission: dict) -> Rec:
    return ts_obj(
        [
            ("permission", Raw(quote(permission["permission"]))),
            ("platforms", ts_array([Raw(quote(v)) for v in permission["platforms"]])),
            ("roles", ts_array([Raw(quote(v)) for v in permission["roles"]])),
        ]
    )


def ts_protocol(protocol: dict) -> Rec:
    return ts_obj(
        [
            ("extensionId", Raw(str(protocol["extension_id"]))),
            ("wireMin", Raw(str(protocol["wire_min"]))),
            ("wireMax", Raw(str(protocol["wire_max"]))),
            ("wireSecurityFloor", Raw(str(protocol["wire_security_floor"]))),
            ("lanes", ts_array([Raw(quote(v)) for v in protocol["lanes"]])),
            ("maxFrameBytes", Raw(str(protocol["max_frame_bytes"]))),
            ("queueBytes", Raw(str(protocol["queue_bytes"]))),
            ("dropPolicy", Raw(quote(protocol["drop_policy"]))),
            ("maxSubsessions", Raw(str(protocol["max_subsessions"]))),
        ]
    )


def ts_setting_kind(kind: dict) -> Rec:
    tag = kind["tag"]
    fields: list[tuple[str, object]] = [("type", Raw(quote(tag)))]
    if tag == "Int":
        fields.extend(
            [
                ("min", Raw(str(kind["min"]))),
                ("max", Raw(str(kind["max"]))),
            ]
        )
    elif tag == "String":
        fields.append(("maxBytes", Raw(str(kind["max_bytes"]))))
    elif tag == "Enum":
        fields.append(
            ("values", ts_array([Raw(quote(v)) for v in kind["values"]]))
        )
    return ts_obj(fields)


def ts_settings_schema(schema: dict | None) -> object:
    if schema is None:
        return Raw("null")
    return ts_obj(
        [
            (
                "keys",
                ts_array(
                    [
                        ts_obj(
                            [
                                ("key", Raw(quote(item["key"]))),
                                ("kind", ts_setting_kind(item["kind"])),
                            ]
                        )
                        for item in schema["keys"]
                    ]
                ),
            )
        ]
    )


def ts_data_retention(retention: dict) -> object:
    if retention["tag"] == "KeepDays":
        return ts_obj([("keepDays", Raw(str(retention["days"])))])
    return Raw(quote(retention["tag"]))


def ts_manifest_entry(module: dict) -> Rec:
    fields: list[tuple[str, object]] = [
        ("schemaVersion", Raw(str(module["schema_version"]))),
        ("id", Raw(quote(module["id"]))),
        ("version", Raw(quote(module["version"]))),
        ("kind", Raw(quote(module["kind"]))),
        ("dependsOn", ts_array([ts_dependency(dep) for dep in module["depends_on"]])),
        (
            "conflictsWith",
            ts_array([Raw(quote(v)) for v in module["conflicts_with"]]),
        ),
        (
            "platforms",
            ts_obj(
                [
                    (key, ts_array([Raw(quote(v)) for v in module["platforms"][key]]))
                    for key in ROLE_KEYS
                ]
            ),
        ),
        ("roles", ts_array([Raw(quote(v)) for v in module["roles"]])),
        (
            "entitlement",
            Raw("null") if module["entitlement"] is None else Raw(quote(module["entitlement"])),
        ),
        ("sharing", Raw(quote(module["sharing"]))),
        (
            "permissions",
            ts_array([ts_permission(item) for item in module["permissions"]]),
        ),
        (
            "protocolSpec",
            Raw("null") if module["protocol"] is None else ts_protocol(module["protocol"]),
        ),
        (
            "tombstoneExtensionId",
            Raw("null")
            if module["tombstone_extension_id"] is None
            else Raw(str(module["tombstone_extension_id"])),
        ),
        ("protocolVariants", ts_strings(module["protocol_variants"])),
        ("commands", ts_strings(module["commands"])),
        ("configKeys", ts_strings(module["config_keys"])),
        ("actions", ts_strings(module["actions"])),
        (
            "advertisedActions",
            ts_obj(
                [
                    ("host", ts_strings(module["advertised_actions"]["host"])),
                    (
                        "controller",
                        ts_strings(module["advertised_actions"]["controller"]),
                    ),
                ]
            ),
        ),
        ("noticeKinds", ts_strings(module["notice_kinds"])),
        (
            "sharedFields",
            ts_array(
                [
                    ts_obj(
                        [
                            ("record", Raw(quote(item["record"]))),
                            ("field", Raw(quote(item["field"]))),
                            ("version", Raw(str(item["version"]))),
                        ]
                    )
                    for item in module["shared_fields"]
                ]
            ),
        ),
        (
            "provisionalDeclarations",
            ts_strings(module["provisional_declarations"]),
        ),
        (
            "readOnlySemantics",
            Raw("null")
            if module["read_only_semantics"] is None
            else Raw(quote(module["read_only_semantics"])),
        ),
        ("advertisePriority", Raw(str(module["advertise_priority"]))),
        (
            "sessionModes",
            ts_array([Raw(quote(v)) for v in module["session_modes"]]),
        ),
        (
            "coalesceKey",
            Raw("null") if module["coalesce_key"] is None else Raw(quote(module["coalesce_key"])),
        ),
        (
            "roleCodePaths",
            ts_obj(
                [
                    (key, ts_strings(module["role_code_paths"][key]))
                    for key in ROLE_KEYS
                ]
            ),
        ),
        ("policyTags", ts_strings(module["policy_tags"])),
        ("defaultEnabled", Raw("true" if module["default_enabled"] else "false")),
        ("settingsSchema", ts_settings_schema(module["settings_schema"])),
        ("settingsVersion", Raw(str(module["settings_version"]))),
        ("dataVersion", Raw(str(module["data_version"]))),
        (
            "migration",
            Raw("null")
            if module["migration"] is None
            else ts_obj(
                [
                    ("from", Raw(str(module["migration"]["from"]))),
                    ("to", Raw(str(module["migration"]["to"]))),
                    ("path", Raw(quote(module["migration"]["path"]))),
                ]
            ),
        ),
        ("dataRetention", ts_data_retention(module["data_retention"])),
        ("sharedData", ts_strings(module["shared_data"])),
        (
            "assets",
            ts_array(
                [
                    ts_obj(
                        [
                            ("name", Raw(quote(item["name"]))),
                            ("kind", Raw(quote(item["kind"]))),
                            (
                                "platforms",
                                ts_array([Raw(quote(v)) for v in item["platforms"]]),
                            ),
                        ]
                    )
                    for item in module["assets"]
                ]
            ),
        ),
        (
            "services",
            ts_array(
                [
                    ts_obj(
                        [
                            ("name", Raw(quote(item["name"]))),
                            ("kind", Raw(quote(item["kind"]))),
                            (
                                "platforms",
                                ts_array([Raw(quote(v)) for v in item["platforms"]]),
                            ),
                        ]
                    )
                    for item in module["services"]
                ]
            ),
        ),
        (
            "uiSurfaces",
            ts_array([Raw(quote(v)) for v in module["ui_surfaces"]]),
        ),
        (
            "auditEvents",
            ts_array([Raw(quote(v)) for v in module["audit_events"]]),
        ),
        (
            "lifecycleHooks",
            ts_array([Raw(quote(v)) for v in module["lifecycle_hooks"]]),
        ),
        (
            "maxDatagramRatePerSec",
            Raw("null")
            if module["max_datagram_rate_per_sec"] is None
            else Raw(str(module["max_datagram_rate_per_sec"])),
        ),
    ]
    return ts_obj(fields)


def render_ts(modules: list[dict]) -> str:
    lines: list[str] = [
        "// Generated module registry bindings for the 61 catalog manifests (M0-03).",
        "//",
        "// Source: crates/rete-module/seeds/manifests.json, produced by the",
        "// M0-04 seed generator generate_seed_manifests.py. Generated by",
        "// crates/rete-module/scripts/generate_registry_bindings.py; do not",
        "// edit by hand. Run the script with --check to verify drift.",
        "//",
        "// Every list is an explicit compile-time declaration. Dynamic",
        "// registration and reflection are intentionally absent.",
        "",
        "export const SCHEMA_VERSION = 1 as const;",
        "export const MODULE_COUNT = 61 as const;",
        "",
        "export type ModuleId =",
    ]
    for module in modules:
        lines.append(f"  | {quote(module['id'])}")
    lines[-1] += ";"
    lines += [
        "",
        "export type Platform =",
        "  | " + " | ".join(quote(v) for v in PLATFORM_NAMES) + ";",
        "",
        "export type Role =",
        "  | " + " | ".join(quote(v) for v in ROLE_NAMES) + ";",
        "",
        "export type ModuleKind =",
        "  | " + " | ".join(quote(v) for v in MODULE_KIND_NAMES) + ";",
        "",
        "export type Permission =",
        "  | " + " | ".join(quote(v) for v in PERMISSION_NAMES) + ";",
        "",
        "export type SessionMode =",
        "  | " + " | ".join(quote(v) for v in SESSION_MODE_NAMES) + ";",
        "",
        "export type ReadOnlyKind =",
        "  | " + " | ".join(quote(v) for v in READ_ONLY_NAMES) + ";",
        "",
        "export type Sharing =",
        "  | " + " | ".join(quote(v) for v in SHARING_NAMES) + ";",
        "",
        "export type RuntimePath =",
        "  | " + " | ".join(quote(v) for v in RUNTIME_PATH_NAMES) + ";",
        "",
        "export type Lane = " + " | ".join(quote(v) for v in LANE_NAMES) + ";",
        "",
        "export type DropPolicy =",
        "  | " + " | ".join(quote(v) for v in DROP_POLICY_NAMES) + ";",
        "",
        "export type AssetKind =",
        "  | " + " | ".join(quote(v) for v in ASSET_KIND_NAMES) + ";",
        "",
        "export type ServiceKind =",
        "  | " + " | ".join(quote(v) for v in SERVICE_KIND_NAMES) + ";",
        "",
        "export type UiSurface =",
        "  | " + " | ".join(quote(v) for v in UI_SURFACE_NAMES) + ";",
        "",
        "export type LifecycleHook =",
        "  | " + " | ".join(quote(v) for v in LIFECYCLE_HOOK_NAMES) + ";",
        "",
        "export type AuditEventKind =",
        "  | " + " | ".join(quote(v) for v in AUDIT_EVENT_NAMES) + ";",
        "",
        "export type DataRetention =",
        '  | "KeepOnDisable"',
        '  | "DeleteOnDisable"',
        "  | { readonly keepDays: number };",
        "",
        "export type SettingKind =",
        '  | { readonly type: "Bool" }',
        '  | { readonly type: "Int"; readonly min: number; readonly max: number }',
        '  | { readonly type: "String"; readonly maxBytes: number }',
        '  | { readonly type: "Enum"; readonly values: readonly string[] };',
        "",
        "export interface SettingKey {",
        "  readonly key: string;",
        "  readonly kind: SettingKind;",
        "}",
        "",
        "export interface SettingsSchema {",
        "  readonly keys: readonly SettingKey[];",
        "}",
        "",
        "export interface BuildWhen {",
        "  readonly platforms: readonly Platform[];",
        "  readonly roles: readonly Role[];",
        "  readonly forRole: Role;",
        "}",
        "",
        "export interface Dependency {",
        "  readonly module: ModuleId;",
        "  readonly forRole: Role;",
        "  readonly targetRole: Role;",
        "  readonly buildWhen: BuildWhen;",
        "  readonly runtimeWhen: RuntimePath | null;",
        "}",
        "",
        "export interface PermissionGrant {",
        "  readonly permission: Permission;",
        "  readonly platforms: readonly Platform[];",
        "  readonly roles: readonly Role[];",
        "}",
        "",
        "export interface ProtocolSpec {",
        "  readonly extensionId: number;",
        "  readonly wireMin: number;",
        "  readonly wireMax: number;",
        "  readonly wireSecurityFloor: number;",
        "  readonly lanes: readonly Lane[];",
        "  readonly maxFrameBytes: number;",
        "  readonly queueBytes: number;",
        "  readonly dropPolicy: DropPolicy;",
        "  readonly maxSubsessions: number;",
        "}",
        "",
        "export interface AdvertisedActions {",
        "  readonly host: readonly string[];",
        "  readonly controller: readonly string[];",
        "}",
        "",
        "export interface SharedField {",
        "  readonly record: string;",
        "  readonly field: string;",
        "  readonly version: number;",
        "}",
        "",
        "export interface RolePlatforms {",
        "  readonly host: readonly Platform[];",
        "  readonly controller: readonly Platform[];",
        "  readonly relay: readonly Platform[];",
        "  readonly agent: readonly Platform[];",
        "  readonly local: readonly Platform[];",
        "  readonly server: readonly Platform[];",
        "}",
        "",
        "export interface RoleCodePaths {",
        "  readonly host: readonly string[];",
        "  readonly controller: readonly string[];",
        "  readonly relay: readonly string[];",
        "  readonly agent: readonly string[];",
        "  readonly local: readonly string[];",
        "  readonly server: readonly string[];",
        "}",
        "",
        "export interface MigrationRef {",
        "  readonly from: number;",
        "  readonly to: number;",
        "  readonly path: string;",
        "}",
        "",
        "export interface AssetRef {",
        "  readonly name: string;",
        "  readonly kind: AssetKind;",
        "  readonly platforms: readonly Platform[];",
        "}",
        "",
        "export interface ServiceRef {",
        "  readonly name: string;",
        "  readonly kind: ServiceKind;",
        "  readonly platforms: readonly Platform[];",
        "}",
        "",
        "export interface ModuleManifest {",
        "  readonly schemaVersion: number;",
        "  readonly id: ModuleId;",
        "  readonly version: string;",
        "  readonly kind: ModuleKind;",
        "  readonly dependsOn: readonly Dependency[];",
        "  readonly conflictsWith: readonly ModuleId[];",
        "  readonly platforms: RolePlatforms;",
        "  readonly roles: readonly Role[];",
        "  readonly entitlement: string | null;",
        "  readonly sharing: Sharing;",
        "  readonly permissions: readonly PermissionGrant[];",
        "  readonly protocolSpec: ProtocolSpec | null;",
        "  readonly tombstoneExtensionId: number | null;",
        "  readonly protocolVariants: readonly string[];",
        "  readonly commands: readonly string[];",
        "  readonly configKeys: readonly string[];",
        "  readonly actions: readonly string[];",
        "  readonly advertisedActions: AdvertisedActions;",
        "  readonly noticeKinds: readonly string[];",
        "  readonly sharedFields: readonly SharedField[];",
        "  readonly provisionalDeclarations: readonly string[];",
        "  readonly readOnlySemantics: ReadOnlyKind | null;",
        "  readonly advertisePriority: number;",
        "  readonly sessionModes: readonly SessionMode[];",
        "  readonly coalesceKey: string | null;",
        "  readonly roleCodePaths: RoleCodePaths;",
        "  readonly policyTags: readonly string[];",
        "  readonly defaultEnabled: boolean;",
        "  readonly settingsSchema: SettingsSchema | null;",
        "  readonly settingsVersion: number;",
        "  readonly dataVersion: number;",
        "  readonly migration: MigrationRef | null;",
        "  readonly dataRetention: DataRetention;",
        "  readonly sharedData: readonly string[];",
        "  readonly assets: readonly AssetRef[];",
        "  readonly services: readonly ServiceRef[];",
        "  readonly uiSurfaces: readonly UiSurface[];",
        "  readonly auditEvents: readonly AuditEventKind[];",
        "  readonly lifecycleHooks: readonly LifecycleHook[];",
        "  readonly maxDatagramRatePerSec: number | null;",
        "}",
        "",
        "export const REGISTRY: readonly ModuleManifest[] = [",
    ]
    for module in modules:
        entry_lines = render_node(ts_manifest_entry(module), 2, 2)
        entry_lines[-1] += ","
        lines.extend(entry_lines)
    lines += [
        "];",
        "",
        "const REGISTRY_INDEX: Readonly<Record<ModuleId, number>> = {",
    ]
    for index, module in enumerate(modules):
        lines.append(f"  {quote(module['id'])}: {index},")
    lines += [
        "};",
        "",
        "/** Looks up a generated registry entry by compile-time module identifier. */",
        "export function registryEntry(id: ModuleId): ModuleManifest {",
        "  return REGISTRY[REGISTRY_INDEX[id]];",
        "}",
        "",
        "/** Explicit compile-time registry list declared by an app binding. */",
        "export type AppRegistry = readonly ModuleId[];",
        "",
        "export const APP_REGISTRY: AppRegistry = [",
    ]
    for module in modules:
        lines.append(f"  {quote(module['id'])},")
    lines += [
        "];",
        "",
        "/** Resolves an explicit app registry list to generated manifests. */",
        "export function registryManifests(",
        "  registry: AppRegistry,",
        "): readonly ModuleManifest[] {",
        "  return registry.map((id) => registryEntry(id));",
        "}",
        "",
    ]
    return "\n".join(lines)


# ---------------------------------------------------------------------------
# Kotlin rendering
# ---------------------------------------------------------------------------


def kt_list(items: list) -> Seq:
    return Seq(items, "listOf(", ")", "emptyList()", True)


def kt_call(name: str, fields: list[tuple[str, object]]) -> Rec:
    return Rec(name, fields, "(", ")", " = ", True, False)


def kt_dependency(dep: dict) -> Rec:
    build = dep["build_when"]
    return kt_call(
        "Dependency",
        [
            ("module", Raw(f"ModuleId.{kotlin_module_constant(dep['module'])}")),
            ("forRole", Raw(f"Role.{kotlin_constant(dep['for_role'])}")),
            ("targetRole", Raw(f"Role.{kotlin_constant(dep['target_role'])}")),
            (
                "buildWhen",
                kt_call(
                    "BuildWhen",
                    [
                        (
                            "platforms",
                            kt_list(
                                [
                                    Raw(f"Platform.{kotlin_constant(v)}")
                                    for v in build["platforms"]
                                ]
                            ),
                        ),
                        (
                            "roles",
                            kt_list(
                                [Raw(f"Role.{kotlin_constant(v)}") for v in build["roles"]]
                            ),
                        ),
                        ("forRole", Raw(f"Role.{kotlin_constant(build['for_role'])}")),
                    ],
                ),
            ),
            (
                "runtimeWhen",
                Raw("null")
                if dep["runtime_when"] is None
                else Raw(f"RuntimePath.{kotlin_constant(dep['runtime_when'])}"),
            ),
        ],
    )


def kt_permission(permission: dict) -> Rec:
    return kt_call(
        "PermissionGrant",
        [
            ("permission", Raw(f"Permission.{kotlin_constant(permission['permission'])}")),
            (
                "platforms",
                kt_list(
                    [Raw(f"Platform.{kotlin_constant(v)}") for v in permission["platforms"]]
                ),
            ),
            (
                "roles",
                kt_list([Raw(f"Role.{kotlin_constant(v)}") for v in permission["roles"]]),
            ),
        ],
    )


def kt_protocol(protocol: dict) -> Rec:
    return kt_call(
        "ProtocolSpec",
        [
            ("extensionId", Raw(str(protocol["extension_id"]))),
            ("wireMin", Raw(str(protocol["wire_min"]))),
            ("wireMax", Raw(str(protocol["wire_max"]))),
            ("wireSecurityFloor", Raw(str(protocol["wire_security_floor"]))),
            (
                "lanes",
                kt_list([Raw(f"Lane.{kotlin_constant(v)}") for v in protocol["lanes"]]),
            ),
            ("maxFrameBytes", Raw(str(protocol["max_frame_bytes"]))),
            ("queueBytes", Raw(str(protocol["queue_bytes"]))),
            (
                "dropPolicy",
                Raw(f"DropPolicy.{kotlin_constant(protocol['drop_policy'])}"),
            ),
            ("maxSubsessions", Raw(str(protocol["max_subsessions"]))),
        ],
    )


def kt_setting_kind(kind: dict) -> object:
    tag = kind["tag"]
    if tag == "Bool":
        return Raw("SettingKind.Bool")
    if tag == "Int":
        return kt_call(
            "SettingKind.IntSetting",
            [("min", Raw(f"{kind['min']}L")), ("max", Raw(f"{kind['max']}L"))],
        )
    if tag == "String":
        return kt_call(
            "SettingKind.StringSetting",
            [("maxBytes", Raw(str(kind["max_bytes"])))],
        )
    return kt_call(
        "SettingKind.EnumSetting",
        [
            (
                "values",
                kt_list([Raw(kotlin_str(v)) for v in kind["values"]]),
            )
        ],
    )


def kt_settings_schema(schema: dict | None) -> object:
    if schema is None:
        return Raw("null")
    return kt_call(
        "SettingsSchema",
        [
            (
                "keys",
                kt_list(
                    [
                        kt_call(
                            "SettingKey",
                            [
                                ("key", Raw(kotlin_str(item["key"]))),
                                ("kind", kt_setting_kind(item["kind"])),
                            ],
                        )
                        for item in schema["keys"]
                    ]
                ),
            )
        ],
    )


def kt_data_retention(retention: dict) -> Raw:
    if retention["tag"] == "KeepDays":
        return Raw(f"DataRetention.KeepDays({retention['days']})")
    return Raw(f"DataRetention.{retention['tag']}")


def kt_manifest_entry(module: dict) -> Rec:
    fields: list[tuple[str, object]] = [
        ("schemaVersion", Raw(str(module["schema_version"]))),
        ("id", Raw(f"ModuleId.{kotlin_module_constant(module['id'])}")),
        ("version", Raw(kotlin_str(module["version"]))),
        ("kind", Raw(f"ModuleKind.{kotlin_constant(module['kind'])}")),
        ("dependsOn", kt_list([kt_dependency(dep) for dep in module["depends_on"]])),
        (
            "conflictsWith",
            kt_list(
                [
                    Raw(f"ModuleId.{kotlin_module_constant(v)}")
                    for v in module["conflicts_with"]
                ]
            ),
        ),
        (
            "platforms",
            kt_call(
                "RolePlatforms",
                [
                    (
                        camel(key),
                        kt_list(
                            [
                                Raw(f"Platform.{kotlin_constant(v)}")
                                for v in module["platforms"][key]
                            ]
                        ),
                    )
                    for key in ROLE_KEYS
                ],
            ),
        ),
        (
            "roles",
            kt_list(
                [Raw(f"Role.{kotlin_constant(v)}") for v in module["roles"]]
            ),
        ),
        (
            "entitlement",
            Raw("null")
            if module["entitlement"] is None
            else Raw(kotlin_str(module["entitlement"])),
        ),
        ("sharing", Raw(f"Sharing.{kotlin_constant(module['sharing'])}")),
        (
            "permissions",
            kt_list([kt_permission(item) for item in module["permissions"]]),
        ),
        (
            "protocolSpec",
            Raw("null")
            if module["protocol"] is None
            else kt_protocol(module["protocol"]),
        ),
        (
            "tombstoneExtensionId",
            Raw("null")
            if module["tombstone_extension_id"] is None
            else Raw(str(module["tombstone_extension_id"])),
        ),
        (
            "protocolVariants",
            kt_list([Raw(kotlin_str(v)) for v in module["protocol_variants"]]),
        ),
        ("commands", kt_list([Raw(kotlin_str(v)) for v in module["commands"]])),
        ("configKeys", kt_list([Raw(kotlin_str(v)) for v in module["config_keys"]])),
        ("actions", kt_list([Raw(kotlin_str(v)) for v in module["actions"]])),
        (
            "advertisedActions",
            kt_call(
                "AdvertisedActions",
                [
                    (
                        "host",
                        kt_list(
                            [
                                Raw(kotlin_str(v))
                                for v in module["advertised_actions"]["host"]
                            ]
                        ),
                    ),
                    (
                        "controller",
                        kt_list(
                            [
                                Raw(kotlin_str(v))
                                for v in module["advertised_actions"]["controller"]
                            ]
                        ),
                    ),
                ],
            ),
        ),
        (
            "noticeKinds",
            kt_list([Raw(kotlin_str(v)) for v in module["notice_kinds"]]),
        ),
        (
            "sharedFields",
            kt_list(
                [
                    kt_call(
                        "SharedField",
                        [
                            ("record", Raw(kotlin_str(item["record"]))),
                            ("field", Raw(kotlin_str(item["field"]))),
                            ("version", Raw(str(item["version"]))),
                        ],
                    )
                    for item in module["shared_fields"]
                ]
            ),
        ),
        (
            "provisionalDeclarations",
            kt_list([Raw(kotlin_str(v)) for v in module["provisional_declarations"]]),
        ),
        (
            "readOnlySemantics",
            Raw("null")
            if module["read_only_semantics"] is None
            else Raw(f"ReadOnlyKind.{kotlin_constant(module['read_only_semantics'])}"),
        ),
        ("advertisePriority", Raw(str(module["advertise_priority"]))),
        (
            "sessionModes",
            kt_list(
                [
                    Raw(f"SessionMode.{kotlin_constant(v)}")
                    for v in module["session_modes"]
                ]
            ),
        ),
        (
            "coalesceKey",
            Raw("null")
            if module["coalesce_key"] is None
            else Raw(kotlin_str(module["coalesce_key"])),
        ),
        (
            "roleCodePaths",
            kt_call(
                "RoleCodePaths",
                [
                    (
                        camel(key),
                        kt_list(
                            [Raw(kotlin_str(v)) for v in module["role_code_paths"][key]]
                        ),
                    )
                    for key in ROLE_KEYS
                ],
            ),
        ),
        ("policyTags", kt_list([Raw(kotlin_str(v)) for v in module["policy_tags"]])),
        ("defaultEnabled", Raw("true" if module["default_enabled"] else "false")),
        ("settingsSchema", kt_settings_schema(module["settings_schema"])),
        ("settingsVersion", Raw(str(module["settings_version"]))),
        ("dataVersion", Raw(str(module["data_version"]))),
        (
            "migration",
            Raw("null")
            if module["migration"] is None
            else kt_call(
                "MigrationRef",
                [
                    ("from", Raw(str(module["migration"]["from"]))),
                    ("to", Raw(str(module["migration"]["to"]))),
                    ("path", Raw(kotlin_str(module["migration"]["path"]))),
                ],
            ),
        ),
        ("dataRetention", kt_data_retention(module["data_retention"])),
        (
            "sharedData",
            kt_list([Raw(kotlin_str(v)) for v in module["shared_data"]]),
        ),
        (
            "assets",
            kt_list(
                [
                    kt_call(
                        "AssetRef",
                        [
                            ("name", Raw(kotlin_str(item["name"]))),
                            ("kind", Raw(f"AssetKind.{kotlin_constant(item['kind'])}")),
                            (
                                "platforms",
                                kt_list(
                                    [
                                        Raw(f"Platform.{kotlin_constant(v)}")
                                        for v in item["platforms"]
                                    ]
                                ),
                            ),
                        ],
                    )
                    for item in module["assets"]
                ]
            ),
        ),
        (
            "services",
            kt_list(
                [
                    kt_call(
                        "ServiceRef",
                        [
                            ("name", Raw(kotlin_str(item["name"]))),
                            ("kind", Raw(f"ServiceKind.{kotlin_constant(item['kind'])}")),
                            (
                                "platforms",
                                kt_list(
                                    [
                                        Raw(f"Platform.{kotlin_constant(v)}")
                                        for v in item["platforms"]
                                    ]
                                ),
                            ),
                        ],
                    )
                    for item in module["services"]
                ]
            ),
        ),
        (
            "uiSurfaces",
            kt_list(
                [Raw(f"UiSurface.{kotlin_constant(v)}") for v in module["ui_surfaces"]]
            ),
        ),
        (
            "auditEvents",
            kt_list(
                [
                    Raw(f"AuditEventKind.{kotlin_constant(v)}")
                    for v in module["audit_events"]
                ]
            ),
        ),
        (
            "lifecycleHooks",
            kt_list(
                [
                    Raw(f"LifecycleHook.{kotlin_constant(v)}")
                    for v in module["lifecycle_hooks"]
                ]
            ),
        ),
        (
            "maxDatagramRatePerSec",
            Raw("null")
            if module["max_datagram_rate_per_sec"] is None
            else Raw(str(module["max_datagram_rate_per_sec"])),
        ),
    ]
    return kt_call("ModuleManifest", fields)


def kotlin_enum(name: str, values: tuple[str, ...], property: str) -> list[str]:
    lines = [f"    enum class {name}(val {property}: String) {{"]
    for value in values:
        lines.append(f"        {kotlin_constant(value)}({kotlin_str(value)}),")
    lines += ["    }", ""]
    return lines


def render_kotlin(modules: list[dict]) -> str:
    lines: list[str] = [
        "package app.rete.android.module",
        "",
        "/**",
        " * Generated module registry bindings for the 61 catalog manifests (M0-03).",
        " *",
        " * Source: crates/rete-module/seeds/manifests.json, produced by the M0-04",
        " * seed generator generate_seed_manifests.py. Generated by",
        " * crates/rete-module/scripts/generate_registry_bindings.py; do not edit",
        " * by hand. Run the script with --check to verify drift.",
        " *",
        " * Every list is an explicit compile-time declaration. Dynamic registration",
        " * and reflection are intentionally absent.",
        " */",
        '@Suppress("unused")',
        "object ModuleRegistryBindings {",
        "    /** Manifest schema version frozen for these bindings. */",
        "    const val SCHEMA_VERSION: Int = 1",
        "",
        "    /** Number of catalog modules in the generated registry. */",
        "    const val MODULE_COUNT: Int = 61",
        "",
        "    /** Compile-time module identifier derived from the manifest registry. */",
        "    enum class ModuleId(val id: String) {",
    ]
    for module in modules:
        lines.append(
            f"        {kotlin_module_constant(module['id'])}({kotlin_str(module['id'])}),"
        )
    lines += [
        "        ;",
        "",
        "        companion object {",
        "            /** Resolves a manifest identifier string to its compile-time id. */",
        "            fun fromId(id: String): ModuleId? = entries.firstOrNull { it.id == id }",
        "        }",
        "    }",
        "",
    ]
    lines += kotlin_enum("Platform", PLATFORM_NAMES, "wire")
    lines += kotlin_enum("Role", ROLE_NAMES, "wire")
    lines += kotlin_enum("ModuleKind", MODULE_KIND_NAMES, "wire")
    lines += kotlin_enum("Permission", PERMISSION_NAMES, "wire")
    lines += kotlin_enum("SessionMode", SESSION_MODE_NAMES, "wire")
    lines += kotlin_enum("ReadOnlyKind", READ_ONLY_NAMES, "wire")
    lines += kotlin_enum("Sharing", SHARING_NAMES, "wire")
    lines += kotlin_enum("RuntimePath", RUNTIME_PATH_NAMES, "wire")
    lines += kotlin_enum("Lane", LANE_NAMES, "wire")
    lines += kotlin_enum("DropPolicy", DROP_POLICY_NAMES, "wire")
    lines += kotlin_enum("AssetKind", ASSET_KIND_NAMES, "wire")
    lines += kotlin_enum("ServiceKind", SERVICE_KIND_NAMES, "wire")
    lines += kotlin_enum("UiSurface", UI_SURFACE_NAMES, "wire")
    lines += kotlin_enum("LifecycleHook", LIFECYCLE_HOOK_NAMES, "wire")
    lines += kotlin_enum("AuditEventKind", AUDIT_EVENT_NAMES, "wire")

    type_defs = """    /** Build condition of a role-scoped registry dependency. */
    class BuildWhen(
        val platforms: List<Platform>,
        val roles: List<Role>,
        val forRole: Role,
    )

    /** Role-scoped dependency entry. */
    class Dependency(
        val module: ModuleId,
        val forRole: Role,
        val targetRole: Role,
        val buildWhen: BuildWhen,
        val runtimeWhen: RuntimePath?,
    )

    /** Single-role permission declaration. */
    class PermissionGrant(
        val permission: Permission,
        val platforms: List<Platform>,
        val roles: List<Role>,
    )

    /** Protocol advertisement entry. */
    class ProtocolSpec(
        val extensionId: Int,
        val wireMin: Int,
        val wireMax: Int,
        val wireSecurityFloor: Int,
        val lanes: List<Lane>,
        val maxFrameBytes: Int,
        val queueBytes: Int,
        val dropPolicy: DropPolicy,
        val maxSubsessions: Int,
    )

    /** Advertised action names by role, indexed by global bit position. */
    class AdvertisedActions(
        val host: List<String>,
        val controller: List<String>,
    )

    /** Shared record field ownership entry. */
    class SharedField(
        val record: String,
        val field: String,
        val version: Int,
    )

    /** Role-keyed platform lists. */
    class RolePlatforms(
        val host: List<Platform>,
        val controller: List<Platform>,
        val relay: List<Platform>,
        val agent: List<Platform>,
        val local: List<Platform>,
        val server: List<Platform>,
    )

    /** Role-keyed code path declarations. */
    class RoleCodePaths(
        val host: List<String>,
        val controller: List<String>,
        val relay: List<String>,
        val agent: List<String>,
        val local: List<String>,
        val server: List<String>,
    )

    /** Value type of a declared setting key. */
    sealed class SettingKind {
        /** Boolean setting. */
        object Bool : SettingKind()

        /** Signed integer setting with inclusive bounds. */
        class IntSetting(val min: Long, val max: Long) : SettingKind()

        /** UTF-8 string setting with a byte length cap. */
        class StringSetting(val maxBytes: Int) : SettingKind()

        /** Enumerated string setting. */
        class EnumSetting(val values: List<String>) : SettingKind()
    }

    /** One key in a module settings schema. */
    class SettingKey(
        val key: String,
        val kind: SettingKind,
    )

    /** Typed settings schema for modules that own config keys. */
    class SettingsSchema(
        val keys: List<SettingKey>,
    )

    /** Settings or data migration reference. */
    class MigrationRef(
        val from: Int,
        val to: Int,
        val path: String,
    )

    /** Driver, helper or installer asset referenced by a module. */
    class AssetRef(
        val name: String,
        val kind: AssetKind,
        val platforms: List<Platform>,
    )

    /** OS service referenced by a module. */
    class ServiceRef(
        val name: String,
        val kind: ServiceKind,
        val platforms: List<Platform>,
    )

    /** Data retention policy when a module is disabled. */
    sealed class DataRetention {
        /** Keep data when the module is disabled. */
        object KeepOnDisable : DataRetention()

        /** Delete data when the module is disabled. */
        object DeleteOnDisable : DataRetention()

        /** Keep data for the given number of days. */
        class KeepDays(val days: Int) : DataRetention()
    }

    /** Generated compile-time manifest entry (40 fields). */
    class ModuleManifest(
        val schemaVersion: Int,
        val id: ModuleId,
        val version: String,
        val kind: ModuleKind,
        val dependsOn: List<Dependency>,
        val conflictsWith: List<ModuleId>,
        val platforms: RolePlatforms,
        val roles: List<Role>,
        val entitlement: String?,
        val sharing: Sharing,
        val permissions: List<PermissionGrant>,
        val protocolSpec: ProtocolSpec?,
        val tombstoneExtensionId: Int?,
        val protocolVariants: List<String>,
        val commands: List<String>,
        val configKeys: List<String>,
        val actions: List<String>,
        val advertisedActions: AdvertisedActions,
        val noticeKinds: List<String>,
        val sharedFields: List<SharedField>,
        val provisionalDeclarations: List<String>,
        val readOnlySemantics: ReadOnlyKind?,
        val advertisePriority: Int,
        val sessionModes: List<SessionMode>,
        val coalesceKey: String?,
        val roleCodePaths: RoleCodePaths,
        val policyTags: List<String>,
        val defaultEnabled: Boolean,
        val settingsSchema: SettingsSchema?,
        val settingsVersion: Int,
        val dataVersion: Int,
        val migration: MigrationRef?,
        val dataRetention: DataRetention,
        val sharedData: List<String>,
        val assets: List<AssetRef>,
        val services: List<ServiceRef>,
        val uiSurfaces: List<UiSurface>,
        val auditEvents: List<AuditEventKind>,
        val lifecycleHooks: List<LifecycleHook>,
        val maxDatagramRatePerSec: Int?,
    )

    /** Resolves a generated manifest entry by compile-time identifier. */
    fun entry(id: ModuleId): ModuleManifest = REGISTRY[id.ordinal]

    /** Resolves an explicit compile-time registry list to generated manifests. */
    fun entries(registry: List<ModuleId>): List<ModuleManifest> = registry.map(::entry)
"""
    lines.extend(type_defs.splitlines())
    lines.append("")

    for index, module in enumerate(modules):
        value_lines = render_node(kt_manifest_entry(module), 8, 4)
        first = (
            "    private fun module"
            + str(index)
            + "(): ModuleManifest = "
            + value_lines[0][8:]
        )
        lines.append(first)
        lines.extend(value_lines[1:])
        lines.append("")

    lines += [
        "    /** The 61 generated manifest entries in manifest declaration order. */",
        "    val REGISTRY: List<ModuleManifest> = listOf(",
    ]
    for index in range(len(modules)):
        lines.append(f"        module{index}(),")
    lines += [
        "    )",
        "",
        "    /** All module identifiers in manifest declaration order. */",
        "    val REGISTRY_IDS: List<ModuleId> = ModuleId.entries",
        "",
        "    /**",
        "     * Explicit compile-time registry declared by an app binding.",
        "     * Dynamic registration and reflection are forbidden.",
        "     */",
        "    val APP_REGISTRY: List<ModuleId> = listOf(",
    ]
    for module in modules:
        lines.append(f"        ModuleId.{kotlin_module_constant(module['id'])},")
    lines += [
        "    )",
        "",
        "    /** Resolves the explicit app registry to generated manifests. */",
        "    fun appRegistryEntries(): List<ModuleManifest> = entries(APP_REGISTRY)",
        "}",
        "",
    ]
    return "\n".join(lines)


# ---------------------------------------------------------------------------
# Swift rendering
# ---------------------------------------------------------------------------


def swift_array(items: list) -> Seq:
    return Seq(items, "[", "]", "[]", False)


def swift_call(name: str, fields: list[tuple[str, object]]) -> Rec:
    return Rec(name, fields, "(", ")", ": ", False, False)


def swift_dependency(dep: dict) -> Rec:
    build = dep["build_when"]
    return swift_call(
        "Dependency",
        [
            ("module", Raw(f".{swift_module_case(dep['module'])}")),
            ("forRole", Raw(f".{swift_case(dep['for_role'])}")),
            ("targetRole", Raw(f".{swift_case(dep['target_role'])}")),
            (
                "buildWhen",
                swift_call(
                    "BuildWhen",
                    [
                        (
                            "platforms",
                            swift_array(
                                [
                                    Raw(f".{swift_case(v)}")
                                    for v in build["platforms"]
                                ]
                            ),
                        ),
                        (
                            "roles",
                            swift_array([Raw(f".{swift_case(v)}") for v in build["roles"]]),
                        ),
                        ("forRole", Raw(f".{swift_case(build['for_role'])}")),
                    ],
                ),
            ),
            (
                "runtimeWhen",
                Raw("nil")
                if dep["runtime_when"] is None
                else Raw(f".{swift_case(dep['runtime_when'])}"),
            ),
        ],
    )


def swift_permission(permission: dict) -> Rec:
    return swift_call(
        "PermissionGrant",
        [
            ("permission", Raw(f".{swift_case(permission['permission'])}")),
            (
                "platforms",
                swift_array(
                    [Raw(f".{swift_case(v)}") for v in permission["platforms"]]
                ),
            ),
            (
                "roles",
                swift_array([Raw(f".{swift_case(v)}") for v in permission["roles"]]),
            ),
        ],
    )


def swift_protocol(protocol: dict) -> Rec:
    return swift_call(
        "ProtocolSpec",
        [
            ("extensionId", Raw(str(protocol["extension_id"]))),
            ("wireMin", Raw(str(protocol["wire_min"]))),
            ("wireMax", Raw(str(protocol["wire_max"]))),
            ("wireSecurityFloor", Raw(str(protocol["wire_security_floor"]))),
            (
                "lanes",
                swift_array([Raw(f".{swift_case(v)}") for v in protocol["lanes"]]),
            ),
            ("maxFrameBytes", Raw(str(protocol["max_frame_bytes"]))),
            ("queueBytes", Raw(str(protocol["queue_bytes"]))),
            ("dropPolicy", Raw(f".{swift_case(protocol['drop_policy'])}")),
            ("maxSubsessions", Raw(str(protocol["max_subsessions"]))),
        ],
    )


def swift_setting_kind(kind: dict) -> object:
    tag = kind["tag"]
    if tag == "Bool":
        return Raw(".bool")
    if tag == "Int":
        return swift_call(
            ".int",
            [
                ("min", Raw(str(kind["min"]))),
                ("max", Raw(str(kind["max"]))),
            ],
        )
    if tag == "String":
        return swift_call(
            ".string",
            [("maxBytes", Raw(str(kind["max_bytes"])))],
        )
    return Wrap(
        ".enumeration(",
        swift_array([Raw(quote(v)) for v in kind["values"]]),
        ")",
    )


def swift_settings_schema(schema: dict | None) -> object:
    if schema is None:
        return Raw("nil")
    return swift_call(
        "SettingsSchema",
        [
            (
                "keys",
                swift_array(
                    [
                        swift_call(
                            "SettingKey",
                            [
                                ("key", Raw(quote(item["key"]))),
                                ("kind", swift_setting_kind(item["kind"])),
                            ],
                        )
                        for item in schema["keys"]
                    ]
                ),
            )
        ],
    )


def swift_data_retention(retention: dict) -> Raw:
    if retention["tag"] == "KeepDays":
        return Raw(f".keepDays({retention['days']})")
    return Raw(f".{swift_case(retention['tag'])}")


def swift_manifest_entry(module: dict) -> Rec:
    fields: list[tuple[str, object]] = [
        ("schemaVersion", Raw(str(module["schema_version"]))),
        ("id", Raw(f".{swift_module_case(module['id'])}")),
        ("version", Raw(quote(module["version"]))),
        ("kind", Raw(f".{swift_case(module['kind'])}")),
        (
            "dependsOn",
            swift_array([swift_dependency(dep) for dep in module["depends_on"]]),
        ),
        (
            "conflictsWith",
            swift_array(
                [Raw(f".{swift_module_case(v)}") for v in module["conflicts_with"]]
            ),
        ),
        (
            "platforms",
            swift_call(
                "RolePlatforms",
                [
                    (
                        camel(key),
                        swift_array(
                            [
                                Raw(f".{swift_case(v)}")
                                for v in module["platforms"][key]
                            ]
                        ),
                    )
                    for key in ROLE_KEYS
                ],
            ),
        ),
        ("roles", swift_array([Raw(f".{swift_case(v)}") for v in module["roles"]])),
        (
            "entitlement",
            Raw("nil")
            if module["entitlement"] is None
            else Raw(quote(module["entitlement"])),
        ),
        ("sharing", Raw(f".{swift_case(module['sharing'])}")),
        (
            "permissions",
            swift_array([swift_permission(item) for item in module["permissions"]]),
        ),
        (
            "protocolSpec",
            Raw("nil")
            if module["protocol"] is None
            else swift_protocol(module["protocol"]),
        ),
        (
            "tombstoneExtensionId",
            Raw("nil")
            if module["tombstone_extension_id"] is None
            else Raw(str(module["tombstone_extension_id"])),
        ),
        (
            "protocolVariants",
            swift_array([Raw(quote(v)) for v in module["protocol_variants"]]),
        ),
        ("commands", swift_array([Raw(quote(v)) for v in module["commands"]])),
        ("configKeys", swift_array([Raw(quote(v)) for v in module["config_keys"]])),
        ("actions", swift_array([Raw(quote(v)) for v in module["actions"]])),
        (
            "advertisedActions",
            swift_call(
                "AdvertisedActions",
                [
                    (
                        "host",
                        swift_array(
                            [
                                Raw(quote(v))
                                for v in module["advertised_actions"]["host"]
                            ]
                        ),
                    ),
                    (
                        "controller",
                        swift_array(
                            [
                                Raw(quote(v))
                                for v in module["advertised_actions"]["controller"]
                            ]
                        ),
                    ),
                ],
            ),
        ),
        (
            "noticeKinds",
            swift_array([Raw(quote(v)) for v in module["notice_kinds"]]),
        ),
        (
            "sharedFields",
            swift_array(
                [
                    swift_call(
                        "SharedField",
                        [
                            ("record", Raw(quote(item["record"]))),
                            ("field", Raw(quote(item["field"]))),
                            ("version", Raw(str(item["version"]))),
                        ],
                    )
                    for item in module["shared_fields"]
                ]
            ),
        ),
        (
            "provisionalDeclarations",
            swift_array([Raw(quote(v)) for v in module["provisional_declarations"]]),
        ),
        (
            "readOnlySemantics",
            Raw("nil")
            if module["read_only_semantics"] is None
            else Raw(f".{swift_case(module['read_only_semantics'])}"),
        ),
        ("advertisePriority", Raw(str(module["advertise_priority"]))),
        (
            "sessionModes",
            swift_array([Raw(f".{swift_case(v)}") for v in module["session_modes"]]),
        ),
        (
            "coalesceKey",
            Raw("nil")
            if module["coalesce_key"] is None
            else Raw(quote(module["coalesce_key"])),
        ),
        (
            "roleCodePaths",
            swift_call(
                "RoleCodePaths",
                [
                    (
                        camel(key),
                        swift_array(
                            [
                                Raw(quote(v))
                                for v in module["role_code_paths"][key]
                            ]
                        ),
                    )
                    for key in ROLE_KEYS
                ],
            ),
        ),
        ("policyTags", swift_array([Raw(quote(v)) for v in module["policy_tags"]])),
        ("defaultEnabled", Raw("true" if module["default_enabled"] else "false")),
        ("settingsSchema", swift_settings_schema(module["settings_schema"])),
        ("settingsVersion", Raw(str(module["settings_version"]))),
        ("dataVersion", Raw(str(module["data_version"]))),
        (
            "migration",
            Raw("nil")
            if module["migration"] is None
            else swift_call(
                "MigrationRef",
                [
                    ("from", Raw(str(module["migration"]["from"]))),
                    ("to", Raw(str(module["migration"]["to"]))),
                    ("path", Raw(quote(module["migration"]["path"]))),
                ],
            ),
        ),
        ("dataRetention", swift_data_retention(module["data_retention"])),
        ("sharedData", swift_array([Raw(quote(v)) for v in module["shared_data"]])),
        (
            "assets",
            swift_array(
                [
                    swift_call(
                        "AssetRef",
                        [
                            ("name", Raw(quote(item["name"]))),
                            ("kind", Raw(f".{swift_case(item['kind'])}")),
                            (
                                "platforms",
                                swift_array(
                                    [
                                        Raw(f".{swift_case(v)}")
                                        for v in item["platforms"]
                                    ]
                                ),
                            ),
                        ],
                    )
                    for item in module["assets"]
                ]
            ),
        ),
        (
            "services",
            swift_array(
                [
                    swift_call(
                        "ServiceRef",
                        [
                            ("name", Raw(quote(item["name"]))),
                            ("kind", Raw(f".{swift_case(item['kind'])}")),
                            (
                                "platforms",
                                swift_array(
                                    [
                                        Raw(f".{swift_case(v)}")
                                        for v in item["platforms"]
                                    ]
                                ),
                            ),
                        ],
                    )
                    for item in module["services"]
                ]
            ),
        ),
        (
            "uiSurfaces",
            swift_array([Raw(f".{swift_case(v)}") for v in module["ui_surfaces"]]),
        ),
        (
            "auditEvents",
            swift_array([Raw(f".{swift_case(v)}") for v in module["audit_events"]]),
        ),
        (
            "lifecycleHooks",
            swift_array(
                [Raw(f".{swift_case(v)}") for v in module["lifecycle_hooks"]]
            ),
        ),
        (
            "maxDatagramRatePerSec",
            Raw("nil")
            if module["max_datagram_rate_per_sec"] is None
            else Raw(str(module["max_datagram_rate_per_sec"])),
        ),
    ]
    return swift_call("ModuleManifest", fields)


def swift_enum(name: str, values: tuple[str, ...]) -> list[str]:
    lines = [
        f"    /** {name} values from the frozen manifest schema. */",
        f"    enum {name}: String, CaseIterable {{",
    ]
    for value in values:
        lines.append(f"        case {swift_case(value)} = {quote(value)}")
    lines += ["    }", ""]
    return lines


def render_swift(modules: list[dict]) -> str:
    lines: list[str] = [
        "// Generated module registry bindings for the 61 catalog manifests (M0-03).",
        "//",
        "// Source: crates/rete-module/seeds/manifests.json, produced by the M0-04",
        "// seed generator generate_seed_manifests.py. Generated by",
        "// crates/rete-module/scripts/generate_registry_bindings.py; do not edit",
        "// by hand. Run the script with --check to verify drift.",
        "//",
        "// Every list is an explicit compile-time declaration. Dynamic registration",
        "// and reflection are intentionally absent.",
        "",
        "enum ModuleRegistryBindings {",
        "    /** Manifest schema version frozen for these bindings. */",
        "    static let schemaVersion = 1",
        "",
        "    /** Number of catalog modules in the generated registry. */",
        "    static let moduleCount = 61",
        "",
        "    /** Compile-time module identifier derived from the manifest registry. */",
        "    enum ModuleId: String, CaseIterable {",
    ]
    for module in modules:
        lines.append(
            f"        case {swift_module_case(module['id'])} = {quote(module['id'])}"
        )
    lines += ["    }", ""]
    lines += swift_enum("Platform", PLATFORM_NAMES)
    lines += swift_enum("Role", ROLE_NAMES)
    lines += swift_enum("ModuleKind", MODULE_KIND_NAMES)
    lines += swift_enum("Permission", PERMISSION_NAMES)
    lines += swift_enum("SessionMode", SESSION_MODE_NAMES)
    lines += swift_enum("ReadOnlyKind", READ_ONLY_NAMES)
    lines += swift_enum("Sharing", SHARING_NAMES)
    lines += swift_enum("RuntimePath", RUNTIME_PATH_NAMES)
    lines += swift_enum("Lane", LANE_NAMES)
    lines += swift_enum("DropPolicy", DROP_POLICY_NAMES)
    lines += swift_enum("AssetKind", ASSET_KIND_NAMES)
    lines += swift_enum("ServiceKind", SERVICE_KIND_NAMES)
    lines += swift_enum("UiSurface", UI_SURFACE_NAMES)
    lines += swift_enum("LifecycleHook", LIFECYCLE_HOOK_NAMES)
    lines += [
        "    /** Audit event kinds from the frozen manifest schema. */",
        "    enum AuditEventKind: String, CaseIterable {",
    ]
    for value in AUDIT_EVENT_NAMES:
        lines.append(f"        case {swift_case(value)} = {quote(value)}")
    lines += ["    }", ""]

    type_defs = """    /** Data retention policy when a module is disabled. */
    enum DataRetention: Equatable {
        case keepOnDisable
        case deleteOnDisable
        case keepDays(Int)
    }

    /** Value type of a declared setting key. */
    enum SettingKind: Equatable {
        case bool
        case int(min: Int64, max: Int64)
        case string(maxBytes: Int)
        case enumeration([String])
    }

    /** One key in a module settings schema. */
    struct SettingKey: Equatable {
        let key: String
        let kind: SettingKind
    }

    /** Typed settings schema for modules that own config keys. */
    struct SettingsSchema: Equatable {
        let keys: [SettingKey]
    }

    /** Build condition of a role-scoped registry dependency. */
    struct BuildWhen: Equatable {
        let platforms: [Platform]
        let roles: [Role]
        let forRole: Role
    }

    /** Role-scoped dependency entry. */
    struct Dependency: Equatable {
        let module: ModuleId
        let forRole: Role
        let targetRole: Role
        let buildWhen: BuildWhen
        let runtimeWhen: RuntimePath?
    }

    /** Single-role permission declaration. */
    struct PermissionGrant: Equatable {
        let permission: Permission
        let platforms: [Platform]
        let roles: [Role]
    }

    /** Protocol advertisement entry. */
    struct ProtocolSpec: Equatable {
        let extensionId: Int
        let wireMin: Int
        let wireMax: Int
        let wireSecurityFloor: Int
        let lanes: [Lane]
        let maxFrameBytes: Int
        let queueBytes: Int
        let dropPolicy: DropPolicy
        let maxSubsessions: Int
    }

    /** Advertised action names by role, indexed by global bit position. */
    struct AdvertisedActions: Equatable {
        let host: [String]
        let controller: [String]
    }

    /** Shared record field ownership entry. */
    struct SharedField: Equatable {
        let record: String
        let field: String
        let version: Int
    }

    /** Role-keyed platform lists. */
    struct RolePlatforms: Equatable {
        let host: [Platform]
        let controller: [Platform]
        let relay: [Platform]
        let agent: [Platform]
        let local: [Platform]
        let server: [Platform]
    }

    /** Role-keyed code path declarations. */
    struct RoleCodePaths: Equatable {
        let host: [String]
        let controller: [String]
        let relay: [String]
        let agent: [String]
        let local: [String]
        let server: [String]
    }

    /** Settings or data migration reference. */
    struct MigrationRef: Equatable {
        let from: Int
        let to: Int
        let path: String
    }

    /** Driver, helper or installer asset referenced by a module. */
    struct AssetRef: Equatable {
        let name: String
        let kind: AssetKind
        let platforms: [Platform]
    }

    /** OS service referenced by a module. */
    struct ServiceRef: Equatable {
        let name: String
        let kind: ServiceKind
        let platforms: [Platform]
    }

    /** Generated compile-time manifest entry (40 fields). */
    struct ModuleManifest: Equatable {
        let schemaVersion: Int
        let id: ModuleId
        let version: String
        let kind: ModuleKind
        let dependsOn: [Dependency]
        let conflictsWith: [ModuleId]
        let platforms: RolePlatforms
        let roles: [Role]
        let entitlement: String?
        let sharing: Sharing
        let permissions: [PermissionGrant]
        let protocolSpec: ProtocolSpec?
        let tombstoneExtensionId: Int?
        let protocolVariants: [String]
        let commands: [String]
        let configKeys: [String]
        let actions: [String]
        let advertisedActions: AdvertisedActions
        let noticeKinds: [String]
        let sharedFields: [SharedField]
        let provisionalDeclarations: [String]
        let readOnlySemantics: ReadOnlyKind?
        let advertisePriority: Int
        let sessionModes: [SessionMode]
        let coalesceKey: String?
        let roleCodePaths: RoleCodePaths
        let policyTags: [String]
        let defaultEnabled: Bool
        let settingsSchema: SettingsSchema?
        let settingsVersion: Int
        let dataVersion: Int
        let migration: MigrationRef?
        let dataRetention: DataRetention
        let sharedData: [String]
        let assets: [AssetRef]
        let services: [ServiceRef]
        let uiSurfaces: [UiSurface]
        let auditEvents: [AuditEventKind]
        let lifecycleHooks: [LifecycleHook]
        let maxDatagramRatePerSec: Int?
    }

    /** Explicit compile-time registry declared by an app binding. */
    struct AppRegistry: Equatable {
        let entries: [ModuleId]

        init(_ entries: [ModuleId]) {
            self.entries = entries
        }

        func contains(_ id: ModuleId) -> Bool {
            entries.contains(id)
        }
    }

    /** Resolves a generated manifest entry by compile-time identifier. */
    static func entry(_ id: ModuleId) -> ModuleManifest {
        guard let index = ModuleId.allCases.firstIndex(of: id) else {
            fatalError("unknown module id")
        }
        return registry[index]
    }

    /** Resolves an explicit compile-time registry list to generated manifests. */
    static func manifests(for registry: AppRegistry) -> [ModuleManifest] {
        registry.entries.map { entry($0) }
    }
"""
    lines.extend(type_defs.splitlines())
    lines.append("")

    for index, module in enumerate(modules):
        value_lines = render_node(swift_manifest_entry(module), 8, 4)
        lines.append(f"    private static func module{index}() -> ModuleManifest {{")
        lines.extend(value_lines)
        lines.append("    }")
        lines.append("")

    lines += [
        "    /** The 61 generated manifest entries in manifest declaration order. */",
        "    static let registry: [ModuleManifest] = [",
    ]
    for index in range(len(modules)):
        lines.append(f"        module{index}(),")
    lines += [
        "    ]",
        "",
        "    /** All module identifiers in manifest declaration order. */",
        "    static let registryIds: [ModuleId] = ModuleId.allCases",
        "",
        "    /** Explicit compile-time registry list declared by the bindings. */",
        "    static let appRegistry: AppRegistry = AppRegistry([",
    ]
    for module in modules:
        lines.append(f"        .{swift_module_case(module['id'])},")
    lines += ["    ])", "}", ""]
    return "\n".join(lines)


# ---------------------------------------------------------------------------
# Driver
# ---------------------------------------------------------------------------


def render_all(modules: list[dict]) -> dict[str, str]:
    outputs = {
        RUST_OUT_REL: render_rust(modules),
        TS_OUT_REL: render_ts(modules),
        KOTLIN_OUT_REL: render_kotlin(modules),
        SWIFT_OUT_REL: render_swift(modules),
    }
    for rel, text in outputs.items():
        require(
            text.isascii(),
            f"{rel}: generated bindings must stay ASCII (new strings are English only)",
        )
        require(
            HAN_RE.search(text) is None,
            f"{rel}: generated bindings must not contain Han characters",
        )
        require(text.endswith("\n"), f"{rel}: expected trailing newline")
    return outputs


def build_outputs(root: Path, source: Path) -> dict[str, str]:
    modules = load_manifests(source)
    return render_all(modules)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Generate Rust/TS/Kotlin/Swift registry bindings (M0-03)."
    )
    parser.add_argument(
        "--check",
        action="store_true",
        help="verify committed bindings match a fresh generation; do not write",
    )
    parser.add_argument(
        "--root",
        type=Path,
        default=ROOT,
        help="repository root for output paths and the default source",
    )
    parser.add_argument(
        "--source",
        type=Path,
        default=None,
        help="manifest source path (default: <root>/" + SOURCE_REL + ")",
    )
    args = parser.parse_args(argv)
    root = args.root.resolve()
    source = (
        args.source.resolve()
        if args.source is not None
        else root / SOURCE_REL
    )
    try:
        outputs = build_outputs(root, source)
    except GenerationError as error:
        print(f"FAIL: {error}", file=sys.stderr)
        return 1

    if args.check:
        mismatches = []
        for rel in OUTPUT_RELS:
            expected = outputs[rel]
            path = root / rel
            if not path.exists():
                mismatches.append(f"missing {rel}")
                continue
            actual = path.read_text(encoding="utf-8")
            if actual != expected:
                mismatches.append(f"drift {rel}")
        if mismatches:
            print(
                "FAIL: registry binding drift: "
                + "; ".join(mismatches)
                + ". Run python3 crates/rete-module/scripts/"
                "generate_registry_bindings.py to regenerate.",
                file=sys.stderr,
            )
            return 1
        print(
            "OK: 61 manifest seeds, 4 registry bindings in sync "
            "(Rust, TypeScript, Kotlin, Swift); drift 0"
        )
        return 0

    for rel in OUTPUT_RELS:
        path = root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(outputs[rel], encoding="utf-8")
        print(f"wrote {rel}")
    print(
        "OK: 61 manifest seeds, generated 4 registry bindings "
        "(Rust, TypeScript, Kotlin, Swift)"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
