#!/usr/bin/env python3
"""Export the PRD-302 RND seed catalog as UTF-8 JSON."""

import argparse
import hashlib
import json
import sys

if __name__ == "__main__":
    sys.dont_write_bytecode = True

from check_proposed_candidates import validate_proposed
from generate_ux_candidates import SEEDS, read_inventory


PARENT_ID = "core.identity"
PARENT_SHA256 = "ddab0df002638154b20b935ae49857f905d923448ecda827acda35376c400764"


def render(inventory, ux, catalog, proposed) -> bytes:
    validate_proposed(inventory, ux, catalog, proposed)

    parent = next(module for module in inventory["modules"] if module["id"] == PARENT_ID)
    canonical_parent = json.dumps(
        parent, sort_keys=True, ensure_ascii=False, separators=(",", ":")
    ).encode("utf-8")
    if hashlib.sha256(canonical_parent).hexdigest() != PARENT_SHA256:
        raise ValueError(f"{PARENT_ID} differs from the pinned PRD-302 parent")

    candidates = {
        row["github"]: row for source in (ux, proposed) for row in source["candidates"]
    }
    entries = []
    for entry in catalog["entries"]:
        issue = entry["github"]
        status = entry["status"]
        if status == "existing-parent":
            tier, module = "inherited", parent
            extension_id = None
        else:
            candidate = candidates[issue]
            tier, module = candidate["tier"], candidate["module"]
            protocol = module["protocol"]
            extension_id = protocol["extension_id"] if protocol is not None else None
        entries.append({
            "github": issue,
            "status": status,
            "tier": tier,
            "extension_id": extension_id,
            "module": module,
        })

    payload = {"schema_version": 1, "entries": entries}
    return (json.dumps(payload, indent=2, ensure_ascii=False) + "\n").encode("utf-8")


def main():
    parser = argparse.ArgumentParser(description=__doc__, add_help=False)
    parser.parse_args()
    try:
        payload = render(
            read_inventory(SEEDS / "manifests.json"),
            read_inventory(SEEDS / "ux-candidates.json"),
            read_inventory(SEEDS / "rnd-catalog.json"),
            read_inventory(SEEDS / "proposed-candidates.json"),
        )
    except (OSError, ValueError) as error:
        print(error, file=sys.stderr)
        return 1
    sys.stdout.buffer.write(payload)
    return 0


if __name__ == "__main__":
    sys.exit(main())
