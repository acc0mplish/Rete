#!/usr/bin/env python3
"""Validate the PRD-182 catalog against the frozen inventory and free UX seeds."""

import argparse
import json
import sys

if __name__ == "__main__":
    sys.dont_write_bytecode = True

import generate_ux_candidates
from check_advertisement_budget import validate_budget


EXPECTED_UX = (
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
EXPECTED_PROPOSED = (
    (102, "codec.color"),
    (104, "input.pen"),
    (105, "session.collab"),
    (108, "devices.printer"),
    (109, "usb.passthrough"),
    (110, "ui.ocr"),
    (112, "session.chat"),
    (113, "console.terminal"),
    (116, "ops.inventory"),
    (117, "ops.patch"),
    (118, "session.watermark"),
)
EXPECTED_PARENTS = ((115, "core.identity"), (147, "core.identity"))


def validate_ux_contract(ux):
    desktop = ["Windows", "Macos", "Linux"]
    web = ["Web"]
    empty_roles = {
        role: [] for role in ("host", "controller", "relay", "agent", "local", "server")
    }
    # Keep the inert declaration independent of the generator and reject new fields.
    module_contract = {
        **dict.fromkeys(
            "conflicts_with permissions protocol_variants commands config_keys actions "
            "notice_kinds shared_fields provisional_declarations session_modes policy_tags "
            "shared_data assets services ui_surfaces audit_events lifecycle_hooks".split(),
            [],
        ),
        **dict.fromkeys(
            "entitlement protocol tombstone_extension_id read_only_semantics coalesce_key "
            "settings_schema migration max_datagram_rate_per_sec".split(),
        ),
        "schema_version": 1,
        "version": "0.1.0",
        "kind": "Optional",
        "depends_on": [
            {
                "module": target,
                "for_role": "Local",
                "target_role": "Local",
                "build_when": {"platforms": platforms, "roles": [], "for_role": "Local"},
                "runtime_when": None,
            }
            for target, platforms in (("core.ui-shell", desktop), ("console.web", web))
        ],
        "platforms": {**empty_roles, "local": desktop + web},
        "roles": ["Local"],
        "sharing": "Shared",
        "advertised_actions": {"host": [], "controller": []},
        "advertise_priority": 0,
        "role_code_paths": empty_roles,
        "default_enabled": False,
        "settings_version": 0,
        "data_version": 0,
        "data_retention": "KeepOnDisable",
    }
    for row, (issue, module_id) in zip(ux["candidates"], EXPECTED_UX):
        expected = {
            "github": issue,
            "status": "candidate",
            "tier": "free",
            "module": {**module_contract, "id": module_id},
        }
        if not same_json(row, expected):
            raise ValueError(f"#{issue}: {module_id} differs from the free local UX contract")


def same_json(actual, expected):
    if type(actual) is not type(expected):
        return False
    if isinstance(expected, dict):
        return actual.keys() == expected.keys() and all(
            same_json(actual[key], value) for key, value in expected.items()
        )
    if isinstance(expected, list):
        return len(actual) == len(expected) and all(
            same_json(item, reference) for item, reference in zip(actual, expected)
        )
    return actual == expected


def validate_catalog(inventory, ux, catalog):
    validate_budget(inventory)
    rendered_ux = json.loads(generate_ux_candidates.render(inventory))
    if not same_json(ux, rendered_ux):
        raise ValueError("ux-candidates.json differs from the generated UX catalog")

    expected_ux_pairs = [[issue, module_id] for issue, module_id in EXPECTED_UX]
    ux_pairs = [[row["github"], row["module"]["id"]] for row in ux["candidates"]]
    if not same_json(ux_pairs, expected_ux_pairs):
        raise ValueError("UX issue and module ID pairs differ from PRD-182")
    validate_ux_contract(ux)

    frozen_ids = {module["id"] for module in inventory["modules"]}
    entries = []
    for status, pairs in (
        ("ux-candidate", EXPECTED_UX),
        ("proposed", EXPECTED_PROPOSED),
        ("existing-parent", EXPECTED_PARENTS),
    ):
        for issue, module_id in pairs:
            if status == "existing-parent":
                if module_id not in frozen_ids:
                    raise ValueError(f"#{issue}: missing frozen parent {module_id}")
            elif module_id in frozen_ids:
                raise ValueError(f"#{issue}: {module_id} already exists in the frozen inventory")
            entries.append({"github": issue, "module": module_id, "status": status})

    entries.sort(key=lambda entry: entry["github"])
    if not same_json(catalog, {"schema_version": 1, "entries": entries}):
        raise ValueError("rnd-catalog.json differs from the expected PRD-182 entries")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.parse_args()
    seeds = generate_ux_candidates.SEEDS
    try:
        inventory = generate_ux_candidates.read_inventory(seeds / "manifests.json")
        ux = generate_ux_candidates.read_inventory(seeds / "ux-candidates.json")
        catalog = generate_ux_candidates.read_inventory(seeds / "rnd-catalog.json")
        validate_catalog(inventory, ux, catalog)
    except (OSError, ValueError) as error:
        print(error, file=sys.stderr)
        return 1
    print(
        "RND catalog OK: 33 issues, 20 free UX, 11 proposed, 2 existing-parent, "
        "18/21 advertised, 14 tombstones"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
