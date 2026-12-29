#!/usr/bin/env python3
"""Export the unresolved RND seed tier decisions as UTF-8 JSON."""

import argparse
import json
import sys

if __name__ == "__main__":
    sys.dont_write_bytecode = True

from export_rnd_seeds import SEEDS, read_inventory, render


def pending() -> dict:
    entries = json.loads(render(
        read_inventory(SEEDS / "manifests.json"),
        read_inventory(SEEDS / "ux-candidates.json"),
        read_inventory(SEEDS / "rnd-catalog.json"),
        read_inventory(SEEDS / "proposed-candidates.json"),
    ))["entries"]

    rows = []
    for entry in entries:
        if entry["status"] == "proposed" and entry["tier"] == "unassigned":
            module = entry["module"]
            rows.append({
                "github": entry["github"],
                "module": module["id"],
                "roles": module["roles"],
                "platforms": module["platforms"],
            })
    rows.sort(key=lambda row: row["github"])
    return {"schema_version": 1, "catalog_count": len(entries), "pending": rows}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, add_help=False)
    parser.parse_args()
    try:
        payload = (json.dumps(pending(), ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    except (OSError, ValueError) as error:
        print(error, file=sys.stderr)
        return 1
    sys.stdout.buffer.write(payload)
    return 0


if __name__ == "__main__":
    sys.exit(main())
