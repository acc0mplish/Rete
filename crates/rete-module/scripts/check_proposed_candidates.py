#!/usr/bin/env python3
"""Validate the PRD-251 proposed seed contract without writing files."""

import argparse
import sys

if __name__ == "__main__":
    sys.dont_write_bytecode = True

from check_catalog_coverage import EXPECTED_PROPOSED, same_json, validate_catalog
from generate_ux_candidates import SEEDS, read_inventory
from rnd_protocols import candidate_protocols


ROLE_KEYS = ("host", "controller", "relay", "agent", "local", "server")
DESKTOP = ("Windows", "Macos", "Linux")
DEPENDENCY_TARGETS = {
    "Host": "core.host",
    "Controller": "core.controller",
    "Local": "core.ui-shell",
    "Agent": "core.host",
    "Server": "core.proto",
}
CANDIDATE_ROLES = {
    102: ("Host", "Controller"),
    104: ("Host", "Controller"),
    105: ("Host", "Controller", "Server"),
    108: ("Host", "Controller"),
    109: ("Host", "Controller"),
    110: ("Local",),
    112: ("Host", "Controller"),
    113: ("Controller",),
    116: ("Agent", "Server"),
    117: ("Agent", "Server"),
    118: ("Host",),
}


def expected_candidate(issue, module_id, frozen, protocol):
    roles = CANDIDATE_ROLES[issue]
    platforms = {role: [] for role in ROLE_KEYS}
    dependencies = []
    for role in roles:
        role_key = role.lower()
        supported = ["Server"] if role == "Server" else list(DESKTOP)
        if issue == 104 and role == "Host":
            supported = ["Windows", "Linux"]
        platforms[role_key] = supported

        target_id = DEPENDENCY_TARGETS[role]
        target = frozen.get(target_id)
        if (
            target is None
            or role not in target["roles"]
            or not set(supported).issubset(target["platforms"][role_key])
        ):
            raise ValueError(f"#{issue}: {target_id} must support {role} on {', '.join(supported)}")
        dependencies.append({
            "module": target_id,
            "for_role": role,
            "target_role": role,
            "build_when": {"platforms": supported, "roles": [], "for_role": role},
            "runtime_when": None,
        })

    return {
        "status": "candidate",
        "tier": "free",
        "github": issue,
        "module": {
            **dict.fromkeys(
                "conflicts_with permissions protocol_variants commands config_keys actions "
                "notice_kinds shared_fields provisional_declarations session_modes policy_tags "
                "shared_data assets services ui_surfaces audit_events lifecycle_hooks".split(),
                [],
            ),
            **dict.fromkeys(
                "entitlement tombstone_extension_id read_only_semantics coalesce_key "
                "settings_schema migration max_datagram_rate_per_sec".split(),
            ),
            "schema_version": 1,
            "id": module_id,
            "version": "0.1.0",
            "kind": "Optional",
            "roles": list(roles),
            "platforms": platforms,
            "depends_on": dependencies,
            "sharing": "Shared",
            "protocol": protocol,
            "advertised_actions": {"host": [], "controller": []},
            "advertise_priority": 0,
            "role_code_paths": {role: [] for role in ROLE_KEYS},
            "default_enabled": False,
            "settings_version": 0,
            "data_version": 0,
            "data_retention": "KeepOnDisable",
        },
    }


def validate_proposed(inventory, ux, catalog, proposed):
    validate_catalog(inventory, ux, catalog)
    protocols = candidate_protocols(inventory)
    if not isinstance(proposed, dict) or not same_json(
        {key: value for key, value in proposed.items() if key != "candidates"},
        {
            "schema_version": 1,
            "generated_by": "crates/rete-module/scripts/generate_proposed_candidates.py",
            "source": "docs/prd/PRD-251-proposed-seeds.md",
        },
    ):
        raise ValueError("proposed-candidates.json differs from the PRD-251 envelope")

    candidates = proposed.get("candidates")
    if not isinstance(candidates, list) or len(candidates) != len(EXPECTED_PROPOSED):
        raise ValueError(f"expected {len(EXPECTED_PROPOSED)} proposed candidates")
    frozen = {module["id"]: module for module in inventory["modules"]}
    for row, (issue, module_id) in zip(candidates, EXPECTED_PROPOSED):
        if not same_json(row, expected_candidate(issue, module_id, frozen, protocols.get(module_id))):
            raise ValueError(f"#{issue}: {module_id} differs from the PRD-251 candidate contract")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.parse_args()
    try:
        validate_proposed(
            read_inventory(SEEDS / "manifests.json"),
            read_inventory(SEEDS / "ux-candidates.json"),
            read_inventory(SEEDS / "rnd-catalog.json"),
            read_inventory(SEEDS / "proposed-candidates.json"),
        )
    except (OSError, ValueError) as error:
        print(error, file=sys.stderr)
        return 1
    print("Proposed seeds OK: 11 candidates, 0 advertised, 0 tombstones")
    return 0


if __name__ == "__main__":
    sys.exit(main())
