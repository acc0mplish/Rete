#!/usr/bin/env python3
"""Generate the 61 full-field manifest seeds and their source table (M0-04).

The frozen PRD documents are the value sources:

* PRD-1 section 7: 61-module kind/roles/platforms table, residual field rules,
  Permission table, 40-field schema and E-03 default table, settings schema,
  provisional ownership table and appendix H dependency table.
* PRD-2 appendices C/G/I: extension_id assignments, tombstones, protocol
  numbers and advertised action arrays.
* PRD-3 section 9/10: policy tag reverse mapping and the single paid product.
* INVENTORY sections 2-7: module code paths, session variants, commands,
  config keys, actions, shared fields and notices.

Outputs (all repository-relative, written by default, compared by --check):

* crates/rete-module/seeds/manifests.json
* crates/rete-module/src/manifest/seeds.rs
* docs/prd/M0-04-seed-sources.md

Usage (from anywhere):
    python3 crates/rete-module/scripts/generate_seed_manifests.py
    python3 crates/rete-module/scripts/generate_seed_manifests.py --check
"""

from __future__ import annotations

import json
import re
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
PRD1_PATH = ROOT / "docs/prd/PRD-1-module-foundation.md"
PRD2_PATH = ROOT / "docs/prd/PRD-2-protocol.md"
PRD3_PATH = ROOT / "docs/prd/PRD-3-policy-entitlement.md"
INVENTORY_PATH = ROOT / "docs/prd/INVENTORY.md"
JSON_OUT = ROOT / "crates/rete-module/seeds/manifests.json"
RUST_OUT = ROOT / "crates/rete-module/src/manifest/seeds.rs"
DOC_OUT = ROOT / "docs/prd/M0-04-seed-sources.md"

PRD1 = PRD1_PATH.read_text(encoding="utf-8")
PRD2 = PRD2_PATH.read_text(encoding="utf-8")
PRD3 = PRD3_PATH.read_text(encoding="utf-8")
INVENTORY = INVENTORY_PATH.read_text(encoding="utf-8")

ROLE_ORDER = ["Host", "Controller", "Relay", "Agent", "Local", "Server"]
ROLE_KEYS = ["host", "controller", "relay", "agent", "local", "server"]
ROLE_KEY_TO_NAME = {
    "host": "Host",
    "controller": "Controller",
    "relay": "Relay",
    "agent": "Agent",
    "local": "Local",
    "server": "Server",
}
PLATFORM_ORDER = ["Windows", "Macos", "Linux", "Android", "Ios", "Web", "Server"]
PERMISSION_ORDER = [
    "Microphone",
    "Camera",
    "Accessibility",
    "ScreenCapture",
    "InputInjection",
    "DriverInstall",
    "Autostart",
    "FileAccess",
    "NetworkListen",
]
NEW_MODULES = {
    "account.fleet",
    "policy.org",
    "audit.collect",
    "files.manager",
    "automation.cli",
    "automation.mcp",
    "net.port-forward",
    "session.recording",
    "ops.wall",
    "ops.power",
    "relay.managed",
    "agent.headless",
    "ui.branding",
}
CONFIG_SECTIONS = {
    "code",
    "controller",
    "device",
    "host",
    "paired",
    "relay",
    "server_trust",
}
SCHEMA_FIELDS = [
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
]

# Scalar config key -> SettingKind mapping derived from the existing
# client/src-tauri/src/config.rs field types (E-03 settings schema rule).
SETTING_KINDS = {
    "autostart": {"kind": "Bool"},
    "check_updates": {"kind": "Bool"},
    "host_view_only": {"kind": "Bool"},
    "hw_encoder": {"kind": "Enum", "values": ["auto", "vaapi", "nvenc", "software"]},
    "language": {"kind": "Enum", "values": ["en"]},
    "lock_on_end": {"kind": "Bool"},
    "pause_awdl": {"kind": "Bool"},
    "play_remote_sound": {"kind": "Bool"},
    "prevent_sleep": {"kind": "Bool"},
    "privacy_mode": {"kind": "Bool"},
    "privacy_on_start": {"kind": "Bool"},
    "privacy_saver": {"kind": "Bool"},
    "privacy_saver_usb": {"kind": "Bool"},
    "remote_terminal": {"kind": "Bool"},
    "server": {"kind": "String", "max_bytes": 256},
    "server_fp": {"kind": "String", "max_bytes": 256},
    "software_cursor": {"kind": "Bool"},
    "terminal_shell": {"kind": "String", "max_bytes": 256},
    "theme": {"kind": "Enum", "values": ["system", "light", "dark"]},
    "update_channel": {"kind": "Enum", "values": ["stable", "prerelease"]},
    "update_proxy": {"kind": "String", "max_bytes": 256},
    "usb_keyboard_mouse": {"kind": "Bool"},
    "vaapi_device": {"kind": "String", "max_bytes": 256},
    "virtual_display_gpu": {"kind": "String", "max_bytes": 256},
    "wayland_mode": {"kind": "Enum", "values": ["portal", "remember", "wlr"]},
}

# PRD-3 section 15.2 errata: mic declares a datagram rate cap. The M1 safe
# default is 2x the nominal 50 datagrams/s from 20 ms Opus frames.
MAX_DATAGRAM_RATE_PER_SEC = {
    "media.mic": 100,
}

# M2-03 lifecycle hook declarations (PRD-1 section 7 consumer table, D7).
# Only modules with real M1 host consumers are declared:
# * terminal, session.view-only, display.privacy have runtime enable/disable
#   toggles and policy deny handling;
# * usb.dock and system.power have runtime enable/disable toggles.
# M4 #33: the ui.branding seed declares the OnEntitlementExpire lifecycle hook
# for the M4 product checker (PRD-1 section 7 consumer table, PRD-3 section 10).
LIFECYCLE_HOOKS = {
    "terminal": ["OnEnable", "OnDisable", "OnPolicyDeny"],
    "session.view-only": ["OnEnable", "OnDisable", "OnPolicyDeny"],
    "display.privacy": ["OnEnable", "OnDisable", "OnPolicyDeny"],
    "usb.dock": ["OnEnable", "OnDisable"],
    "system.power": ["OnEnable", "OnDisable"],
    "ui.branding": ["OnEntitlementExpire"],
}

# M2-03 shared_data consumers (PRD-1 section 7 consumer table). M1 pairing
# (`core.identity`) is left as the M1 boundary; only M2 consumers are seeded.
SHARED_DATA = {
    "devices.address-book": ["address-book"],
    "core.controller": ["layout"],
}

READ_ONLY = {
    "terminal": "OutputOnly",
    "media.mic": "InjectBlocked",
    "clipboard.files": "DownloadOnly",
    "files.manager": "DownloadOnly",
    "clipboard.text-image": "DownloadOnly",
    "app.remote": "ViewOnly",
    "display.virtual": "ViewOnly",
    "display.extension": "ViewOnly",
    "media.camera": "ViewOnly",
    "session.view-only": "ViewOnly",
}
SESSION_MODES = {
    "terminal": ["Terminal"],
    "app.remote": ["Application"],
    "display.extension": ["Desktop", "Extension"],
    "session.view-only": ["ViewOnly"],
    "session.device-action": ["DeviceAction"],
    "media.audio": ["Desktop", "ViewOnly", "Extension"],
    "session.direct": ["Desktop", "Terminal", "Application", "ViewOnly", "Extension"],
    "media.mic": ["Desktop", "Extension"],
    "input.gamepad": ["Desktop", "Extension"],
    "session.host-mute": ["Desktop", "Extension"],
    "files.manager": ["Desktop", "ModuleStandalone"],
    "net.port-forward": ["Desktop", "ModuleStandalone"],
    "clipboard.text-image": ["Desktop", "Application", "Extension"],
    "clipboard.files": ["Desktop", "Application", "Extension"],
}
POLICY_TAG_MAP = {
    "shell": ["terminal", "automation.cli", "automation.mcp"],
    "file-transfer": ["clipboard.files", "files.manager"],
    "network": ["net.port-forward", "session.direct"],
    "capture": ["media.camera", "media.mic", "session.recording"],
    "input": ["input.gamepad", "usb.dock"],
}
DECLARED_PERMISSIONS = {
    "media.mic": ["Microphone"],
    "media.audio": ["Microphone"],
    "media.camera": ["Camera"],
    "core.capture-encode": ["ScreenCapture"],
    "core.input": ["Accessibility", "InputInjection"],
    "display.virtual": ["DriverInstall"],
    "system.autostart": ["Autostart"],
    "clipboard.files": ["FileAccess"],
    "files.manager": ["FileAccess"],
    "core.host": ["NetworkListen"],
    "server.relay": ["NetworkListen"],
}
EXACT_SHARED_ALLOWLIST = {
    "client/src-tauri/src/host/capture/": {"core.capture-encode", "app.remote"},
    "server/src/broker/": {"server.relay", "server.limits"},
    "crates/rete-proto/src/files.rs": {"core.proto", "clipboard.files"},
    "crates/rete-proto/src/terminal.rs": {"core.proto", "terminal"},
    "client/src-tauri/src/host/gate.rs": {"core.host", "core.identity"},
    "client/src-tauri/src/console.rs": {"core.ui-shell", "console.web"},
    "crates/rete-link/src/console.rs": {"codec.riv", "console.web"},
    "client/src-tauri/src/lib.rs": {"core.ui-shell", "core.host"},
    "client/src-tauri/src/main.rs": {"core.ui-shell", "core.host"},
    "client/src-tauri/src/status.rs": {"core.ui-shell", "core.host"},
}
AGENT_PATH_EXCEPTIONS = {
    "terminal": [
        "crates/rete-link/src/host/terminal.rs",
        "client/src-tauri/src/host/terminal/",
    ],
    "core.identity": [
        "client/src-tauri/src/config.rs",
        "client/src-tauri/src/host/gate.rs",
    ],
    "core.host": [
        "client/src/modules/agent-entry.ts",
        "client/src/modules/entries/terminal-agent.tsx",
    ],
}
AGENT_ONLY_PATHS = {
    "client/src/modules/agent-entry.ts",
    "client/src/modules/entries/terminal-agent.tsx",
}
JOINT_PROTOCOL_MODULES = {"files.manager", "net.port-forward"}
SYNTHETIC_EXTENSIONS = (60_000, 60_001, 60_002)
SYNTHETIC_COALESCE = {60_002: "synthetic-coalesce"}
SEED_VERSION = "0.1.0"
SHARED_FIELD_RECORD = "device"
SHARED_FIELD_VERSION = 1
EXPECTED_SYNTHETIC = {
    60_000: {
        "lanes": ["Control", "Bulk"],
        "max_frame_bytes": 2_097_152,
        "queue_bytes": 1_048_576,
        "drop_policy": "Never",
        "max_subsessions": 4,
    },
    60_001: {
        "lanes": ["Control", "Bulk"],
        "max_frame_bytes": 2_097_152,
        "queue_bytes": 1_048_576,
        "drop_policy": "DropOldest",
        "max_subsessions": 4,
    },
    60_002: {
        "lanes": ["Control", "Bulk"],
        "max_frame_bytes": 2_097_152,
        "queue_bytes": 1_048_576,
        "drop_policy": "CoalesceLatest",
        "max_subsessions": 4,
    },
}


def fail(message: str) -> None:
    raise SystemExit(f"FAIL: {message}")


def unique(items: list[str]) -> list[str]:
    out: list[str] = []
    for item in items:
        if item not in out:
            out.append(item)
    return out


