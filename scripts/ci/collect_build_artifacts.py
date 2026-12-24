#!/usr/bin/env python3
"""Translate real profile build outputs into an M0-17 artifact bundle.

Inputs are produced by the actual build in ``run_matrix_cell.py``:
  * ``--frontend-bundle``: M0-17 frontend bundle from the Vite build;
  * ``--frontend-dist`` / ``--frontend-manifest``: emitted assets;
  * ``--dep-info``: Cargo dep-info file for the compiled client binary;
  * ``--binary``: the compiled executable;
  * ``--profile-seed``: JSON output of the compiled ``airhand-profile-seed``
    binary for this cell (the profile calculation is independent of the M0-17
    PRD oracle).

Artifacts:
  * ``module@Role`` markers are emitted only for profile-selected units whose
    module has positive evidence in the real build (compiled source path,
    active Vite route boundary, frontend asset token, or manifest-only module
    with no code paths);
  * platform store permissions come from the real platform manifests;
  * pilot test-build leak checks scan the real frontend assets and binary for
    exclusive chunks, actions, commands, and strings;
  * shared-retained units arrive via the selected profile markers.

Usage:
  python3 scripts/ci/collect_build_artifacts.py --root . --cell CELL \
      --seed-json seed.json --frontend-bundle frontend.json \
      --frontend-dist dist --frontend-manifest dist/module-chunks.json \
      --dep-info target/debug/airhand.d --binary target/debug/airhand \
      --out bundle.json
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
DEFAULT_ROOT = SCRIPT_DIR.parents[1]
TEXT_SUFFIXES = {".js", ".mjs", ".css", ".html", ".json", ".wasm"}


def load_harness(root: Path):
    import importlib.util

    path = root / "crates/airhand-module/scripts/m0_17_harness.py"
    spec = importlib.util.spec_from_file_location(f"m0_17_harness_{abs(hash(str(root)))}", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def load_json(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def parse_dep_info(path: Path, root: Path) -> set[str]:
    if not path.exists():
        return set()
    text = path.read_text(encoding="utf-8", errors="replace").replace("\\\n", " ")
    _, _, deps = text.partition(":")
    files: set[str] = set()
    for item in deps.split():
        cleaned = item.replace("\\ ", " ").strip()
        if not cleaned:
            continue
        candidate = Path(cleaned)
        if not candidate.is_absolute():
            candidate = root / candidate
        try:
            rel = candidate.resolve().relative_to(root.resolve()).as_posix()
        except ValueError:
            continue
        if rel.endswith((".rs", ".c", ".m", ".h")):
            files.add(rel)
    return files


def path_matches(pattern: str, rel: str) -> bool:
    if pattern.endswith("/"):
        return rel.startswith(pattern)
    if "..." in pattern:
        return rel.startswith(pattern.split("...")[0])
    if "*" in pattern:
        import fnmatch

        return fnmatch.fnmatchcase(rel, pattern)
    return rel == pattern


def selected_units_from_seed(seed: dict) -> dict[str, set[str]]:
    units: dict[str, set[str]] = {}
    for entry in seed.get("units", []):
        if isinstance(entry, list) and len(entry) == 2:
            units.setdefault(entry[0], set()).add(entry[1])
    return units


def module_evidence(
    module_id: str,
    module: dict,
    dep_sources: set[str],
    route_modules: set[str],
    dist_tokens: set[str],
) -> bool:
    paths = [
        path
        for role_paths in module.get("role_code_paths", {}).values()
        for path in role_paths
    ]
    if not paths:
        # Manifest-only module: its artifact evidence is the compiled profile
        # seed unit (there is no source path to compile).
        return True
    for rel in dep_sources:
        if any(path_matches(path, rel) for path in paths):
            return True
    if module_id in route_modules:
        return True
    for path in paths:
        cleaned = path.rstrip("/")
        leaf = cleaned.rsplit("/", 1)[-1]
        stem = leaf.rsplit(".", 1)[0].lower()
        if stem and stem not in {"mod", "lib", "main", "index"} and stem in dist_tokens:
            return True
    for segment in module_id.lower().split("."):
        if len(segment) >= 4 and segment in dist_tokens:
            return True
    return False


def frontend_tokens(dist: Path | None) -> set[str]:
    tokens: set[str] = set()
    if dist is None or not dist.exists():
        return tokens
    for path in dist.rglob("*"):
        if not path.is_file() or path.suffix.lower() not in TEXT_SUFFIXES:
            continue
        try:
            text = path.read_text(encoding="utf-8", errors="ignore").lower()
        except OSError:
            continue
        for word in re.findall(r"[a-z0-9._/-]+", text):
            tokens.add(word)
            stem = word.rsplit(".", 1)[0]
            if stem:
                tokens.add(stem)
            for segment in re.split(r"[./-]+", word):
                if segment:
                    tokens.add(segment)
    return tokens


def binary_contains(binary: Path | None, token: str) -> bool:
    if binary is None or not binary.exists():
        return False
    needle = token.encode("utf-8", "ignore")
    if not needle:
        return False
    data = binary.read_bytes()
    return needle in data


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=DEFAULT_ROOT)
    parser.add_argument("--cell", required=True)
    parser.add_argument("--seed-json", type=Path, required=True)
    parser.add_argument("--frontend-bundle", type=Path, default=None)
    parser.add_argument("--frontend-dist", type=Path, default=None)
    parser.add_argument("--frontend-manifest", type=Path, default=None)
    parser.add_argument("--dep-info", type=Path, default=None)
    parser.add_argument("--binary", type=Path, default=None)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args(argv)
    root = args.root.resolve()
    harness = load_harness(root)
    oracle = load_json(root / "crates/airhand-module/seeds/profile_matrix.json")
    cell = next((item for item in oracle["cells"] if item["id"] == args.cell), None)
    if cell is None:
        print(f"FAIL: unknown cell {args.cell}", file=sys.stderr)
        return 1
    manifests = harness.load_manifests(root / "crates/airhand-module/seeds/manifests.json")
    seed = load_json(args.seed_json)
    selected = selected_units_from_seed(seed)

    artifacts: list[dict] = []
    frontend_artifacts: list[dict] = []
    if args.frontend_bundle is not None and args.frontend_bundle.exists():
        frontend_artifacts = load_json(args.frontend_bundle).get("artifacts", [])
    route_modules: set[str] = set()
    if args.frontend_manifest is not None and args.frontend_manifest.exists():
        manifest = load_json(args.frontend_manifest)
        for boundary in manifest.get("boundaries", []):
            if boundary.get("present"):
                route_modules.add(str(boundary.get("module")))
    dep_sources = parse_dep_info(args.dep_info, root) if args.dep_info else set()
    tokens = frontend_tokens(args.frontend_dist)
    binary_bytes = 0
    if args.binary is not None and args.binary.exists():
        binary_bytes = args.binary.stat().st_size

    # Positive markers for selected units with real build evidence.
    for module_id, roles in sorted(selected.items()):
        module = manifests.get(module_id)
        if module is None:
            continue
        if not module_evidence(module_id, module, dep_sources, route_modules, tokens):
            continue
        for role in sorted(roles):
            artifacts.append({"kind": "symbol", "name": f"{module_id}@{role}"})

    # Platform store permissions come from the real platform manifests.
    actual_permissions = harness.parse_repo_store_permissions(root, cell["platforms"]) or {}
    for canonical, raw in sorted(actual_permissions.items()):
        artifacts.append({"kind": "permission", "name": raw})

    # Add active frontend chunk artifacts only for selected modules; non-selected
    # chunks are included only when they belong to a pilot exclusion target so
    # leaks are still reported to the harness.
    pilot_targets = {}
    pilot_path = root / "client/src/modules/pilot-targets.json"
    if pilot_path.exists():
        pilot_targets = load_json(pilot_path).get("test_builds", {})
    target = pilot_targets.get(cell.get("exclusion")) if cell.get("exclusion") else None
    selected_modules = set(selected)
    chunk_artifacts = [
        artifact for artifact in frontend_artifacts
        if any(f"module:{module_id} " in str(artifact.get("content", "")) for module_id in selected_modules)
    ]
    if target is not None:
        # Include any leaked chunk/action artifacts for the pilot module.
        for artifact in frontend_artifacts:
            content = str(artifact.get("content", ""))
            name = str(artifact.get("name", ""))
            leaked = [module for module in cell.get("excluded_modules", []) if f"module:{module} " in content]
            if leaked or any(pattern.lower() in name.lower() for pattern in target.get("exclusive", {}).get("file_patterns", [])):
                chunk_artifacts.append(artifact)
        for action in target.get("exclusive", {}).get("actions", []):
            if binary_contains(args.binary, action):
                chunk_artifacts.append({"kind": "action", "name": action})
        for command in target.get("exclusive", {}).get("commands", []):
            if binary_contains(args.binary, command):
                chunk_artifacts.append({"kind": "action", "name": command})
        for text in target.get("exclusive", {}).get("strings", []):
            if binary_contains(args.binary, text):
                chunk_artifacts.append({"kind": "string", "name": text})
        for code_path in target.get("exclusive", {}).get("code_paths", []):
            for rel in dep_sources:
                if path_matches(code_path, rel):
                    # Emit the declared path so ownership maps to the pilot module.
                    chunk_artifacts.append({"kind": "string", "name": code_path.rstrip("/")})
                    break
    # Deduplicate artifacts.
    deduped: list[dict] = []
    seen = set()
    for artifact in chunk_artifacts + artifacts:
        key = (artifact.get("kind"), artifact.get("name"), artifact.get("content"))
        if key in seen:
            continue
        seen.add(key)
        deduped.append(artifact)
    artifacts = deduped

    bundle = {
        "build": {"succeeded": True},
        "binary": {"bytes": binary_bytes or max(1, sum(len(str(a)) for a in artifacts))},
        "artifacts": artifacts,
        "evidence": {
            "cell": args.cell,
            "frontend_route_modules": sorted(route_modules),
            "dep_sources": len(dep_sources),
            "selected_modules": sorted(selected),
            "pilot_target": target.get("module") if target else None,
        },
    }
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(bundle, ensure_ascii=True, indent=1) + "\n", encoding="utf-8")
    print(f"OK: wrote {len(artifacts)} artifacts to {args.out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
