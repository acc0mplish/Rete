#!/usr/bin/env python3
"""Generate the PRD-47 candidate catalog alongside the frozen seed inventory."""

import argparse
import json
import re
import sys
from pathlib import Path

SEEDS = Path(__file__).resolve().parents[1] / "seeds"
FROZEN_COUNT = 61
DESKTOP = ("Windows", "Macos", "Linux")
WEB = ("Web",)
ROLE_KEYS = ("host", "controller", "relay", "agent", "local", "server")
PLATFORMS = {*DESKTOP, *WEB, "Android", "Ios", "Server"}
CANDIDATES = (
    (126, "ui.palette"),
    (127, "ui.profiles"),
    (128, "ui.resume"),
    (129, "ui.drop"),
    (130, "ui.capture"),
    (131, "ui.cursor"),
    (132, "ui.text-send"),
    (133, "ui.keys"),
    (134, "ui.minimap"),
    (135, "ui.tabs"),
    (136, "ui.view-filter"),
    (138, "ui.keystroke"),
    (139, "ui.history"),
    (140, "ui.toolbar"),
    (141, "ui.app-lock"),
    (142, "ui.backup"),
    (143, "ui.home"),
    (144, "ui.modifier"),
    (145, "ui.workspace"),
    (146, "ui.snippets"),
)
LOCAL_DEPENDENCIES = (("core.ui-shell", DESKTOP), ("console.web", WEB))


def dependency(module_id, platforms):
    return {
        "module": module_id,
        "for_role": "Local",
        "target_role": "Local",
        "build_when": {"platforms": list(platforms), "roles": [], "for_role": "Local"},
        "runtime_when": None,
    }


def candidate_module(module_id):
    # Pin the frozen schema explicitly so inventory drift needs a deliberate update.
    return {
        "schema_version": 1,
        "id": module_id,
        "version": "0.1.0",
        "kind": "Optional",
        "depends_on": [dependency(*target) for target in LOCAL_DEPENDENCIES],
        "conflicts_with": [],
        "platforms": {role: list(DESKTOP + WEB) if role == "local" else [] for role in ROLE_KEYS},
        "roles": ["Local"],
        "entitlement": None,
        "sharing": "Shared",
        "permissions": [],
        "protocol": None,
        "tombstone_extension_id": None,
        "protocol_variants": [],
        "commands": [],
        "config_keys": [],
        "actions": [],
        "advertised_actions": {"host": [], "controller": []},
        "notice_kinds": [],
        "shared_fields": [],
        "provisional_declarations": [],
        "read_only_semantics": None,
        "advertise_priority": 0,
        "session_modes": [],
        "coalesce_key": None,
        "role_code_paths": {role: [] for role in ROLE_KEYS},
        "policy_tags": [],
        "default_enabled": False,
        "settings_schema": None,
        "settings_version": 0,
        "data_version": 0,
        "migration": None,
        "data_retention": "KeepOnDisable",
        "shared_data": [],
        "assets": [],
        "services": [],
        "ui_surfaces": [],
        "audit_events": [],
        "lifecycle_hooks": [],
        "max_datagram_rate_per_sec": None,
    }


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"duplicate JSON key: {key}")
        result[key] = value
    return result


def reject_constant(value):
    raise ValueError(f"invalid JSON constant: {value}")


def read_inventory(path):
    return json.loads(
        path.read_text(encoding="utf-8"),
        object_pairs_hook=unique_object,
        parse_constant=reject_constant,
    )


def has_keys(value, keys):
    return isinstance(value, dict) and value.keys() == set(keys)


def is_schema_v1(value):
    return type(value) is int and value == 1


def is_unique_list(values, allowed):
    return (
        isinstance(values, list)
        and all(isinstance(value, str) and value in allowed for value in values)
        and len(set(values)) == len(values)
    )


def validate_inventory(inventory):
    if (
        not has_keys(inventory, ("schema_version", "generated_by", "source", "modules"))
        or not is_schema_v1(inventory["schema_version"])
        or not all(isinstance(inventory[key], str) and inventory[key] for key in ("generated_by", "source"))
    ):
        raise ValueError("invalid frozen inventory envelope")
    modules = inventory["modules"]
    if not isinstance(modules, list) or len(modules) != FROZEN_COUNT:
        raise ValueError(f"expected {FROZEN_COUNT} frozen modules")

    fields = candidate_module("").keys()
    dependency_fields = dependency("", ()).keys()
    frozen = {}
    for module in modules:
        if not has_keys(module, fields) or not is_schema_v1(module["schema_version"]):
            raise ValueError("frozen module schema differs from the pinned seed fields")
        module_id = module["id"]
        if not isinstance(module_id, str) or not re.fullmatch(r"[a-z][a-z0-9_.-]*", module_id):
            raise ValueError(f"invalid frozen module ID: {module_id!r}")
        if module_id in frozen:
            raise ValueError(f"duplicate frozen module ID: {module_id}")
        for field, keys in (
            ("platforms", ROLE_KEYS),
            ("role_code_paths", ROLE_KEYS),
            ("advertised_actions", ("host", "controller")),
        ):
            if not has_keys(module[field], keys):
                raise ValueError(f"{module_id}: invalid {field} fields")
        if not is_unique_list(module["roles"], {role.title() for role in ROLE_KEYS}):
            raise ValueError(f"{module_id}: invalid roles")
        if not all(is_unique_list(values, PLATFORMS) for values in module["platforms"].values()):
            raise ValueError(f"{module_id}: invalid platforms")
        dependencies = module["depends_on"]
        if not isinstance(dependencies, list) or not all(
            has_keys(dep, dependency_fields)
            and has_keys(dep["build_when"], ("platforms", "roles", "for_role"))
            for dep in dependencies
        ):
            raise ValueError(f"{module_id}: invalid dependency fields")
        frozen[module_id] = module

    for module_id, platforms in LOCAL_DEPENDENCIES:
        if module_id not in frozen:
            raise ValueError(f"missing Local dependency: {module_id}")
        target = frozen[module_id]
        if "Local" not in target["roles"] or not set(platforms) <= set(target["platforms"]["local"]):
            raise ValueError(f"{module_id}: Local dependency does not support {', '.join(platforms)}")
    return frozen


def render(inventory):
    frozen = validate_inventory(inventory)
    issues, module_ids = zip(*CANDIDATES)
    if len(set(issues)) != len(issues) or len(set(module_ids)) != len(module_ids):
        raise ValueError("duplicate candidate issue or module ID")
    candidates = []
    for issue, module_id in CANDIDATES:
        if module_id in frozen:
            raise ValueError(f"candidate ID already in frozen inventory: {module_id}")
        candidates.append({
            "status": "candidate",
            "tier": "free",
            "github": issue,
            "module": candidate_module(module_id),
        })
    payload = {
        "schema_version": 1,
        "generated_by": "crates/rete-module/scripts/generate_ux_candidates.py",
        "source": "docs/prd/PRD-47-ux-seeds.md",
        "candidates": candidates,
    }
    return (json.dumps(payload, ensure_ascii=False, indent=2) + "\n").encode("utf-8")


def check_output(path, expected):
    if path.read_bytes() != expected:
        raise ValueError(f"{path.name} differs from the canonical candidate catalog")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="verify without writing files")
    args = parser.parse_args()
    try:
        expected = render(read_inventory(SEEDS / "manifests.json"))
        output = SEEDS / "ux-candidates.json"
        if args.check:
            check_output(output, expected)
        else:
            output.write_bytes(expected)
    except (OSError, ValueError) as error:
        print(error, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