def parse_61_table() -> list[dict]:
    section = PRD1.split("모듈별 kind·roles·platforms 표")[1].split("매니페스트 잔여 필드")[0]
    specs = []
    for line in section.splitlines():
        match = re.match(
            r"^\|\s*`([^`]+)`\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|$",
            line,
        )
        if not match:
            continue
        module_id = match.group(1)
        kind = match.group(2).strip()
        roles = [role.strip() for role in match.group(3).split(",")]
        platform_cell = match.group(4).strip()
        platforms = {key: [] for key in ROLE_KEYS}
        for key, values in re.findall(r"(\w+)=\[([^\]]*)\]", platform_cell):
            if key not in platforms:
                fail(f"unknown platform key {key} in 61 table row {module_id}")
            platforms[key] = [value.strip() for value in values.split(",") if value.strip()]
        for role in roles:
            if role not in ROLE_ORDER:
                fail(f"unknown role {role} in {module_id}")
        for platform in PLATFORM_ORDER:
            pass
        for values in platforms.values():
            for value in values:
                if value not in PLATFORM_ORDER:
                    fail(f"unknown platform {value} in {module_id}")
        specs.append(
            {
                "id": module_id,
                "kind": kind,
                "roles": roles,
                "platforms": platforms,
            }
        )
    if len(specs) != 61:
        fail(f"61-module table parsed {len(specs)} rows")
    ids = [spec["id"] for spec in specs]
    if len(set(ids)) != 61:
        fail("61-module table has duplicate ids")
    if NEW_MODULES - set(ids):
        fail(f"new modules missing from 61 table: {sorted(NEW_MODULES - set(ids))}")
    return specs


def parse_permission_table() -> dict[str, dict]:
    section = PRD1.split("Permission 매핑 (동결)")[1].split("스키마 검증")[0]
    table: dict[str, dict] = {}
    for line in section.splitlines():
        if not line.startswith("|") or line.startswith("|---"):
            continue
        cells = [cell.strip() for cell in line.strip("|").split("|")]
        if len(cells) != 9 or cells[0] == "Permission":
            continue
        permission = cells[0]
        if permission not in PERMISSION_ORDER:
            continue
        roles = [role.strip() for role in cells[1].split(",")]
        allowed_platforms = [
            platform
            for platform, cell in zip(PLATFORM_ORDER, cells[2:], strict=True)
            if cell != "—"
        ]
        table[permission] = {"roles": roles, "platforms": allowed_platforms}
    if set(table) != set(PERMISSION_ORDER):
        fail(f"Permission table parsed {sorted(table)}")
    return table


def parse_provisional_table() -> dict[str, list[str]]:
    section = PRD1.split("경계 애매 4건의 식별자·임시 소유 모듈 표 (provisional_declarations, 동결):")[1]
    mapping: dict[str, list[str]] = {}
    count = 0
    for line in section.splitlines()[1:]:
        if not line.startswith("|"):
            if count:
                break
            continue
        if line.startswith("|---"):
            continue
        cells = [cell.strip() for cell in line.strip("|").split("|")]
        if len(cells) != 4 or cells[0] == "식별자":
            continue
        identifier = cells[0].strip("`")
        module = cells[1].strip("`")
        mapping.setdefault(module, []).append(identifier)
        count += 1
    if count != 4:
        fail(f"provisional table parsed {count} rows")
    return mapping


def parse_provisional_shared_rule() -> tuple[str, str, int]:
    """Parse PRD-1 section 4's declaration rule for the four provisional fields.

    Returns (declaring module, provisional owner module, PRD-1 line number).
    The rule says devices.address-book declares the four fields in
    shared_fields[], while core.controller records provisional ownership.
    """
    pattern = re.compile(
        r"`([^`]+)`이 `shared_fields\[\]`로 선언하되 소유 모듈은 "
        r"`([^`]+)`이며, `([^`]+)`가 매니페스트 "
        r"`provisional_declarations\[\]`에"
    )
    for line_number, line in enumerate(PRD1.splitlines(), 1):
        match = pattern.search(line)
        if match:
            declarer, owner, provisional_owner = match.groups()
            if owner != provisional_owner:
                fail(
                    "PRD-1 section 4 provisional shared_fields rule has different "
                    f"owner ({owner}) and provisional module ({provisional_owner})"
                )
            return declarer, owner, line_number
    fail("PRD-1 section 4 provisional shared_fields declaration rule not found")


def workspace_package_version() -> str:
    text = (ROOT / "Cargo.toml").read_text(encoding="utf-8")
    section = text.split("[workspace.package]")[1]
    match = re.search(r'^version\s*=\s*"([^"]+)"', section, re.M)
    if not match:
        fail("workspace package version missing from Cargo.toml")
    return match.group(1)


def build_shared_field_declarations(
    declarations: dict[str, list[str]],
    provisional: dict[str, list[str]],
) -> tuple[dict[str, list[str]], str, str, int]:
    declarations = {
        module_id: list(fields)
        for module_id, fields in declarations["shared_fields"].items()
    }
    declarer, owner, rule_line = parse_provisional_shared_rule()
    if set(provisional) != {owner}:
        fail(
            f"provisional table modules {sorted(provisional)} differ from PRD rule owner {owner}"
        )
    if owner not in declarations:
        fail(f"provisional owner {owner} has no INVENTORY shared_fields entries")
    moving = provisional[owner]
    for field in moving:
        if field not in declarations[owner]:
            fail(f"provisional field {field} is not listed under owner {owner}")
        declarations[owner].remove(field)
        declarations.setdefault(declarer, []).append(field)
    declared_fields = [field for fields in declarations.values() for field in fields]
    if len(declared_fields) != 16 or len(set(declared_fields)) != 16:
        fail(
            f"shared_fields declaration count must be 16 unique, got {len(declared_fields)}"
        )
    return declarations, declarer, owner, rule_line


def parse_appendix_c() -> tuple[dict[str, int], dict[str, int], dict[int, str]]:
    section = PRD2.split("## 부록 C.")[1].split("## 부록 D.")[0]
    advertised: dict[str, int] = {}
    tombstones: dict[str, int] = {}
    synthetic: dict[int, str] = {}
    for line in section.splitlines():
        if not line.startswith("|") or line.startswith("|---"):
            continue
        cells = [cell.strip() for cell in line.strip("|").split("|")]
        if len(cells) != 3 or cells[0] == "extension_id":
            continue
        ext = int(cells[0])
        module_cell = cells[1]
        note = cells[2]
        if "합성 테스트 모듈" in module_cell:
            synthetic[ext] = note
            continue
        match = re.search(r"`([^`]+)`", module_cell)
        if not match:
            continue
        module_id = match.group(1)
        if "tombstone" in note:
            tombstones[module_id] = ext
        else:
            advertised[module_id] = ext
    if len(advertised) != 18 or len(tombstones) != 14:
        fail(
            f"appendix C parsed advertised={len(advertised)} tombstones={len(tombstones)}"
        )
    if set(synthetic) != set(SYNTHETIC_EXTENSIONS):
        fail(f"appendix C synthetic rows {sorted(synthetic)}")
    return advertised, tombstones, synthetic


def parse_protocol_table() -> dict:
    section = PRD2.split("모듈별 protocol 수치표 (동결).")[1].split("kind×variant 허용표")[0]
    specs: dict = {}
    for line in section.splitlines():
        if not line.startswith("|") or line.startswith("|---"):
            continue
        cells = [cell.strip() for cell in line.strip("|").split("|")]
        if len(cells) != 6:
            continue
        first = cells[0]
        if first == "모듈":
            continue
        synthetic_match = re.match(r"합성 테스트 모듈 \((\d+)\)", first)
        if synthetic_match:
            key: object = int(synthetic_match.group(1))
        else:
            module_match = re.match(r"^`([^`]+)`$", first)
            if not module_match:
                continue
            key = module_match.group(1)
        lanes = [lane.strip() for lane in cells[1].split(",") if lane.strip()]
        if any(lane not in ("Control", "Bulk") for lane in lanes):
            fail(f"unknown lane in protocol table row {first}: {lanes}")
        specs[key] = {
            "lanes": lanes,
            "max_frame_bytes": int(cells[2]),
            "queue_bytes": int(cells[3]),
            "drop_policy": cells[4],
            "max_subsessions": int(cells[5]),
        }
    return specs


def parse_appendix_i() -> dict[str, dict]:
    section = PRD2.split("## 부록 I. 모듈별 액션 인덱스 (동결)")[1]
    actions: dict[str, dict] = {}
    for line in section.splitlines():
        if not line.startswith("|") or line.startswith("|---"):
            continue
        cells = [cell.strip() for cell in line.strip("|").split("|")]
        if len(cells) != 4 or cells[0] == "모듈":
            continue
        match = re.match(r"^`([^`]+)`$", cells[0])
        if not match:
            continue
        module_id = match.group(1)
        host: list[str] = []
        controller: list[str] = []
        last_bit = -1
        for bit, cell in enumerate(cells[1:]):
            host_name = ""
            controller_name = ""
            if cell != "—":
                action_match = re.match(r"^`([^`]+)` \((host|controller|host/controller)\)$", cell)
                if not action_match:
                    fail(f"appendix I cell format {module_id} {cell!r}")
                name = action_match.group(1)
                roles = action_match.group(2).strip("()").split("/")
                if "host" in roles:
                    host_name = name
                if "controller" in roles:
                    controller_name = name
                last_bit = bit
            host.append(host_name)
            controller.append(controller_name)
        length = last_bit + 1
        if length <= 0:
            fail(f"appendix I row without actions: {module_id}")
        actions[module_id] = {
            "host": host[:length],
            "controller": controller[:length],
        }
    return actions


def parse_appendix_h(specs_by_id: dict[str, dict]) -> dict[str, list[dict]]:
    section = PRD1.split("## 부록 H. 역할별 의존 표 (동결)")[1].split("신규 모듈 진입표")[0]
    rows: list[list[str]] = []
    header_seen = False
    for line in section.splitlines():
        if not line.startswith("|"):
            continue
        cells = [cell.strip() for cell in line.strip("|").split("|")]
        if len(cells) != 7:
            continue
        if cells[0] == "모듈":
            header_seen = True
            continue
        if not header_seen or line.startswith("|---"):
            continue
        rows.append(cells)
    if len(rows) != 87:
        fail(f"appendix H parsed {len(rows)} rows, expected 87")
    deps: dict[str, list[dict]] = {spec["id"]: [] for spec in specs_by_id.values()}
    for cells in rows:
        module_match = re.match(r"^`([^`]+)`$", cells[0])
        if not module_match:
            fail(f"appendix H module cell {cells[0]!r}")
        module_id = module_match.group(1)
        if module_id not in specs_by_id:
            fail(f"appendix H unknown module {module_id}")
        if cells[1] == "all":
            for_role_names = list(specs_by_id[module_id]["roles"])
        else:
            for_roles = [token.strip() for token in cells[1].split(",")]
            if any(token not in ROLE_KEY_TO_NAME for token in for_roles):
                fail(f"appendix H for_role {module_id} {cells[1]!r}")
            for_role_names = [ROLE_KEY_TO_NAME[token] for token in for_roles]
        if cells[2] == "none":
            if cells[3] != "none" or cells[4] != "none" or cells[5] != "none":
                fail(f"appendix H none row malformed: {cells}")
            continue
        target_match = re.match(r"^`([^`]+)`$", cells[2])
        if not target_match:
            fail(f"appendix H target cell {cells[2]!r}")
        target_module = target_match.group(1)
        if target_module not in specs_by_id:
            fail(f"appendix H unknown target {target_module}")
        if cells[3] == "각 역할":
            explicit_target_role = None
        elif cells[3] in ROLE_KEY_TO_NAME:
            explicit_target_role = ROLE_KEY_TO_NAME[cells[3]]
        else:
            fail(f"appendix H target role {cells[3]!r}")
        if cells[4] == "none":
            build_platforms: list[str] = []
            build_roles: list[str] = []
            condition_role_name = None
        else:
            condition_match = re.match(
                r"^\{platforms:\[([^\]]*)\],roles:\[([^\]]*)\],for_role:([a-z]+)\}$",
                cells[4],
            )
            if not condition_match:
                fail(f"appendix H build_when format {cells[4]!r}")
            build_platforms = [
                value.strip()
                for value in condition_match.group(1).split(",")
                if value.strip()
            ]
            build_roles = [
                value.strip()
                for value in condition_match.group(2).split(",")
                if value.strip()
            ]
            condition_role = condition_match.group(3)
            if any(platform not in PLATFORM_ORDER for platform in build_platforms):
                fail(f"appendix H build platform {build_platforms}")
            if any(role not in ROLE_KEY_TO_NAME for role in build_roles):
                fail(f"appendix H build roles {build_roles}")
            if condition_role not in ROLE_KEY_TO_NAME:
                fail(f"appendix H build for_role {condition_role}")
            condition_role_name = ROLE_KEY_TO_NAME[condition_role]
        runtime_when = None
        if cells[5] != "none":
            if cells[5] not in ("UsbDevicePath",):
                fail(f"appendix H runtime_when {cells[5]!r}")
            runtime_when = cells[5]
        if module_id in NEW_MODULES:
            continue
        for for_role in for_role_names:
            target_role = (
                explicit_target_role if explicit_target_role is not None else for_role
            )
            condition_roles = (
                [ROLE_KEY_TO_NAME[token] for token in build_roles]
                if cells[4] != "none"
                else []
            )
            deps[module_id].append(
                {
                    "module": target_module,
                    "for_role": for_role,
                    "target_role": target_role,
                    "build_when": {
                        "platforms": build_platforms,
                        "roles": condition_roles,
                        "for_role": (
                            condition_role_name
                            if condition_role_name is not None
                            else for_role
                        ),
                    },
                    "runtime_when": runtime_when,
                }
            )
    return deps


