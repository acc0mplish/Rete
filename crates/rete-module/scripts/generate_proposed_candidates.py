#!/usr/bin/env python3
"""Generate the PRD-251 proposed module seeds."""

import argparse
import json
import sys

if __name__ == "__main__":
    sys.dont_write_bytecode = True

from check_catalog_coverage import EXPECTED_PROPOSED, validate_catalog
from generate_ux_candidates import (
    DESKTOP,
    ROLE_KEYS,
    SEEDS,
    candidate_module,
    check_output,
    read_inventory,
    validate_inventory,
)
from rnd_protocols import candidate_protocols

ROLES = {
    "codec.color": ("Host", "Controller"),
    "input.pen": ("Host", "Controller"),
    "session.collab": ("Host", "Controller", "Server"),
    "devices.printer": ("Host", "Controller"),
    "usb.passthrough": ("Host", "Controller"),
    "ui.ocr": ("Local",),
    "session.chat": ("Host", "Controller"),
    "console.terminal": ("Controller",),
    "ops.inventory": ("Agent", "Server"),
    "ops.patch": ("Agent", "Server"),
    "session.watermark": ("Host",),
}
DEPENDENCIES = {
    "Host": "core.host",
    "Controller": "core.controller",
    "Local": "core.ui-shell",
    "Agent": "core.host",
    "Server": "core.proto",
}
PLATFORM_OVERRIDES = {("input.pen", "Host"): ("Windows", "Linux")}


def render(inventory, ux, catalog) -> bytes:
    frozen = validate_inventory(inventory)
    validate_catalog(inventory, ux, catalog)
    protocols = candidate_protocols(inventory)
    candidates = []
    for issue, module_id in EXPECTED_PROPOSED:
        module = candidate_module(module_id)
        module["protocol"] = protocols.get(module_id)
        module["roles"] = list(ROLES[module_id])
        module["platforms"] = {role: [] for role in ROLE_KEYS}
        module["depends_on"] = []
        for role in module["roles"]:
            role_key = role.lower()
            default_platforms = ("Server",) if role == "Server" else DESKTOP
            platforms = PLATFORM_OVERRIDES.get((module_id, role), default_platforms)
            target_id = DEPENDENCIES[role]
            target = frozen.get(target_id)
            if (
                target is None
                or role not in target["roles"]
                or not set(platforms) <= set(target["platforms"][role_key])
            ):
                raise ValueError(
                    f"{module_id}: dependency {target_id} must support {role} "
                    f"on {', '.join(platforms)}"
                )
            module["platforms"][role_key] = list(platforms)
            module["depends_on"].append({
                "module": target_id,
                "for_role": role,
                "target_role": role,
                "build_when": {"platforms": list(platforms), "roles": [], "for_role": role},
                "runtime_when": None,
            })
        candidates.append({
            "status": "candidate",
            "tier": "free",
            "github": issue,
            "module": module,
        })

    payload = {
        "schema_version": 1,
        "generated_by": "crates/rete-module/scripts/generate_proposed_candidates.py",
        "source": "docs/prd/PRD-251-proposed-seeds.md",
        "candidates": candidates,
    }
    return (json.dumps(payload, ensure_ascii=False, indent=2) + "\n").encode("utf-8")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="verify without writing files")
    args = parser.parse_args()
    try:
        expected = render(
            read_inventory(SEEDS / "manifests.json"),
            read_inventory(SEEDS / "ux-candidates.json"),
            read_inventory(SEEDS / "rnd-catalog.json"),
        )
        output = SEEDS / "proposed-candidates.json"
        if args.check:
            check_output(output, expected)
            print("Proposed seed drift 0")
        else:
            output.write_bytes(expected)
    except (OSError, ValueError) as error:
        print(error, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
