#!/usr/bin/env python3
"""M0-19 profile build matrix orchestration and contract validation.

Modes:
  --validate-contract   fast CI gate: validates the frozen 19-cell oracle,
                        M0-20 pilot targets, OS runner split, and build
                        feature definitions without running builds.
  --github-matrix       emit the GitHub Actions matrix JSON for the 19 cells
                        from the frozen runner split table.
  --final               run the M0-17 harness against all collected cell
                        artifact bundles and enforce gate-strength cells
                        (final 19-cell execution for M0-19 / M0-21 evidence).
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import subprocess
import sys
import tomllib
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
DEFAULT_ROOT = SCRIPT_DIR.parents[1]


def load_harness(root: Path):
    harness_path = root / "crates" / "rete-module" / "scripts" / "m0_17_harness.py"
    spec = importlib.util.spec_from_file_location(f"m0_17_harness_{abs(hash(str(root)))}", harness_path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"cannot load harness from {harness_path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def load_json(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def cargo_features(path: Path, package_section: bool = True) -> set[str]:
    data = tomllib.loads(path.read_text(encoding="utf-8"))
    if package_section:
        features = data.get("features")
        if isinstance(features, dict):
            return set(features)
    return set()


def validate_contract(root: Path) -> tuple[list[str], dict]:
    problems: list[str] = []
    oracle_path = root / "crates/rete-module/seeds/profile_matrix.json"
    manifest_path = root / "crates/rete-module/seeds/manifests.json"
    runner_path = root / "scripts/ci/runner_split.json"
    pilot_path = root / "client/src/modules/pilot-targets.json"

    for path in (oracle_path, manifest_path, runner_path, pilot_path):
        if not path.exists():
            problems.append(f"missing required file: {path.relative_to(root)}")
    if problems:
        return problems, {}

    oracle = load_json(oracle_path)
    split = load_json(runner_path)
    pilot = load_json(pilot_path)
    harness = load_harness(root)
    manifests = harness.load_manifests(manifest_path)

    if oracle.get("counts") != {
        "cells": 19,
        "build_cells": 15,
        "seed_calc_cells": 4,
        "gate_strength_cells": 12,
        "deferred_cells": 7,
    }:
        problems.append(f"oracle counts changed: {oracle.get('counts')}")
    if oracle.get("stage") != "M2":
        problems.append(f"oracle stage {oracle.get('stage')!r} != 'M2'")
    if not oracle.get("gate_policy"):
        problems.append("oracle gate_policy is missing")
    cells = oracle.get("cells", [])
    if len(cells) != 19:
        problems.append(f"oracle cell count {len(cells)} != 19")
    ids = [cell.get("id") for cell in cells]
    if len(set(ids)) != len(ids):
        problems.append("oracle cell ids are not unique")

    gate_ids = {cell["id"] for cell in cells if cell.get("strength") == "gate"}
    if len(gate_ids) != 12:
        problems.append(f"gate-strength cell count {len(gate_ids)} != 12")
    expected_gate = {
        "controller-windows",
        "controller-macos",
        "controller-linux",
        "agent-windows",
        "agent-macos",
        "agent-linux",
        "test-no-terminal-windows",
        "test-no-terminal-macos",
        "test-no-terminal-linux",
        "test-no-mic-windows",
        "test-no-mic-macos",
        "test-no-mic-linux",
    }
    if gate_ids != expected_gate:
        problems.append(
            "M2 gate cell set differs: "
            f"missing={sorted(expected_gate - gate_ids)} extra={sorted(gate_ids - expected_gate)}"
        )
    for cell in cells:
        if cell.get("group") == "build" and cell.get("strength") == "gate":
            if cell.get("exclusion"):
                if not cell.get("excluded_units"):
                    problems.append(f"{cell['id']}: test gate cell has no excluded_units")
            elif cell.get("profile") not in {"controller", "agent"}:
                problems.append(f"{cell['id']}: non-test gate build cell must be controller or agent")
        if cell.get("profile") == "full" and cell.get("group") == "build" and not cell.get("exclusion") and cell.get("strength") != "deferred":
            problems.append(f"{cell['id']}: full build cell must stay deferred")
        if cell.get("group") == "seed_calc" and cell.get("strength") != "deferred":
            problems.append(f"{cell['id']}: seed_calc cell must stay deferred")

    if split.get("schema_version") != 1 or not split.get("frozen"):
        problems.append("runner_split.json must be schema_version 1 and frozen")
    runners = split.get("runners", {})
    split_cells = split.get("cells", {})
    if set(split_cells) != set(ids):
        problems.append(
            "runner split cell set differs from oracle: "
            f"missing={sorted(set(ids) - set(split_cells))} "
            f"extra={sorted(set(split_cells) - set(ids))}"
        )
    for cell_id, assignment in split_cells.items():
        runner = assignment.get("runner")
        if runner not in runners:
            problems.append(f"{cell_id}: unknown runner {runner}")
            continue
        cell = next((item for item in cells if item.get("id") == cell_id), None)
        if cell is not None:
            runner_platforms = set(runners[runner].get("platforms", []))
            if not set(cell.get("platforms", [])) <= runner_platforms:
                problems.append(
                    f"{cell_id}: platforms {cell['platforms']} not served by {runner} ({sorted(runner_platforms)})"
                )

    pilot_targets = pilot.get("test_builds", {})
    pilot_problems = harness.pilot_target_problems(oracle, pilot_targets, manifests)
    if pilot_problems:
        problems.extend(f"pilot target: {problem}" for problem in pilot_problems)

    # Build definitions must point at real Cargo feature names.
    feature_files = {
        "client/src-tauri": root / "client/src-tauri/Cargo.toml",
        "android/native": root / "android/native/Cargo.toml",
        "ios/native": root / "ios/native/Cargo.toml",
        "server": root / "server/Cargo.toml",
        "web": root / "web/Cargo.toml",
    }
    feature_cache: dict[str, set[str]] = {}
    for cell in cells:
        definition = cell.get("build_definition", {})
        workspace = definition.get("cargo_workspace")
        if workspace not in feature_files:
            problems.append(f"{cell['id']}: unknown cargo_workspace {workspace}")
            continue
        path = feature_files[workspace]
        if not path.exists():
            problems.append(f"{cell['id']}: missing {path.relative_to(root)}")
            continue
        if workspace not in feature_cache:
            feature_cache[workspace] = cargo_features(path)
        available = feature_cache[workspace]
        for feature in definition.get("features", []):
            if feature not in available:
                problems.append(f"{cell['id']}: feature {feature} missing from {workspace}/Cargo.toml")
    for feature, target in pilot_targets.items():
        workspace = target.get("cargo", {}).get("workspace", "client/src-tauri")
        path = feature_files.get(workspace)
        if path is None:
            problems.append(f"{feature}: unknown pilot workspace {workspace}")
            continue
        available = feature_cache.setdefault(workspace, cargo_features(path))
        for cargo_feature in target.get("cargo", {}).get("features", []):
            if cargo_feature not in available:
                problems.append(f"{feature}: pilot feature {cargo_feature} missing from {workspace}")
    link_features = cargo_features(root / "crates/rete-link/Cargo.toml")
    for feature in ("test-no-terminal", "test-no-mic"):
        if feature not in link_features:
            problems.append(f"crates/rete-link/Cargo.toml missing feature {feature}")

    return problems, {
        "cells": len(cells),
        "runner_assignments": len(split_cells),
        "runners": len(runners),
        "gate_cells": len(gate_ids),
        "deferred_cells": len(cells) - len(gate_ids),
        "oracle": oracle,
        "split": split,
        "pilot_targets": pilot_targets,
    }


def github_matrix(root: Path) -> dict:
    problems, info = validate_contract(root)
    if problems:
        raise RuntimeError("; ".join(problems))
    oracle = info["oracle"]
    split = info["split"]
    cells_by_id = {cell["id"]: cell for cell in oracle["cells"]}
    include = []
    for cell_id, assignment in split["cells"].items():
        cell = cells_by_id[cell_id]
        runner_info = split["runners"][assignment["runner"]]
        include.append({
            "cell": cell_id,
            "runner": assignment["runner"],
            "runner_os": runner_info["os"],
            "group": assignment.get("group", runner_info.get("group")),
            "profile": cell["profile"],
            "platforms": ",".join(cell["platforms"]),
            "platform_group": cell["group"],
            "strength": cell["strength"],
            "group_type": cell["group"],
            "exclusion": cell.get("exclusion") or "",
            "features": ",".join(cell.get("build_definition", {}).get("features", [])),
            "timeout_minutes": int(assignment.get("timeout_minutes", 60)),
        })
    return {"include": include}


def final_run(
    root: Path,
    artifacts_root: Path,
    out: Path,
    *,
    enforce_gate: bool,
    seed_freeze_verified: bool = False,
) -> dict:
    harness = load_harness(root)
    binding_results: dict[str, object] = {}
    if artifacts_root.exists():
        for result_file in sorted(artifacts_root.glob("*/result.json")):
            data = load_json(result_file)
            cell_id = data.get("cell_id")
            status = data.get("binding_compile_status")
            if cell_id and status:
                binding_results[cell_id] = status
    # Gate evidence is only emitted when the role_code_paths/seed-freeze gate
    # has been verified for this run. Otherwise the report stays explicitly
    # provisional_not_gate_evidence.
    report = harness.run_matrix(
        root,
        artifacts_root=artifacts_root if artifacts_root.exists() else None,
        enforce_gate=enforce_gate,
        store_repo=root,
        binding_compile_results=binding_results,
        provisional=not seed_freeze_verified,
    )
    if not seed_freeze_verified:
        report["gate_evidence"]["reason"] = (
            "seed freeze gate (role_code_paths filesystem existence) not verified in this run; "
            "report is provisional_not_gate_evidence"
        )
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(report, ensure_ascii=True, indent=1) + "\n", encoding="utf-8")
    summary = report["summary"]
    print(
        f"FINAL matrix: {summary['cells']} cells; pass={summary['pass']} fail={summary['fail']} "
        f"not_run={summary['not_run']} deferred_fail={summary['deferred_fail']}; "
        f"gate={summary['gate_pass']}/{summary['gate_cells']} pass, "
        f"gate_fail={summary['gate_fail']}, gate_not_run={summary['gate_not_run']}, "
        f"gate_status={summary['gate_status']}; evidence={report['evidence_status']}"
    )
    for cell in report["cells"]:
        print(
            f"  {cell['id']:28} {cell['strength']:8} {cell['verdict']:13} "
            + ",".join(f"{key}:{cell['criteria'][key]['status']}" for key in ("1", "2", "3", "4"))
        )
    if enforce_gate and not report.get("enforce_gate", {}).get("ok", False):
        print(f"FAIL: gate cells failed: {report['enforce_gate']['failures']}", file=sys.stderr)
    elif enforce_gate:
        print("OK: gate-strength profile matrix cells passed")
    return report


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=DEFAULT_ROOT)
    parser.add_argument("--validate-contract", action="store_true")
    parser.add_argument("--github-matrix", action="store_true")
    parser.add_argument("--final", action="store_true")
    parser.add_argument("--artifacts-root", type=Path, default=None)
    parser.add_argument("--out", type=Path, default=None)
    parser.add_argument("--enforce-gate", action="store_true")
    parser.add_argument(
        "--seed-freeze-verified",
        action="store_true",
        help="the gates job (including role-code-paths/seed freeze) passed for this run",
    )
    args = parser.parse_args(argv)
    root = args.root.resolve()

    if args.validate_contract:
        problems, info = validate_contract(root)
        if problems:
            print(f"FAIL: profile matrix contract ({len(problems)} problem(s))", file=sys.stderr)
            for problem in problems:
                print(f"  {problem}", file=sys.stderr)
            return 1
        print(
            f"OK: profile matrix contract (19 cells, "
            f"{info['runner_assignments']} runner assignments, "
            f"{info['gate_cells']} gate, {info['deferred_cells']} deferred, "
            f"{info['runners']} runners, pilot targets ok)"
        )
        return 0
    if args.github_matrix:
        try:
            print(json.dumps(github_matrix(root), ensure_ascii=True))
        except RuntimeError as exc:
            print(f"FAIL: {exc}", file=sys.stderr)
            return 1
        return 0
    if args.final:
        if args.artifacts_root is None:
            parser.error("--final requires --artifacts-root")
        out = args.out or (root / "ci-artifacts" / "m0-17-final-matrix.json")
        report = final_run(
            root,
            args.artifacts_root.resolve(),
            out.resolve(),
            enforce_gate=args.enforce_gate,
            seed_freeze_verified=args.seed_freeze_verified,
        )
        if args.enforce_gate and not report.get("enforce_gate", {}).get("ok", False):
            return 1
        return 0
    parser.error("choose --validate-contract, --github-matrix, or --final")


if __name__ == "__main__":
    raise SystemExit(main())