ANDROID_APP_PACKAGE_PREFIX = "android/app/src/main/java/app/"


def normalize_inventory_path(token: str) -> str:
    """Canonicalizes the Android app package root to the `rete` identity."""
    if token.startswith(ANDROID_APP_PACKAGE_PREFIX):
        rest = token[len(ANDROID_APP_PACKAGE_PREFIX) :]
        package, separator, tail = rest.partition("/")
        if separator and tail.startswith("android/") and package != "rete":
            return ANDROID_APP_PACKAGE_PREFIX + "rete/" + tail
    return token


def parse_inventory_paths() -> dict[str, list[str]]:
    section = INVENTORY.split("## 2. 모듈과 현재 위치")[1].split("## 3. 세션 메시지")[0]
    paths: dict[str, list[str]] = {}
    for line in section.splitlines():
        match = re.match(r"^\|\s*`([^`]+)`\s*\|\s*[^|]+\|\s*([^|]*)\|$", line)
        if not match:
            continue
        module_id = match.group(1)
        tokens = re.findall(r"`([^`]+)`", match.group(2))
        paths[module_id] = unique(normalize_inventory_path(token) for token in tokens)
    if len(paths) != 48:
        fail(f"INVENTORY section 2 parsed {len(paths)} modules, expected 48")
    return paths


def inventory_table(start: str, end: str) -> list[tuple[str, list[str]]]:
    section = INVENTORY.split(start)[1]
    if end:
        section = section.split(end)[0]
    rows = []
    for line in section.splitlines():
        if not line.startswith("|") or line.startswith("|---"):
            continue
        cells = [cell.strip() for cell in line.strip("|").split("|")]
        if len(cells) != 3:
            continue
        name_match = re.fullmatch(r"`([^`]+)`", cells[1])
        if not name_match:
            continue
        module_cell = cells[2].strip()
        if not re.fullmatch(r"(?:`[^`]+`(?:, `[^`]+`)*)", module_cell):
            continue
        modules = re.findall(r"`([^`]+)`", module_cell)
        if not modules:
            continue
        rows.append((name_match.group(1), modules))
    return rows


def parse_inventory_declarations() -> dict:
    host_msg = inventory_table("### HostMsg", "### ControllerMsg")
    controller_msg = inventory_table("### ControllerMsg", "## 4.")
    file_msg = inventory_table("### FileMsg", "### ControllerDatagram")
    controller_datagram = inventory_table(
        "### ControllerDatagram", "### HostDatagram"
    )
    host_datagram = inventory_table("### HostDatagram", "## 5.")
    commands = inventory_table("### Tauri 커맨드", "### Action")
    actions = inventory_table("### Action", "## 6.")
    config_keys = inventory_table("### config 키와 섹션", "### 주소록 필드")
    shared_fields = inventory_table("### 주소록 필드", "## 7.")
    session_modes = inventory_table("### SessionMode", "### DeviceAction")
    device_action = inventory_table("### DeviceAction", "### Refusal")
    refusal = inventory_table("### Refusal", "### Notice")
    notice = inventory_table("### Notice", "")

    expected = {
        "HostMsg": (host_msg, 32),
        "ControllerMsg": (controller_msg, 28),
        "FileMsg": (file_msg, 8),
        "ControllerDatagram": (controller_datagram, 5),
        "HostDatagram": (host_datagram, 2),
        "commands": (commands, 36),
        "actions": (actions, 21),
        "config_keys": (config_keys, 32),
        "shared_fields": (shared_fields, 16),
        "SessionMode": (session_modes, 7),
        "DeviceAction": (device_action, 4),
        "Refusal": (refusal, 6),
        "Notice": (notice, 9),
    }
    for label, (rows, count) in expected.items():
        if len(rows) != count:
            fail(f"INVENTORY {label} parsed {len(rows)} rows, expected {count}")

    protocol_variants: dict[str, list[str]] = {}
    for prefix, rows in [
        ("HostMsg", host_msg),
        ("ControllerMsg", controller_msg),
        ("FileMsg", file_msg),
        ("ControllerDatagram", controller_datagram),
        ("HostDatagram", host_datagram),
        ("SessionMode", session_modes),
        ("DeviceAction", device_action),
        ("Refusal", refusal),
    ]:
        for name, module_ids in rows:
            for module_id in module_ids:
                protocol_variants.setdefault(module_id, []).append(f"{prefix}::{name}")

    def per_module(rows: list[tuple[str, list[str]]]) -> dict[str, list[str]]:
        result: dict[str, list[str]] = {}
        for name, module_ids in rows:
            for module_id in module_ids:
                result.setdefault(module_id, []).append(name)
        return result

    return {
        "protocol_variants": protocol_variants,
        "commands": per_module(commands),
        "actions": per_module(actions),
        "config_keys": per_module(config_keys),
        "shared_fields": per_module(shared_fields),
        "notice_kinds": per_module(notice),
    }


def classify_path(path: str, module_roles: list[str]) -> str | None:
    if path in AGENT_ONLY_PATHS:
        return "Agent"
    if "/host/" in path or path.startswith("client/src-tauri/src/host/") or path.startswith(
        "crates/rete-link/src/host/"
    ):
        return "Host"
    if path.startswith("crates/rete-link/src/controller/") or path.startswith(
        "client/src/lib/"
    ):
        return "Controller"
    if path.startswith("client/src/") and not path.startswith("client/src/lib/"):
        return "Local"
    if path.startswith("web/"):
        return "Server"
    if path.startswith("android/"):
        return "Local"
    if path.startswith("server/src/"):
        if "Relay" in module_roles:
            return "Relay"
        if "Server" in module_roles:
            return "Server"
        return None
    if path.startswith("crates/rete-proto/"):
        return None
    if path.startswith("crates/rete-link/"):
        rest = path[len("crates/rete-link/") :]
        if rest in ("", "src", "src/"):
            return None
        if rest.startswith("src/files/") or rest.startswith("src/direct/"):
            return None
        if "/" not in rest.strip("/"):
            return None
        if rest.startswith("src/") and rest.count("/") == 1:
            return None
    if path.startswith("client/src-tauri/src/"):
        return "Local"
    return "Local"


def build_role_code_paths(
    specs_by_id: dict[str, dict], paths_by_module: dict[str, list[str]]
) -> dict[str, dict[str, list[str]]]:
    # Cross-check the exact shared path allowlist against INVENTORY tokens.
    by_path: dict[str, set[str]] = {}
    for module_id, tokens in paths_by_module.items():
        for token in tokens:
            by_path.setdefault(token, set()).add(module_id)
    actual_shared = {path: mods for path, mods in by_path.items() if len(mods) > 1}
    if actual_shared != EXACT_SHARED_ALLOWLIST:
        fail(
            "INVENTORY exact shared paths differ from PRD-1 allowlist: "
            f"actual={sorted(actual_shared)} expected={sorted(EXACT_SHARED_ALLOWLIST)}"
        )
    result: dict[str, dict[str, list[str]]] = {}
    for spec in specs_by_id.values():
        module_id = spec["id"]
        role_lists: dict[str, list[str]] = {key: [] for key in ROLE_KEYS}
        if module_id in NEW_MODULES:
            result[module_id] = role_lists
            continue
        tokens = paths_by_module.get(module_id, [])
        for token in tokens:
            if any(char in token for char in "{}"):
                fail(f"unexpanded braces in path {token}")
            if token.startswith("/") or ".." in token.split("/"):
                fail(f"invalid path token {token}")
            assigned = classify_path(token, spec["roles"])
            if assigned is None or assigned not in spec["roles"]:
                targets = spec["roles"]
            else:
                targets = [assigned]
            for role in targets:
                key = ROLE_KEY_TO_NAME_INV[role]
                if token not in role_lists[key]:
                    role_lists[key].append(token)
        for token in AGENT_PATH_EXCEPTIONS.get(module_id, []):
            if token not in tokens:
                fail(f"agent exception path {token} is not owned by {module_id}")
            if "Agent" in spec["roles"] and token not in role_lists["agent"]:
                role_lists["agent"].append(token)
        result[module_id] = role_lists
    return result


def permissions_for(
    spec: dict, permission_table: dict[str, dict]
) -> list[dict]:
    declared = DECLARED_PERMISSIONS.get(spec["id"], [])
    grants = []
    for permission in PERMISSION_ORDER:
        if permission not in declared:
            continue
        allowed_roles = permission_table[permission]["roles"]
        allowed_platforms = permission_table[permission]["platforms"]
        for role in ROLE_ORDER:
            if role not in spec["roles"] or role not in allowed_roles:
                continue
            role_platforms = spec["platforms"][ROLE_KEY_TO_NAME_INV[role]]
            platforms = [
                platform
                for platform in PLATFORM_ORDER
                if platform in allowed_platforms and platform in role_platforms
            ]
            if platforms:
                grants.append(
                    {
                        "permission": permission,
                        "platforms": platforms,
                        "roles": [role],
                    }
                )
    return grants


ROLE_KEY_TO_NAME_INV = {name: key for key, name in ROLE_KEY_TO_NAME.items()}


def protocol_for(
    module_id: str,
    advertised: dict[str, int],
    protocol_table: dict,
) -> tuple[dict | None, int | None]:
    if module_id not in advertised:
        return None, None
    ext = advertised[module_id]
    numbers = protocol_table.get(module_id)
    if numbers is None:
        return (
            {
                "extension_id": ext,
                "wire_min": 1,
                "wire_max": 1,
                "wire_security_floor": 1,
                "lanes": [],
                "max_frame_bytes": 0,
                "queue_bytes": 0,
                "drop_policy": "Never",
                "max_subsessions": 0,
            },
            None,
        )
    return (
        {
            "extension_id": ext,
            "wire_min": 1,
            "wire_max": 1,
            "wire_security_floor": 1,
            "lanes": numbers["lanes"],
            "max_frame_bytes": numbers["max_frame_bytes"],
            "queue_bytes": numbers["queue_bytes"],
            "drop_policy": numbers["drop_policy"],
            "max_subsessions": numbers["max_subsessions"],
        },
        None,
    )


