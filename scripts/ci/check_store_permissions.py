#!/usr/bin/env python3
"""Store permission comparison gate (M0-17/M0-19).

Compares the manifest-seed expected store permissions for every oracle cell
whose platforms include Android/iOS/macOS against the declarations in the
repository platform manifests (AndroidManifest.xml, ios/project.yml,
client/src-tauri/Info.base.plist merged with the cell profile's
Info.<profile>.plist; generated Info.plist is ignored). Gate-strength cells
block; deferred cells are reported as warnings only. The M2 gate expands the
blocking cells to include controller/agent macOS and the six test builds.

Usage:
  python3 scripts/ci/check_store_permissions.py [--root PATH]
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[2])
    args = parser.parse_args(argv)
    repo = args.root.resolve()
    script_dir = repo / "crates" / "rete-module" / "scripts"
    if str(script_dir) not in sys.path:
        sys.path.insert(0, str(script_dir))
    try:
        import m0_17_harness as harness  # noqa: E402
    except Exception as exc:  # noqa: BLE001
        print(f"FAIL: cannot import M0-17 harness: {exc}", file=sys.stderr)
        return 1

    try:
        oracle = harness.load_oracle(repo / "crates/rete-module/seeds/profile_matrix.json")
        manifests = harness.load_manifests(repo / "crates/rete-module/seeds/manifests.json")
    except Exception as exc:  # noqa: BLE001
        print(f"FAIL: cannot load profile oracle/manifests: {exc}", file=sys.stderr)
        return 1

    blocking_failures: list[str] = []
    warnings: list[str] = []
    checked = 0
    for cell in oracle["cells"]:
        if not (set(cell["platforms"]) & harness.STORE_PLATFORMS):
            continue
        checked += 1
        expected = harness.expected_store_permissions(cell, manifests)
        actual = harness.parse_repo_store_permissions(
            repo, cell["platforms"], cell.get("profile")
        )
        actual = actual or {}
        missing = sorted(set(expected) - set(actual))
        extra = sorted(set(actual) - set(expected))
        if not missing and not extra:
            print(f"PASS {cell['id']} ({cell['strength']}): {sorted(expected)}")
            continue
        detail = (
            f"{cell['id']} ({cell['strength']}): expected={sorted(expected)} "
            f"actual={sorted(actual)} missing={missing} extra={extra}"
        )
        if cell["strength"] == "gate":
            blocking_failures.append(detail)
            print(f"FAIL {detail}")
        else:
            warnings.append(detail)
            print(f"WARN {detail}")

    if blocking_failures:
        print(
            f"FAIL: store permissions mismatch on {len(blocking_failures)} gate cell(s)",
            file=sys.stderr,
        )
        for failure in blocking_failures:
            print(f"  {failure}", file=sys.stderr)
        return 1
    print(
        f"OK: store permissions match manifest seeds for gate cells "
        f"({checked} store-platform cells checked, {len(warnings)} deferred warning(s))"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