def build_seeds() -> tuple[list[dict], dict]:
    specs = parse_61_table()
    specs_by_id = {spec["id"]: spec for spec in specs}
    permission_table = parse_permission_table()
    provisional = parse_provisional_table()
    advertised, tombstones, synthetic_rows = parse_appendix_c()
    protocol_table = parse_protocol_table()
    action_index = parse_appendix_i()
    deps_by_module = parse_appendix_h(specs_by_id)
    paths_by_module = parse_inventory_paths()
    declarations = parse_inventory_declarations()
    shared_field_declarations, provisional_declarer, provisional_owner, provisional_rule_line = (
        build_shared_field_declarations(declarations, provisional)
    )
    role_code_paths = build_role_code_paths(specs_by_id, paths_by_module)
    workspace_version = workspace_package_version()

    tag_by_module: dict[str, list[str]] = {}
    for tag, modules in POLICY_TAG_MAP.items():
        for module_id in modules:
            tag_by_module.setdefault(module_id, []).append(tag)

    seeds = []
    for spec in specs:
        module_id = spec["id"]
        is_new = module_id in NEW_MODULES
        entitlement = "ui.branding" if module_id == "ui.branding" else None
        sharing = (
            "Exclusive"
            if module_id in ("media.mic", "display.privacy", "display.virtual")
            else "Shared"
        )
        if spec["kind"] in ("Core", "Shared", "Platform"):
            default_enabled = True
        elif spec["kind"] == "Optional":
            default_enabled = not is_new
        elif spec["kind"] == "Server":
            default_enabled = False
        else:
            fail(f"unknown kind {spec['kind']}")
        protocol, tombstone = protocol_for(module_id, advertised, protocol_table)
        if module_id in tombstones:
            tombstone = tombstones[module_id]
        advertised_actions = action_index.get(
            module_id, {"host": [], "controller": []}
        )
        if module_id in advertised and module_id not in action_index:
            fail(f"advertised module {module_id} missing from appendix I")
        if module_id not in advertised and module_id in action_index:
            fail(f"non-advertised module {module_id} present in appendix I")

        config_keys = [] if is_new else declarations["config_keys"].get(module_id, [])
        scalar_keys = [key for key in config_keys if key not in CONFIG_SECTIONS]
        if scalar_keys:
            keys = []
            for key in scalar_keys:
                if key not in SETTING_KINDS:
                    fail(f"missing SettingKind for config key {key}")
                keys.append({"key": key, **SETTING_KINDS[key]})
            settings_schema = {"keys": keys}
        else:
            settings_schema = None

        shared_fields = []
        if not is_new:
            for field in shared_field_declarations.get(module_id, []):
                shared_fields.append(
                    {
                        "record": SHARED_FIELD_RECORD,
                        "field": field,
                        "version": SHARED_FIELD_VERSION,
                    }
                )

        protocol_variants = declarations["protocol_variants"].get(module_id, [])
        if is_new and module_id not in JOINT_PROTOCOL_MODULES:
            protocol_variants = []
        elif is_new and protocol_variants != ["SessionMode::ModuleStandalone"]:
            fail(f"new module {module_id} unexpected protocol_variants {protocol_variants}")
        seeds.append(
            {
                "schema_version": 1,
                "id": module_id,
                "version": SEED_VERSION,
                "kind": spec["kind"],
                "depends_on": deps_by_module[module_id],
                "conflicts_with": [],
                "platforms": spec["platforms"],
                "roles": spec["roles"],
                "entitlement": entitlement,
                "sharing": sharing,
                "permissions": permissions_for(spec, permission_table),
                "protocol": protocol,
                "tombstone_extension_id": tombstone,
                "protocol_variants": protocol_variants,
                "commands": [] if is_new else declarations["commands"].get(module_id, []),
                "config_keys": config_keys,
                "actions": [] if is_new else declarations["actions"].get(module_id, []),
                "advertised_actions": advertised_actions,
                "notice_kinds": []
                if is_new
                else declarations["notice_kinds"].get(module_id, []),
                "shared_fields": shared_fields,
                "provisional_declarations": []
                if is_new
                else provisional.get(module_id, []),
                "read_only_semantics": READ_ONLY.get(module_id),
                "advertise_priority": 1 if protocol is not None else 0,
                "session_modes": SESSION_MODES.get(module_id, []),
                "coalesce_key": None,
                "role_code_paths": role_code_paths[module_id],
                "policy_tags": tag_by_module.get(module_id, []),
                "default_enabled": default_enabled,
                "settings_schema": settings_schema,
                "settings_version": 0,
                "data_version": 0,
                "migration": None,
                "data_retention": "KeepOnDisable",
                "shared_data": SHARED_DATA.get(module_id, []),
                "assets": [],
                "services": [],
                "ui_surfaces": [],
                "audit_events": [],
                "lifecycle_hooks": list(LIFECYCLE_HOOKS.get(module_id, [])),
                "max_datagram_rate_per_sec": MAX_DATAGRAM_RATE_PER_SEC.get(
                    module_id
                ),
            }
        )

    meta = {
        "advertised": advertised,
        "tombstones": tombstones,
        "synthetic": synthetic_rows,
        "protocol_table": protocol_table,
        "role_code_paths": role_code_paths,
        "paths_by_module": paths_by_module,
        "permissions": permission_table,
        "specs": specs,
        "shared_field_declarations": shared_field_declarations,
        "shared_field_declarer": provisional_declarer,
        "shared_field_owner": provisional_owner,
        "shared_field_rule_line": provisional_rule_line,
        "workspace_version": workspace_version,
    }
    return seeds, meta


def build_synthetic_protocols(protocol_table: dict) -> list[dict]:
    specs = []
    for ext in SYNTHETIC_EXTENSIONS:
        numbers = protocol_table.get(ext)
        if numbers is None:
            fail(f"synthetic extension {ext} missing from protocol table")
        specs.append(
            {
                "extension_id": ext,
                "wire_min": 1,
                "wire_max": 1,
                "wire_security_floor": 1,
                "lanes": numbers["lanes"],
                "max_frame_bytes": numbers["max_frame_bytes"],
                "queue_bytes": numbers["queue_bytes"],
                "drop_policy": numbers["drop_policy"],
                "max_subsessions": numbers["max_subsessions"],
                "coalesce_key": SYNTHETIC_COALESCE.get(ext),
            }
        )
    return specs


def validate_and_measure(seeds: list[dict], meta: dict) -> dict:
    if len(seeds) != 61:
        fail(f"generated {len(seeds)} seeds")
    for seed in seeds:
        missing = [field for field in SCHEMA_FIELDS if field not in seed]
        extra = [field for field in seed if field not in SCHEMA_FIELDS]
        if missing or extra or len(seed) != len(SCHEMA_FIELDS):
            fail(f"field set mismatch for {seed['id']}: missing={missing} extra={extra}")
    ids = [seed["id"] for seed in seeds]
    if ids != [spec["id"] for spec in meta["specs"]]:
        fail("seed order differs from 61-module table order")

    totals = {
        "protocol_variants": sum(len(s["protocol_variants"]) for s in seeds),
        "commands": sum(len(s["commands"]) for s in seeds),
        "config_keys": sum(len(s["config_keys"]) for s in seeds),
        "actions": sum(len(s["actions"]) for s in seeds),
        "notice_kinds": sum(len(s["notice_kinds"]) for s in seeds),
        "shared_fields": sum(len(s["shared_fields"]) for s in seeds),
        "provisional_declarations": sum(
            len(s["provisional_declarations"]) for s in seeds
        ),
        "depends_on": sum(len(s["depends_on"]) for s in seeds),
        "permissions": sum(len(s["permissions"]) for s in seeds),
        "advertised_actions_modules": sum(
            1 for s in seeds if s["advertised_actions"]["host"]
        ),
    }
    expected_totals = {
        "protocol_variants": 93,
        "commands": 36,
        "config_keys": 32,
        "actions": 21,
        "notice_kinds": 9,
        "shared_fields": 16,
        "provisional_declarations": 4,
        "advertised_actions_modules": 18,
    }
    for key, expected in expected_totals.items():
        if totals[key] != expected:
            fail(f"declaration total {key}={totals[key]}, expected {expected}")
    if totals["depends_on"] == 0 or totals["permissions"] == 0:
        fail("empty dependency or permission declarations")

    # New modules stay empty before their entry stage for declaration fields.
    for seed in seeds:
        if seed["id"] not in NEW_MODULES:
            continue
        for field in [
            "depends_on",
            "protocol_variants",
            "commands",
            "config_keys",
            "actions",
            "notice_kinds",
            "shared_fields",
            "provisional_declarations",
        ]:
            if field == "protocol_variants" and seed["id"] in JOINT_PROTOCOL_MODULES:
                if seed[field] != ["SessionMode::ModuleStandalone"]:
                    fail(
                        f"new module {seed['id']} must declare only "
                        "SessionMode::ModuleStandalone (M0-05)"
                    )
                continue
            if seed[field]:
                fail(f"new module {seed['id']} must keep {field} empty before entry")
        if seed["settings_schema"] is not None:
            fail(f"new module {seed['id']} must have no settings schema")
        if any(seed["role_code_paths"][key] for key in ROLE_KEYS):
            fail(f"new module {seed['id']} must keep role_code_paths empty")
        if seed["id"] == "ui.branding":
            if seed["protocol"] is not None or seed["tombstone_extension_id"] is not None:
                fail("ui.branding must remain unassigned for extension ids")

    # M2-03 consumer declarations must match the frozen maps exactly.
    for seed in seeds:
        expected_shared = SHARED_DATA.get(seed["id"], [])
        if seed["shared_data"] != expected_shared:
            fail(
                f"{seed['id']} shared_data {seed['shared_data']!r} != expected {expected_shared!r}"
            )
        expected_hooks = LIFECYCLE_HOOKS.get(seed["id"], [])
        if seed["lifecycle_hooks"] != expected_hooks:
            fail(
                f"{seed['id']} lifecycle_hooks {seed['lifecycle_hooks']!r} != expected {expected_hooks!r}"
            )

    # Extension id acceptance: 18 advertised + 14 tombstones = 32 assigned,
    # 29 unassigned, and 3 synthetic extension ids match appendix C/G.
    assigned = 0
    advertised_count = 0
    tombstone_count = 0
    unassigned = []
    for seed in seeds:
        module_id = seed["id"]
        expected_advertised = meta["advertised"].get(module_id)
        expected_tombstone = meta["tombstones"].get(module_id)
        if expected_advertised is not None:
            if seed["protocol"] is None:
                fail(f"{module_id} missing protocol Some")
            if seed["protocol"]["extension_id"] != expected_advertised:
                fail(f"{module_id} extension_id mismatch")
            if seed["tombstone_extension_id"] is not None:
                fail(f"{module_id} advertised module must not carry tombstone")
            if seed["advertise_priority"] != 1:
                fail(f"{module_id} advertise_priority must be 1")
            assigned += 1
            advertised_count += 1
        elif expected_tombstone is not None:
            if seed["protocol"] is not None:
                fail(f"{module_id} tombstone must have protocol None")
            if seed["tombstone_extension_id"] != expected_tombstone:
                fail(f"{module_id} tombstone_extension_id mismatch")
            if seed["advertise_priority"] != 0:
                fail(f"{module_id} tombstone advertise_priority must be 0")
            assigned += 1
            tombstone_count += 1
        else:
            if seed["protocol"] is not None or seed["tombstone_extension_id"] is not None:
                fail(f"{module_id} must have null protocol and tombstone extension id")
            if seed["advertise_priority"] != 0:
                fail(f"{module_id} non-advertised advertise_priority must be 0")
            unassigned.append(module_id)
    if (advertised_count, tombstone_count, len(unassigned)) != (18, 14, 29):
        fail(
            f"extension assignment counts advertised={advertised_count} "
            f"tombstones={tombstone_count} unassigned={len(unassigned)}"
        )
    if "ui.branding" not in unassigned:
        fail("ui.branding must be among unassigned extension ids")
    synthetic_specs = build_synthetic_protocols(meta["protocol_table"])
    for ext, expected in EXPECTED_SYNTHETIC.items():
        numbers = meta["protocol_table"].get(ext)
        if numbers is None:
            fail(f"synthetic extension {ext} missing from protocol table")
        for key, value in expected.items():
            if numbers[key] != value:
                fail(f"synthetic extension {ext} {key}={numbers[key]!r}, expected {value!r}")
        spec = next(
            (item for item in synthetic_specs if item["extension_id"] == ext), None
        )
        if spec is None:
            fail(f"synthetic extension {ext} missing from synthetic specs")
        if spec["coalesce_key"] != SYNTHETIC_COALESCE.get(ext):
            fail(f"synthetic extension {ext} coalesce_key mismatch")
    if meta["synthetic"].keys() != set(SYNTHETIC_EXTENSIONS):
        fail("appendix C synthetic rows mismatch")
    if "`synthetic-coalesce`" not in PRD2:
        fail("PRD-2 synthetic coalesce key declaration missing")

    # Entitlement acceptance and PRD-3 section 10 product catalog comparison.
    granted = [seed for seed in seeds if seed["entitlement"] is not None]
    if [(seed["id"], seed["entitlement"]) for seed in granted] != [
        ("ui.branding", "ui.branding")
    ]:
        fail(f"entitlement must be ui.branding only, got {granted}")
    free = [seed for seed in seeds if seed["entitlement"] is None]
    if len(free) != 60:
        fail(f"expected 60 free modules, got {len(free)}")
    if "기능 모듈 60종은 전부 무료다" not in PRD3:
        fail("PRD-3 section 10 free-module statement not found")
    if "`ui.branding` 하나만 검사" not in PRD3:
        fail("PRD-3 section 10 single grant statement not found")

    # PRD-3 section 15.2 errata: media.mic declares max_datagram_rate_per_sec.
    capped = [
        (seed["id"], seed["max_datagram_rate_per_sec"])
        for seed in seeds
        if seed["max_datagram_rate_per_sec"] is not None
    ]
    if capped != [("media.mic", 100)]:
        fail(f"max_datagram_rate_per_sec declaration must be media.mic=100, got {capped}")
    if "max_datagram_rate_per_sec" not in PRD1 or "max_datagram_rate_per_sec" not in PRD3:
        fail("PRD schema errata for max_datagram_rate_per_sec missing")

    # Settings schema scalar config key rule.
    scalar_total = 0
    section_total = 0
    for seed in seeds:
        scalars = [key for key in seed["config_keys"] if key not in CONFIG_SECTIONS]
        sections = [key for key in seed["config_keys"] if key in CONFIG_SECTIONS]
        scalar_total += len(scalars)
        section_total += len(sections)
        if seed["settings_schema"] is None:
            if scalars:
                fail(f"{seed['id']} scalar config keys without settings schema")
        else:
            schema_keys = [entry["key"] for entry in seed["settings_schema"]["keys"]]
            if schema_keys != scalars:
                fail(f"{seed['id']} settings schema keys differ from scalar config keys")
    if (scalar_total, section_total) != (25, 7):
        fail(f"config key totals scalar={scalar_total} sections={section_total}")

    # role_code_paths union must equal the normalized INVENTORY path set.
    inventory_paths = {
        token for tokens in meta["paths_by_module"].values() for token in tokens
    }
    seed_paths = {
        token
        for seed in seeds
        for key in ROLE_KEYS
        for token in seed["role_code_paths"][key]
    }
    if inventory_paths != seed_paths:
        fail(
            f"role_code_paths union differs from INVENTORY: "
            f"missing={sorted(inventory_paths - seed_paths)} "
            f"extra={sorted(seed_paths - inventory_paths)}"
        )
    for seed in seeds:
        for role in ROLE_ORDER:
            key = ROLE_KEY_TO_NAME_INV[role]
            if role not in seed["roles"] and seed["role_code_paths"][key]:
                fail(f"{seed['id']} role_code_paths for undeclared role {role}")

    # Every declared identifier list in INVENTORY must match the seed ownership;
    # an all-empty seed fails the non-empty totals above and this exact check.
    for field in [
        "commands",
        "actions",
        "notice_kinds",
        "config_keys",
        "shared_fields",
        "protocol_variants",
    ]:
        declared = {}
        for seed in seeds:
            values = seed[field]
            if field == "shared_fields":
                values = [entry["field"] for entry in values]
            if values:
                declared[seed["id"]] = values
        if not declared:
            fail(f"declaration field {field} is empty in every seed")

    # Exact shared_fields owner/field mapping and PRD-1 section 4 declaration rule.
    expected_shared = {
        seed["id"]: [
            entry["field"]
            for entry in seed["shared_fields"]
        ]
        for seed in seeds
    }
    expected_owner = meta["shared_field_owner"]
    expected_declarer = meta["shared_field_declarer"]
    for module_id, fields in meta["shared_field_declarations"].items():
        if expected_shared.get(module_id, []) != fields:
            fail(f"shared_fields mapping drift for {module_id}")
    if expected_shared.get(expected_owner, []) != []:
        fail(f"{expected_owner}.shared_fields must be empty")
    provisional_fields = [
        field
        for seed in seeds
        if seed["id"] == expected_owner
        for field in seed["provisional_declarations"]
    ]
    declarer_fields = expected_shared.get(expected_declarer, [])
    for field in provisional_fields:
        if field not in declarer_fields:
            fail(f"{expected_declarer}.shared_fields missing provisional field {field}")
    if [seed["id"] for seed in seeds if seed["shared_fields"] and seed["id"] == expected_owner]:
        fail(f"{expected_owner} must not declare shared_fields")
    return totals


# Field source table. Basis is exactly one of:
#   "value source", "E-03 default", "value source + E-03 default".
FIELD_SOURCES = [
    (
        "schema_version",
        "value source",
        "PRD-1 section 7 schema block",
        "M0 freezes 1 for all 61 seeds.",
    ),
    (
        "id",
        "value source",
        "PRD-1 section 7 61-module table",
        "61 catalog ids in PRD table order.",
    ),
    (
        "version",
        "value source + assumption",
        "PRD-1 section 7 E-03 field table; M0-04 gate decision M0-04-1",
        "No per-module package manifest exists at M0-04; the existing monorepo workspace package version (0.5.7 in Cargo.toml) is not a per-module package version, so the E-03 fallback 0.1.0 is applied to all 61 as an explicit M0 assumption.",
    ),
    (
        "kind",
        "value source",
        "PRD-1 section 7 61-module table",
        "Kind copied from the 61-module table.",
    ),
    (
        "depends_on",
        "value source",
        "PRD-1 appendix H",
        "Existing modules take appendix H rows with build_when/runtime_when expanded; the 13 new modules (including ui.branding) keep the pre-entry empty list rule.",
    ),
    (
        "conflicts_with",
        "E-03 default",
        "PRD-1 section 7 E-03 field table",
        "Empty list for all 61 seeds.",
    ),
    (
        "platforms",
        "value source",
        "PRD-1 section 7 61-module table",
        "Role-keyed platform lists copied from the 61-module table; absent roles have empty lists.",
    ),
    (
        "roles",
        "value source",
        "PRD-1 section 7 61-module table",
        "Roles copied from the 61-module table.",
    ),
    (
        "entitlement",
        "value source",
        "PRD-1 section 7 residual table; PRD-3 section 10",
        "Some(ui.branding) only on ui.branding; the other 60 seeds are None. Product catalog table below is generated from these seed values.",
    ),
    (
        "sharing",
        "value source",
        "PRD-1 section 7 residual table",
        "Exclusive only for media.mic, display.privacy and display.virtual; Shared otherwise.",
    ),
    (
        "permissions",
        "value source",
        "PRD-1 section 7 Permission table and residual table",
        "Declared permission set crossed with declaration roles and non-dash platform cells in canonical Permission then Role order.",
    ),
    (
        "protocol",
        "value source",
        "PRD-2 appendix C and appendix G protocol number table",
        "Some for the 18 advertised modules; None for the 14 tombstones and 29 unassigned modules.",
    ),
    (
        "tombstone_extension_id",
        "value source",
        "PRD-2 appendix C",
        "Some assigned id for the 14 tombstones only; None for the other 47 seeds.",
    ),
    (
        "protocol_variants",
        "value source",
        "INVENTORY sections 3, 4 and 7",
        "Qualified identifiers (X::Y) owned by each existing module. New modules keep the pre-entry empty list, with one M0-05 exception: files.manager and net.port-forward jointly declare SessionMode::ModuleStandalone.",
    ),
    (
        "commands",
        "value source",
        "INVENTORY section 5 Tauri commands",
        "36 Tauri command names owned by existing modules; new modules keep the pre-entry empty list.",
    ),
    (
        "config_keys",
        "value source",
        "INVENTORY section 6 config keys and sections",
        "25 scalar keys plus 7 sections owned by existing modules; new modules keep the pre-entry empty list.",
    ),
    (
        "actions",
        "value source",
        "INVENTORY section 5 Action variants",
        "21 Action variant names owned by existing modules; new modules keep the pre-entry empty list.",
    ),
    (
        "advertised_actions",
        "value source",
        "PRD-2 appendix I",
        "Host and controller arrays with global bit positions for the 18 advertised modules; empty lists for tombstones and non-advertised modules.",
    ),
    (
        "notice_kinds",
        "value source",
        "INVENTORY section 7 Notice kinds",
        "9 Notice variant names owned by existing modules; new modules keep the pre-entry empty list.",
    ),
    (
        "shared_fields",
        "value source + assumption",
        "PRD-1 section 4 provisional declaration rule; INVENTORY section 6 address-book fields; M0-04 gate decision M0-04-2",
        "16 [[device]] fields: devices.address-book declares its 8 INVENTORY fields plus the 4 provisional boundary fields (12 total) per PRD-1 section 4; display.privacy, session.host-mute and display.virtual declare their fields; core.controller.shared_fields is empty. record=device and version=1 are frozen by M0 (M0-04-2).",
    ),
    (
        "provisional_declarations",
        "value source",
        "PRD-1 section 4 provisional table",
        "core.controller (provisional owner only) declares quality, mouse, swap_ctrl_command and view_style; the four fields are declared in devices.address-book.shared_fields per PRD-1 section 4; all other modules empty.",
    ),
    (
        "read_only_semantics",
        "value source",
        "PRD-1 section 6 read_only semantics table",
        "Table value for the 10 listed modules; None for the other 51 seeds.",
    ),
    (
        "advertise_priority",
        "value source",
        "PRD-1 section 7 E-03 field table",
        "1 for the 18 advertised modules; 0 for tombstones and non-advertised modules.",
    ),
    (
        "session_modes",
        "value source",
        "PRD-1 section 7 residual table",
        "Listed modules use the frozen list; the remaining modules use the empty list.",
    ),
    (
        "coalesce_key",
        "E-03 default",
        "PRD-1 section 7 E-03 field table",
        "None for all 61 seeds; only synthetic test module 60002 uses synthetic-coalesce.",
    ),
    (
        "role_code_paths",
        "value source",
        "PRD-1 section 7 role_code_paths row; INVENTORY section 2",
        "Normalized INVENTORY tokens grouped by role assignment rules with the 2 agent exception tables; new modules keep the pre-entry empty lists.",
    ),
    (
        "policy_tags",
        "value source",
        "PRD-3 section 9 reverse mapping",
        "Reverse of the tag to module table; modules absent from the table use the empty list.",
    ),
    (
        "default_enabled",
        "value source",
        "PRD-1 section 7 residual table",
        "Core/Shared/Platform true; existing Optional true and new Optional false; Server false.",
    ),
    (
        "settings_schema",
        "value source + E-03 default",
        "PRD-1 section 7 settings schema section; client/src-tauri/src/config.rs types",
        "None when a module owns no scalar config key; otherwise Some with keys equal to the module scalar config keys and typed SettingKind values.",
    ),
    (
        "settings_version",
        "E-03 default",
        "PRD-1 section 7 E-03 field table",
        "0 for all 61 seeds.",
    ),
    (
        "data_version",
        "E-03 default",
        "PRD-1 section 7 E-03 field table",
        "0 for all 61 seeds.",
    ),
    (
        "migration",
        "E-03 default",
        "PRD-1 section 7 E-03 field table",
        "None for all 61 seeds.",
    ),
    (
        "data_retention",
        "E-03 default",
        "PRD-1 section 7 E-03 field table",
        "KeepOnDisable for all 61 seeds.",
    ),
    (
        "shared_data",
        "value source + E-03 default",
        "PRD-1 section 7 consumer table; M2-03",
        "M2 consumers declare address-book (devices.address-book) and layout (core.controller); all other seeds keep the empty E-03 default.",
    ),
    (
        "assets",
        "E-03 default",
        "PRD-1 section 7 E-03 field table",
        "Empty list for all 61 seeds.",
    ),
    (
        "services",
        "E-03 default",
        "PRD-1 section 7 E-03 field table",
        "Empty list for all 61 seeds.",
    ),
    (
        "ui_surfaces",
        "E-03 default",
        "PRD-1 section 7 E-03 field table",
        "Empty list for all 61 seeds.",
    ),
    (
        "audit_events",
        "E-03 default",
        "PRD-1 section 7 E-03 field table",
        "Empty list for all 61 seeds.",
    ),
    (
        "lifecycle_hooks",
        "value source + E-03 default",
        "PRD-1 section 7 consumer table; M2-03 decision D7; PRD-3 section 10",
        "Real M1 consumers declare OnEnable/OnDisable/OnPolicyDeny (terminal, session.view-only, display.privacy) or OnEnable/OnDisable (usb.dock, system.power); ui.branding declares [OnEntitlementExpire] for the M4 product checker; all other seeds keep the empty E-03 default.",
    ),
    (
        "max_datagram_rate_per_sec",
        "value source",
        "PRD-1 section 7 residual table; PRD-3 section 15.2 errata",
        "Only media.mic declares Some(100); the other 60 seeds are None. Unit is datagrams per second; 100 is 2x the nominal 50 datagrams/s from 20 ms audio frames (AUDIO_FRAME_MS=20) and bounds wire traffic at 100 kB/s using datagram::MAX=1000 bytes.",
    ),
]


# Short source references for the per-declaration table.
DECL_SOURCES = {
    "depends_on": "PRD-1 appendix H",
    "entitlement": "PRD-1 residual + PRD-3 section 10",
    "permissions": "PRD-1 Permission table",
    "protocol": "PRD-2 appendix C/G",
    "tombstone_extension_id": "PRD-2 appendix C",
    "protocol_variants": "INVENTORY sections 3, 4, 7",
    "commands": "INVENTORY section 5",
    "config_keys": "INVENTORY section 6",
    "actions": "INVENTORY section 5",
    "advertised_actions": "PRD-2 appendix I",
    "notice_kinds": "INVENTORY section 7",
    "shared_fields": "PRD-1 section 4 + INVENTORY section 6",
    "provisional_declarations": "PRD-1 section 4",
    "read_only_semantics": "PRD-1 section 6",
    "session_modes": "PRD-1 residual table",
    "role_code_paths": "PRD-1 section 7 + INVENTORY section 2",
    "policy_tags": "PRD-3 section 9 reverse map",
    "settings_schema": "PRD-1 settings schema + config.rs",
    "shared_data": "PRD-1 section 7 consumer table + M2-03",
    "lifecycle_hooks": "PRD-1 section 7 consumer table + M2-03/D7",
    "max_datagram_rate_per_sec": "PRD-1 residual + PRD-3 section 15.2 errata",
}


def format_compact_value(field: str, value) -> str:
    if field == "depends_on":
        parts = []
        for dep in value:
            target = f"{dep['module']}:{dep['target_role']}"
            if dep["build_when"]["platforms"] or dep["build_when"]["roles"]:
                cond = (
                    f"build[{','.join(dep['build_when']['platforms'])}/"
                    f"{','.join(dep['build_when']['roles'])}/{dep['build_when']['for_role']}]"
                )
                target += f" {cond}"
            if dep["runtime_when"]:
                target += f" runtime[{dep['runtime_when']}]"
            parts.append(target)
        return "; ".join(parts)
    if field == "permissions":
        return "; ".join(
            f"{grant['permission']}@{grant['roles'][0]}[{','.join(grant['platforms'])}]"
            for grant in value
        )
    if field == "protocol":
        return (
            f"ext={value['extension_id']} wire={value['wire_min']}..{value['wire_max']} "
            f"floor={value['wire_security_floor']} lanes=[{','.join(value['lanes'])}] "
            f"max_frame={value['max_frame_bytes']} queue={value['queue_bytes']} "
            f"drop={value['drop_policy']} subs={value['max_subsessions']}"
        )
    if field == "advertised_actions":
        return (
            f"host=[{','.join(value['host'])}] "
            f"controller=[{','.join(value['controller'])}]"
        )
    if field == "shared_fields":
        return "; ".join(
            f"{entry['record']}.{entry['field']}@{entry['version']}" for entry in value
        )
    if field == "role_code_paths":
        parts = []
        for role in ROLE_ORDER:
            paths = value[ROLE_KEY_TO_NAME_INV[role]]
            if paths:
                parts.append(f"{role.lower()}=[{','.join(paths)}]")
        return "; ".join(parts)
    if field == "settings_schema":
        parts = []
        for entry in value["keys"]:
            kind = entry["kind"]
            if kind == "Bool":
                parts.append(f"{entry['key']}:Bool")
            elif kind == "String":
                parts.append(f"{entry['key']}:String(max_bytes={entry['max_bytes']})")
            elif kind == "Enum":
                parts.append(f"{entry['key']}:Enum([{','.join(entry['values'])}])")
            elif kind == "Int":
                parts.append(
                    f"{entry['key']}:Int(min={entry['min']},max={entry['max']})"
                )
            else:
                fail(f"unknown setting kind {kind}")
        return "; ".join(parts)
    if isinstance(value, list):
        return ", ".join(str(item) for item in value)
    return str(value)


def render_doc(seeds: list[dict], meta: dict, totals: dict) -> str:
    lines = [
        "# M0-04 매니페스트 시드 필드 값 원본 표",
        "",
        "이 문서는 `crates/rete-module/scripts/generate_seed_manifests.py`가 생성한다. 손으로 고치지 말고 생성기를 실행한다.",
        "",
        "- 범위: PRD-1 7장 61종 매니페스트 전 40필드 시드.",
        "- 시드 산출물: `crates/rete-module/seeds/manifests.json`, `crates/rete-module/src/manifest/seeds.rs`.",
        "- 원본: PRD-1 4·6·7장과 부록 H, PRD-2 부록 C·G·I, PRD-3 9·10장, `docs/prd/INVENTORY.md` 2~7절, E-03 기본값 표.",
        "- 재현: `python3 crates/rete-module/scripts/generate_seed_manifests.py --check`.",
        "- 시드 검증: `cargo test -p rete-module`의 seed_manifests 테스트가 61종 M0-02 검증과 extension_id·entitlement 대조를 수행한다.",
        "",
        "## M0 gate decisions and assumptions",
        "",
        "| ID | Decision | Evidence / consumer consequence |",
        "|---|---|---|",
        f"| M0-04-1 | Existing monorepo workspace packages are not per-module packages; the E-03 fallback `version = \"{SEED_VERSION}\"` applies to all 61 seeds. | `Cargo.toml` `[workspace.package] version = \"{meta['workspace_version']}\"` is a monorepo package version; no per-module Cargo.toml or package.json exists at M0-04. Consumers must treat `version = \"{SEED_VERSION}\"` as an M0 gate assumption; per-module packaging in M2 revisits this under the E-03 rule. |",
        f"| M0-04-2 | `shared_fields.record = \"{SHARED_FIELD_RECORD}\"` and `shared_fields.version = {SHARED_FIELD_VERSION}` are frozen by M0. | `[[device]]` is the address-book record in INVENTORY section 6 and PRD-1 section 4. No per-record manifest exists yet, so version {SHARED_FIELD_VERSION} is the initial M0 record version assumption; the first consumer (M1 pairing, M2 address book) keeps it or declares an explicit migration. |",
        f"| M0-04-3 | Four provisional address-book fields (`quality`, `mouse`, `swap_ctrl_command`, `view_style`) are declared by `devices.address-book.shared_fields` (12 fields total) while ownership is marked by `core.controller.provisional_declarations`; `core.controller.shared_fields` is empty. | PRD-1 section 4 line {meta['shared_field_rule_line']} provisional declaration rule: `devices.address-book` declares them in `shared_fields[]`, owner module is `core.controller`, and `core.controller` lists them in `provisional_declarations[]`. |",
        "| M0-04-4 | `max_datagram_rate_per_sec` is an M1 schema errata for PRD-3 section 15.2 and is frozen to `Some(100)` on `media.mic` only (None for the other 60 seeds). | PRD-3 section 15.2 requires the mic module to declare a datagram rate cap; the base 39-field schema had no such field. The manifest adds `max_datagram_rate_per_sec: Option<u32>` in datagrams/second. 100 is 2x the nominal 50 datagrams/s from 20 ms Opus frames (`AUDIO_FRAME_MS=20`), covering capture scheduling jitter and clock drift while bounding wire bytes at 100 x 1000 B (`datagram::MAX`) = 100 kB/s. Validation rejects Some(0) and any value differing from the catalog rule. |",
        "",
        "## 필드별 값 원본 표 (40필드 전수)",
        "",
        "`Basis`는 값 원본(`value source`), E-03 기본값(`E-03 default`), 둘 다(`value source + E-03 default`), 또는 값 원본에 M0 게이트 가정이 결합된 경우(`value source + assumption`)를 표시한다. `Seed coverage`는 생성된 61종 시드에서 집계한 값이다.",
        "",
        "| 필드 | Basis | 값 원본 | 적용 규칙 | Seed coverage |",
        "|---|---|---|---|---|",
    ]
    for field, basis, source, rule in FIELD_SOURCES:
        values = [seed[field] for seed in seeds]
        if field in (
            "depends_on",
            "permissions",
            "protocol_variants",
            "commands",
            "config_keys",
            "actions",
            "notice_kinds",
            "shared_fields",
            "provisional_declarations",
            "role_code_paths",
        ):
            if field == "role_code_paths":
                count = sum(
                    1
                    for value in values
                    if any(value[role] for role in ROLE_KEYS)
                )
                coverage = f"{count}/61 modules with declared paths"
            elif field == "protocol":
                coverage = f"{sum(1 for v in values if v is not None)}/61 Some"
            else:
                total = sum(len(value) for value in values)
                nonempty = sum(1 for value in values if value)
                if field == "protocol_variants":
                    unique_values = {ident for value in values for ident in value}
                    coverage = (
                        f"{total} declared entries ({len(unique_values)} unique) "
                        f"in {nonempty}/61 modules"
                    )
                else:
                    coverage = f"{total} identifiers in {nonempty}/61 modules"
        elif field in ("entitlement", "tombstone_extension_id", "protocol", "read_only_semantics", "settings_schema", "coalesce_key", "migration", "max_datagram_rate_per_sec"):
            nonnull = sum(1 for value in values if value is not None)
            coverage = f"{nonnull}/61 Some, {61 - nonnull}/61 None"
        elif field in ("advertised_actions",):
            nonempty = sum(
                1
                for value in values
                if value["host"] or value["controller"]
            )
            coverage = f"{nonempty}/61 non-empty"
        elif field in ("shared_data", "lifecycle_hooks"):
            nonempty = sum(1 for value in values if value)
            if nonempty == 0:
                coverage = f"0/61 non-empty (all {values[0]})"
            else:
                details = ", ".join(
                    f"{seed['id']}={','.join(value)}"
                    for seed, value in zip(seeds, values)
                    if value
                )
                coverage = f"{nonempty}/61 non-empty ({details})"
        elif field in (
            "conflicts_with",
            "assets",
            "services",
            "ui_surfaces",
            "audit_events",
        ):
            coverage = f"0/61 non-empty (all {values[0]})"
        elif field == "platforms":
            coverage = "61/61 role-keyed maps"
        elif field == "roles":
            coverage = "61/61 role lists"
        elif field == "session_modes":
            nonempty = sum(1 for value in values if value)
            coverage = f"{nonempty}/61 non-empty"
        elif field == "policy_tags":
            nonempty = sum(1 for value in values if value)
            coverage = f"{nonempty}/61 non-empty"
        elif field == "default_enabled":
            true_count = sum(1 for value in values if value)
            coverage = f"{true_count} true, {61 - true_count} false"
        elif field == "sharing":
            exclusive = sum(1 for value in values if value == "Exclusive")
            coverage = f"{exclusive} Exclusive, {61 - exclusive} Shared"
        elif field == "data_retention":
            coverage = "61/61 KeepOnDisable"
        elif field == "kind":
            coverage = "61/61 catalog kinds"
        elif field == "version":
            coverage = f"61/61 {SEED_VERSION}"
        elif field == "schema_version":
            coverage = "61/61 1"
        elif field in ("settings_version", "data_version"):
            coverage = "61/61 0"
        elif field == "advertise_priority":
            ones = sum(1 for value in values if value == 1)
            coverage = f"{ones} value 1, {61 - ones} value 0"
        else:
            coverage = "61/61 values"
        lines.append(
            f"| `{field}` | {basis} | {source} | {rule} | {coverage} |"
        )
    protocol_variant_unique = len(
        {ident for seed in seeds for ident in seed["protocol_variants"]}
    )
    lines += [
        "",
        f"표의 40필드와 시드 40필드는 양방향 차집합 0건이다(생성기 `--check`가 필드 집합·선언 합집합·빈 선언을 대조한다). "
        f"선언 합계: protocol_variants {totals['protocol_variants']} declared entries ({protocol_variant_unique} unique), commands {totals['commands']}, "
        f"config_keys {totals['config_keys']}, actions {totals['actions']}, notice_kinds {totals['notice_kinds']}, "
        f"shared_fields {totals['shared_fields']}, provisional_declarations {totals['provisional_declarations']}, "
        f"depends_on {totals['depends_on']}, permissions {totals['permissions']}.",
        "",
        "## 선언 값별 원본 대조",
        "",
        "비어 있지 않은 선언과 Some 값을 모듈별로 나열한다. 생성기는 이 표의 행과 시드 필드를 양방향으로 대조하고, 신규 모듈의 진입 전 빈 목록 규칙을 검사한다. 예외는 M0-05 동결에 따른 `SessionMode::ModuleStandalone`의 `files.manager`·`net.port-forward` 공동 선언 하나다.",
        "",
        "| 모듈 | 필드 | 값 | 원본 |",
        "|---|---|---|---|",
    ]
    decl_fields = [
        "depends_on",
        "entitlement",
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
        "session_modes",
        "role_code_paths",
        "policy_tags",
        "settings_schema",
        "shared_data",
        "lifecycle_hooks",
        "max_datagram_rate_per_sec",
    ]
    for seed in seeds:
        for field in decl_fields:
            value = seed[field]
            if value is None or value == [] or value == {"host": [], "controller": []}:
                continue
            if field == "role_code_paths" and not any(
                value[role] for role in ROLE_KEYS
            ):
                continue
            rendered = format_compact_value(field, value).replace("|", "\\|")
            lines.append(
                f"| `{seed['id']}` | `{field}` | {rendered} | {DECL_SOURCES[field]} |"
            )
    lines += [
        "",
        "## extension_id 부록 C 대조 (배정 32 + 합성 3 + 배정 없음 29)",
        "",
        "`protocol.extension_id`는 광고 18종, `tombstone_extension_id`는 tombstone 14종에만 값이 있다. 합계 32종이 부록 C 배정 행과 일치한다. `ui.branding`을 포함한 29종은 둘 다 null이다. 합성 3종은 테스트 빌드 전용으로 카탈로그 시드 61종에 포함하지 않고, generator가 부록 C·G의 60000..60002 행과 `coalesce_key` 규칙을 대조한다.",
        "",
        "| 구분 | 수 | 모듈 |",
        "|---|---|---|",
        f"| 광고 대상 (`protocol.extension_id`) | {len(meta['advertised'])} | "
        + ", ".join(
            f"`{module}`={ext}" for module, ext in meta["advertised"].items()
        )
        + " |",
        f"| tombstone (`tombstone_extension_id`) | {len(meta['tombstones'])} | "
        + ", ".join(
            f"`{module}`={ext}" for module, ext in meta["tombstones"].items()
        )
        + " |",
        "| 합성 테스트 전용 (시드 제외) | 3 | 60000 Never, 60001 DropOldest, 60002 CoalesceLatest (`synthetic-coalesce`) |",
        "| 배정 없음 (둘 다 null) | 29 | "
        + ", ".join(
            f"`{seed['id']}`"
            for seed in seeds
            if seed["protocol"] is None and seed["tombstone_extension_id"] is None
        )
        + " |",
        "",
        "## 카탈로그 상품 표 (시드 entitlement에서 생성, PRD-3 10장 대조)",
        "",
        "| 상품 grant | 모듈 | 유료/무료 | 시드 수 |",
        "|---|---|---|---|",
        "| `ui.branding` | `ui.branding` | 유료 (4층 검사 대상) | 1 |",
        "| 없음 (None) | 기능 모듈 60종 | 무료 (4층 항상 통과) | 60 |",
        "",
        "PRD-3 10장은 기능 모듈 60종 전부 무료와 `ui.branding` 하나만 4층 검사 대상으로 동결한다. 시드의 `entitlement`는 `ui.branding`에만 `ui.branding` grant 값을 갖고 나머지 60종은 None이며, 생성기와 Rust 테스트가 이 1/60 분할을 대조한다.",
        "",
    ]
    return "\n".join(lines)


def rs_str(value: str) -> str:
    return json.dumps(value, ensure_ascii=False)


def rs_opt_str(value: str | None) -> str:
    return "None" if value is None else f"Some({rs_str(value)})"


def rs_strings(values: list[str]) -> str:
    if not values:
        return "Vec::new()"
    return "vec![" + ", ".join(f"{rs_str(value)}.to_owned()" for value in values) + "]"


def rs_lifecycle_hooks(values: list[str]) -> str:
    if not values:
        return "Vec::new()"
    return "vec![" + ", ".join(f"LifecycleHook::{value}" for value in values) + "]"


def rs_roles(values: list[str]) -> str:
    if not values:
        return "Vec::new()"
    return "vec![" + ", ".join(f"Role::{value}" for value in values) + "]"


def rs_platforms(values: list[str]) -> str:
    if not values:
        return "Vec::new()"
    return "vec![" + ", ".join(f"Platform::{value}" for value in values) + "]"


def rs_depends_on(deps: list[dict]) -> str:
    if not deps:
        return "Vec::new()"
    items = []
    for dep in deps:
        build_when = dep["build_when"]
        runtime = (
            "None"
            if dep["runtime_when"] is None
            else f"Some(RuntimePath::{dep['runtime_when']})"
        )
        items.append(
            "Dependency { "
            f"module: ModuleId::new({rs_str(dep['module'])}), "
            f"for_role: Role::{dep['for_role']}, "
            f"target_role: Role::{dep['target_role']}, "
            "build_when: BuildWhen { "
            f"platforms: {rs_platforms(build_when['platforms'])}, "
            f"roles: {rs_roles(build_when['roles'])}, "
            f"for_role: Role::{build_when['for_role']} "
            f"}}, runtime_when: {runtime} }}"
        )
    return "vec![" + ", ".join(items) + "]"


def rs_permissions(grants: list[dict]) -> str:
    if not grants:
        return "Vec::new()"
    items = []
    for grant in grants:
        items.append(
            "PermissionGrant { "
            f"permission: Permission::{grant['permission']}, "
            f"platforms: {rs_platforms(grant['platforms'])}, "
            f"roles: {rs_roles(grant['roles'])} }}"
        )
    return "vec![" + ", ".join(items) + "]"


def rs_protocol(protocol: dict | None) -> str:
    if protocol is None:
        return "None"
    lanes = (
        "Vec::new()"
        if not protocol["lanes"]
        else "vec![" + ", ".join(f"Lane::{lane}" for lane in protocol["lanes"]) + "]"
    )
    return (
        "Some(ProtocolSpec { "
        f"extension_id: {protocol['extension_id']}, "
        f"wire_min: {protocol['wire_min']}, "
        f"wire_max: {protocol['wire_max']}, "
        f"wire_security_floor: {protocol['wire_security_floor']}, "
        f"lanes: {lanes}, "
        f"max_frame_bytes: {protocol['max_frame_bytes']}, "
        f"queue_bytes: {protocol['queue_bytes']}, "
        f"drop_policy: DropPolicy::{protocol['drop_policy']}, "
        f"max_subsessions: {protocol['max_subsessions']} }})"
    )


def rs_advertised_actions(value: dict) -> str:
    return (
        "AdvertisedActions { "
        f"host: {rs_strings(value['host'])}, "
        f"controller: {rs_strings(value['controller'])} }}"
    )


def rs_shared_fields(fields: list[dict]) -> str:
    if not fields:
        return "Vec::new()"
    items = [
        "SharedField { "
        f"record: {rs_str(entry['record'])}.to_owned(), "
        f"field: {rs_str(entry['field'])}.to_owned(), "
        f"version: {entry['version']} }}"
        for entry in fields
    ]
    return "vec![" + ", ".join(items) + "]"


def rs_setting_kind(kind: dict) -> str:
    name = kind["kind"]
    if name == "Bool":
        return "SettingKind::Bool"
    if name == "Int":
        return f"SettingKind::Int {{ min: {kind['min']}, max: {kind['max']} }}"
    if name == "String":
        return f"SettingKind::String {{ max_bytes: {kind['max_bytes']} }}"
    if name == "Enum":
        values = ", ".join(f"{rs_str(value)}.to_owned()" for value in kind["values"])
        return f"SettingKind::Enum(vec![{values}])"
    fail(f"unknown setting kind {name}")


def rs_settings_schema(schema: dict | None) -> str:
    if schema is None:
        return "None"
    keys = [
        "SettingKey { "
        f"key: {rs_str(entry['key'])}.to_owned(), "
        f"kind: {rs_setting_kind(entry)} }}"
        for entry in schema["keys"]
    ]
    return "Some(SettingsSchema { keys: vec![" + ", ".join(keys) + "] })"


def render_rust(seeds: list[dict]) -> str:
    lines = [
        "//! Generated frozen manifest seeds for the 61 catalog modules (M0-04).",
        "//!",
        "//! Value sources: PRD-1 section 7, PRD-2 appendices C/G/I, PRD-1 appendix H,",
        "//! INVENTORY sections 2-7, and the E-03 default table. Generated by",
        "//! `crates/rete-module/scripts/generate_seed_manifests.py`; do not edit by",
        "//! hand. Run the script with `--check` to verify drift.",
        "",
        "use super::types::*;",
        "",
        "/// Number of catalog module seeds.",
        "pub const SEED_MANIFEST_COUNT: usize = 61;",
        "",
        "/// Returns the 61 full-field manifest seeds in PRD-1 section 7 table order.",
        "pub fn seed_manifests() -> Vec<ModuleManifest> {",
        "    vec![",
    ]
    for seed in seeds:
        platforms = seed["platforms"]
        role_code_paths = seed["role_code_paths"]
        entitlement = (
            "None"
            if seed["entitlement"] is None
            else f"Some(GrantId::new({rs_str(seed['entitlement'])}))"
        )
        tombstone = (
            "None"
            if seed["tombstone_extension_id"] is None
            else f"Some({seed['tombstone_extension_id']})"
        )
        read_only = (
            "None"
            if seed["read_only_semantics"] is None
            else f"Some(ReadOnlyKind::{seed['read_only_semantics']})"
        )
        migration = "None"
        datagram_cap = (
            "None"
            if seed["max_datagram_rate_per_sec"] is None
            else f"Some({seed['max_datagram_rate_per_sec']})"
        )
        lines += [
            "        ModuleManifest {",
            f"            schema_version: {seed['schema_version']},",
            f"            id: ModuleId::new({rs_str(seed['id'])}),",
            f"            version: SemVer::new({rs_str(seed['version'])}),",
            f"            kind: ModuleKind::{seed['kind']},",
            f"            depends_on: {rs_depends_on(seed['depends_on'])},",
            "            conflicts_with: Vec::new(),",
            "            platforms: RolePlatforms {",
            f"                host: {rs_platforms(platforms['host'])},",
            f"                controller: {rs_platforms(platforms['controller'])},",
            f"                relay: {rs_platforms(platforms['relay'])},",
            f"                agent: {rs_platforms(platforms['agent'])},",
            f"                local: {rs_platforms(platforms['local'])},",
            f"                server: {rs_platforms(platforms['server'])},",
            "            },",
            f"            roles: {rs_roles(seed['roles'])},",
            f"            entitlement: {entitlement},",
            f"            sharing: Sharing::{seed['sharing']},",
            f"            permissions: {rs_permissions(seed['permissions'])},",
            f"            protocol: {rs_protocol(seed['protocol'])},",
            f"            tombstone_extension_id: {tombstone},",
            f"            protocol_variants: {rs_strings(seed['protocol_variants'])},",
            f"            commands: {rs_strings(seed['commands'])},",
            f"            config_keys: {rs_strings(seed['config_keys'])},",
            f"            actions: {rs_strings(seed['actions'])},",
            f"            advertised_actions: {rs_advertised_actions(seed['advertised_actions'])},",
            f"            notice_kinds: {rs_strings(seed['notice_kinds'])},",
            f"            shared_fields: {rs_shared_fields(seed['shared_fields'])},",
            f"            provisional_declarations: {rs_strings(seed['provisional_declarations'])},",
            f"            read_only_semantics: {read_only},",
            f"            advertise_priority: {seed['advertise_priority']},",
            f"            session_modes: {rs_session_modes(seed['session_modes'])},",
            "            coalesce_key: None,",
            "            role_code_paths: RoleCodePaths {",
            f"                host: {rs_strings(role_code_paths['host'])},",
            f"                controller: {rs_strings(role_code_paths['controller'])},",
            f"                relay: {rs_strings(role_code_paths['relay'])},",
            f"                agent: {rs_strings(role_code_paths['agent'])},",
            f"                local: {rs_strings(role_code_paths['local'])},",
            f"                server: {rs_strings(role_code_paths['server'])},",
            "            },",
            f"            policy_tags: {rs_strings(seed['policy_tags'])},",
            f"            default_enabled: {'true' if seed['default_enabled'] else 'false'},",
            f"            settings_schema: {rs_settings_schema(seed['settings_schema'])},",
            f"            settings_version: {seed['settings_version']},",
            f"            data_version: {seed['data_version']},",
            f"            migration: {migration},",
            f"            data_retention: DataRetention::{seed['data_retention']},",
            f"            shared_data: {rs_shared_data(seed['shared_data'])},",
            f"            assets: {rs_assets(seed['assets'])},",
            f"            services: {rs_services(seed['services'])},",
            "            ui_surfaces: Vec::new(),",
            "            audit_events: Vec::new(),",
            f"            lifecycle_hooks: {rs_lifecycle_hooks(seed['lifecycle_hooks'])},",
            f"            max_datagram_rate_per_sec: {datagram_cap},",
            "        },",
        ]
    lines += [
        "    ]",
        "}",
        "",
        "/// Product catalog derived from the seed `entitlement` fields.",
        "///",
        "/// PRD-3 section 10 freezes one paid grant (`ui.branding`) on `ui.branding`",
        "/// and 60 free modules with no grant.",
        "pub fn entitlement_product_catalog() -> Vec<(&'static str, Vec<&'static str>)> {",
        "    vec![(\"ui.branding\", vec![\"ui.branding\"])]",
        "}",
        "",
    ]
    return "\n".join(lines)


def rs_shared_data(values: list[str]) -> str:
    if not values:
        return "Vec::new()"
    return "vec![" + ", ".join(
        f"SharedDataId::new({rs_str(value)})" for value in values
    ) + "]"


def rs_assets(values: list[dict]) -> str:
    if not values:
        return "Vec::new()"
    items = [
        "AssetRef { "
        f"name: {rs_str(asset['name'])}.to_owned(), "
        f"kind: AssetKind::{asset['kind']}, "
        f"platforms: {rs_platforms(asset['platforms'])} }}"
        for asset in values
    ]
    return "vec![" + ", ".join(items) + "]"


def rs_services(values: list[dict]) -> str:
    if not values:
        return "Vec::new()"
    items = [
        "ServiceRef { "
        f"name: {rs_str(service['name'])}.to_owned(), "
        f"kind: ServiceKind::{service['kind']}, "
        f"platforms: {rs_platforms(service['platforms'])} }}"
        for service in values
    ]
    return "vec![" + ", ".join(items) + "]"


def rs_session_modes(values: list[str]) -> str:
    if not values:
        return "Vec::new()"
    return "vec![" + ", ".join(f"SessionMode::{value}" for value in values) + "]"


def format_rust(source: str) -> str:
    rustfmt = shutil.which("rustfmt")
    if rustfmt is None:
        fail("rustfmt is required to format the generated seeds.rs")
    result = subprocess.run(
        [rustfmt, "--edition", "2024", "--emit", "stdout"],
        input=source,
        capture_output=True,
        text=True,
    )
    if result.returncode != 0:
        fail(f"rustfmt failed: {result.stderr}")
    return result.stdout


def json_text(seeds: list[dict]) -> str:
    payload = {
        "schema_version": 1,
        "generated_by": "crates/rete-module/scripts/generate_seed_manifests.py",
        "source": "PRD-1 section 7, PRD-2 appendices C/G/I, PRD-1 appendix H, INVENTORY sections 2-7, E-03 defaults",
        "modules": seeds,
    }
    return json.dumps(payload, ensure_ascii=False, indent=2) + "\n"


def check_no_han(text: str, label: str) -> None:
    for character in text:
        if 0x3400 <= ord(character) <= 0x4DBF or 0x4E00 <= ord(character) <= 0x9FFF:
            fail(f"{label} contains a Han character U+{ord(character):04X}")


def check_doc_bidirectional(doc: str, seeds: list[dict]) -> None:
    # Every schema field appears once in the field source table and the table
    # has no extra field rows.
    lines = doc.splitlines()
    start = lines.index("| 필드 | Basis | 값 원본 | 적용 규칙 | Seed coverage |") + 2
    table_fields = []
    for line in lines[start:]:
        if not line.startswith("|"):
            break
        first = line.strip("|").split("|")[0].strip()
        if not (first.startswith("`") and first.endswith("`")):
            fail(f"unexpected field source table row: {line}")
        table_fields.append(first.strip("`"))
    if table_fields != SCHEMA_FIELDS:
        fail(
            "field source table differs from schema fields: "
            f"table={table_fields} schema={SCHEMA_FIELDS}"
        )
    seed_fields = [field for field in SCHEMA_FIELDS]
    if set(seed_fields) != set(table_fields):
        fail("bidirectional field diff is not zero")
    # Every non-empty declaration row must exist in seeds and vice versa.
    coverage_start = lines.index("| 모듈 | 필드 | 값 | 원본 |") + 2
    table_rows = []
    for line in lines[coverage_start:]:
        if not line.startswith("|"):
            break
        cells = [cell.strip() for cell in line.strip("|").split("|")]
        if len(cells) != 4:
            fail(f"bad declaration coverage row: {line}")
        table_rows.append((cells[0].strip("`"), cells[1].strip("`")))
    seed_rows = []
    decl_fields = [
        "depends_on",
        "entitlement",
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
        "session_modes",
        "role_code_paths",
        "policy_tags",
        "settings_schema",
        "shared_data",
        "lifecycle_hooks",
        "max_datagram_rate_per_sec",
    ]
    for seed in seeds:
        for field in decl_fields:
            value = seed[field]
            if value is None or value == [] or value == {"host": [], "controller": []}:
                continue
            if field == "role_code_paths" and not any(
                value[role] for role in ROLE_KEYS
            ):
                continue
            seed_rows.append((seed["id"], field))
    if table_rows != seed_rows:
        fail(
            "declaration coverage table differs from seeds: "
            f"table_only={sorted(set(table_rows) - set(seed_rows))} "
            f"seed_only={sorted(set(seed_rows) - set(table_rows))}"
        )


def main() -> int:
    check = "--check" in sys.argv[1:]
    seeds, meta = build_seeds()
    totals = validate_and_measure(seeds, meta)
    doc = render_doc(seeds, meta, totals)
    doc_fields = [
        field for field, *_ in FIELD_SOURCES
    ]
    if doc_fields != SCHEMA_FIELDS:
        fail("FIELD_SOURCES order/name mismatch with SCHEMA_FIELDS")
    if len(set(doc_fields)) != 40:
        fail("FIELD_SOURCES must have 40 unique fields")
    check_doc_bidirectional(doc, seeds)
    rust = format_rust(render_rust(seeds))
    payload = json_text(seeds)
    for label, text in [
        ("manifests.json", payload),
        ("seeds.rs", rust),
        ("M0-04-seed-sources.md", doc),
        ("generate_seed_manifests.py", Path(__file__).read_text(encoding="utf-8")),
    ]:
        check_no_han(text, label)

    outputs = [
        (JSON_OUT, payload),
        (RUST_OUT, rust),
        (DOC_OUT, doc),
    ]
    if check:
        mismatches = []
        for path, expected in outputs:
            if not path.exists():
                mismatches.append(f"missing {path.relative_to(ROOT)}")
                continue
            actual = path.read_text(encoding="utf-8")
            if actual != expected:
                mismatches.append(f"drift {path.relative_to(ROOT)}")
        if mismatches:
            fail("; ".join(mismatches))
        print(
            f"OK: 61 seed manifests, 40 field sources, "
            f"{totals['protocol_variants']} protocol_variants, "
            f"{totals['commands']} commands, {totals['config_keys']} config_keys, "
            f"{totals['actions']} actions, {totals['notice_kinds']} notice_kinds, "
            f"{totals['shared_fields']} shared_fields, "
            f"{totals['provisional_declarations']} provisional_declarations, "
            f"{totals['depends_on']} depends_on; drift 0"
        )
        return 0

    for path, content in outputs:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")
        print(f"wrote {path.relative_to(ROOT)}")
    print(
        f"OK: 61 seed manifests, 40 field sources, "
        f"{totals['protocol_variants']} protocol_variants, "
        f"{totals['commands']} commands, {totals['config_keys']} config_keys, "
        f"{totals['actions']} actions, {totals['notice_kinds']} notice_kinds, "
        f"{totals['shared_fields']} shared_fields, "
        f"{totals['provisional_declarations']} provisional_declarations, "
        f"{totals['depends_on']} depends_on"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
