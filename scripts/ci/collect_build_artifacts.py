#!/usr/bin/env python3
"""Translate real profile build outputs into an M0-17 artifact bundle.

Inputs are produced by the actual build in ``run_matrix_cell.py``:
  * ``--frontend-bundle``: M0-17 frontend bundle from the Vite build;
  * ``--frontend-dist`` / ``--frontend-manifest``: emitted assets;
  * ``--dep-info``: Cargo dep-info file for the compiled client binary;
  * ``--binary``: the compiled executable;
  * ``--seed-json``: JSON output of the compiled ``airhand-profile-seed``
    binary for this cell (the profile calculation is independent of the M0-17
    PRD oracle).

Artifacts:
  * ALL emitted frontend chunk artifacts are preserved in the bundle so
    excluded module leaks in controller, agent and full cells reach the
    harness criterion 4 check;
  * every compiled source path matched against a manifest ``role_code_paths``
    declaration is emitted as an ownership artifact, so Rust leaks in any
    profile cell are also inspected by criterion 4;
  * ``module@Role`` markers are emitted only for profile-selected units whose
    module has positive evidence in the real build (module-exclusive compiled
    source path or bundled chunk source matching the manifest paths, unique
    frontend asset token for modules without an active route boundary, or
    manifest-only module with no code paths). Shared paths do not by
    themselves prove a module's implementation is in the build. An active
    Vite route boundary alone is not implementation evidence, so an
    empty/stub route entry cannot satisfy a positive marker;
  * platform store permissions come from the real platform manifests;
  * the compiled executable must exist and be non-empty; a missing or 0-byte
    binary fails the collector instead of fabricating positive bytes;
  * pilot test-build exclusive actions, commands, strings, file patterns and
    code paths are scanned in the real outputs.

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
import re
import sys
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
DEFAULT_ROOT = SCRIPT_DIR.parents[1]
TEXT_SUFFIXES = {".js", ".mjs", ".css", ".html", ".json", ".wasm"}

# Tokens too generic to prove one module is present in a frontend asset.
GENERIC_EVIDENCE_TOKENS = frozenset({
    "mod",
    "lib",
    "main",
    "index",
    "src",
    "client",
    "crates",
    "tauri",
    "host",
    "controller",
    "relay",
    "agent",
    "local",
    "server",
    "core",
    "media",
    "session",
    "display",
    "system",
    "input",
    "clipboard",
    "files",
    "codec",
    "proto",
    "link",
    "app",
    "view",
    "only",
    "text",
    "image",
    "audio",
    "video",
    "manager",
    "forward",
    "port",
    "net",
    "capture",
    "encode",
    "ui",
    "shell",
    "backend",
})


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


def declaration_owners(manifests: dict[str, dict]) -> dict[str, set[str]]:
    """Maps each declared path to every module that declares it."""
    declared: dict[str, set[str]] = {}
    for module_id, module in manifests.items():
        for role_paths in module.get("role_code_paths", {}).values():
            for path in role_paths:
                declared.setdefault(path, set()).add(module_id)
    return declared


def compiled_declaration_owners(
    compiled_sources: set[str],
    declared: dict[str, set[str]],
) -> dict[str, set[str]]:
    """Returns the modules actually owning each declaration's compiled files.

    PRD-1 section 7 prefix overlap: the most specific (longest) matching
    declaration owns a file; concrete declarations take precedence over
    directory containers, so a container declaration owns only residual
    compiled files not claimed by a longer declaration. Nested declared
    modules are therefore never co-owners of a container path, and an
    excluded module's own paths remain visible as ownership artifacts.
    """
    owners: dict[str, set[str]] = {}
    for rel in sorted(compiled_sources):
        matches = [path for path in declared if path_matches(path, rel)]
        if not matches:
            continue
        best = max(len(path) for path in matches)
        for path in matches:
            if len(path) == best:
                owners.setdefault(path, set()).update(declared[path])
    return owners


def selected_units_from_seed(seed: dict) -> dict[str, set[str]]:
    units: dict[str, set[str]] = {}
    for entry in seed.get("units", []):
        if isinstance(entry, list) and len(entry) == 2:
            units.setdefault(entry[0], set()).add(entry[1])
    return units


def evidence_tokens(module_id: str, module: dict) -> set[str]:
    tokens: set[str] = set()
    for segment in re.split(r"[.-]+", module_id.lower()):
        if len(segment) >= 4 and segment not in GENERIC_EVIDENCE_TOKENS:
            tokens.add(segment)
    for role_paths in module.get("role_code_paths", {}).values():
        for path in role_paths:
            leaf = path.rstrip("/").rsplit("/", 1)[-1]
            stem = leaf.rsplit(".", 1)[0].lower()
            if len(stem) >= 4 and stem not in GENERIC_EVIDENCE_TOKENS:
                tokens.add(stem)
    return tokens


def module_evidence(
    module_id: str,
    module: dict,
    compiled_sources: set[str],
    route_modules: set[str],
    dist_tokens: set[str],
    declared: dict[str, set[str]],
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
    # Shared paths are present whenever any co-owning module is compiled (for
    # example ``crates/airhand-proto/src/terminal.rs`` is always compiled via
    # core.proto), so they never prove a module's own implementation. Only an
    # exclusive declared path compiled in this build is implementation
    # evidence; a shared container alone must not satisfy a positive marker.
    exclusive = [path for path in paths if len(declared.get(path, ())) <= 1]
    for rel in compiled_sources:
        if any(path_matches(path, rel) for path in exclusive):
            return True
    if module_id in route_modules:
        # An active route boundary is only a mount point: the stub entry file
        # carries ``data-module-id``/attribute tokens even when no module
        # implementation was bundled. Require the declared implementation
        # source intersection above; do not fall through to loose tokens.
        return False
    # Unique, non-generic tokens only: broad words such as "host" or "media"
    # must never create a marker without compiled source evidence.
    return bool(evidence_tokens(module_id, module) & dist_tokens)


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


def binary_contains(data: bytes, token: str) -> bool:
    needle = token.encode("utf-8", "ignore")
    return bool(needle) and needle in data


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=DEFAULT_ROOT)
    parser.add_argument("--cell", required=True)
    parser.add_argument("--seed-json", type=Path, required=True)
    parser.add_argument("--frontend-bundle", type=Path, required=True)
    parser.add_argument("--frontend-dist", type=Path, default=None)
    parser.add_argument("--frontend-manifest", type=Path, default=None)
    parser.add_argument("--dep-info", type=Path, default=None)
    parser.add_argument("--binary", type=Path, required=True)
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

    # A missing or empty executable must fail criterion 3, not pass with
    # fabricated positive bytes.
    if not args.binary.exists() or not args.binary.is_file():
        print(f"FAIL: compiled binary is missing: {args.binary}", file=sys.stderr)
        return 1
    binary_size = args.binary.stat().st_size
    if binary_size <= 0:
        print(f"FAIL: compiled binary is empty (0 bytes): {args.binary}", file=sys.stderr)
        return 1
    binary_data = args.binary.read_bytes()

    if not args.frontend_bundle.exists():
        print(f"FAIL: frontend artifact bundle is missing: {args.frontend_bundle}", file=sys.stderr)
        return 1
    frontend_bundle = load_json(args.frontend_bundle)
    frontend_artifacts = list(frontend_bundle.get("artifacts", []))
    if not frontend_artifacts:
        print(f"FAIL: frontend artifact bundle is empty: {args.frontend_bundle}", file=sys.stderr)
        return 1

    route_modules: set[str] = set()
    frontend_files: list[str] = []
    frontend_sources: set[str] = set()
    if args.frontend_manifest is not None and args.frontend_manifest.exists():
        manifest = load_json(args.frontend_manifest)
        for boundary in manifest.get("boundaries", []):
            if boundary.get("present"):
                route_modules.add(str(boundary.get("module")))
        frontend_files = [str(name) for name in manifest.get("files", [])]
        for chunk in manifest.get("chunkSources", []):
            if not isinstance(chunk, dict):
                continue
            for source in chunk.get("sources", []):
                if isinstance(source, str) and source:
                    frontend_sources.add(source)
    dep_sources = parse_dep_info(args.dep_info, root) if args.dep_info else set()
    compiled_sources = dep_sources | frontend_sources
    tokens = frontend_tokens(args.frontend_dist)

    artifacts: list[dict] = []
    # Preserve every emitted frontend artifact (including shared non-boundary
    # chunks): excluded leaks in any profile cell reach harness criterion 4.
    artifacts.extend(frontend_artifacts)

    # Emit ownership artifacts for declaration paths that actually own
    # compiled Rust or bundled frontend files, selected or excluded. Longest
    # prefix wins per compiled file (PRD-1 section 7), so containers own only
    # residual files and excluded module paths stay detectable as violations.
    declared = declaration_owners(manifests)
    owned_paths = compiled_declaration_owners(compiled_sources, declared)
    for path in sorted(owned_paths):
        artifacts.append({
            "kind": "string",
            "name": path.rstrip("/"),
            "content": " ".join(sorted(owned_paths[path])),
        })

    # Positive markers for selected units with real build evidence.
    for module_id, roles in sorted(selected.items()):
        module = manifests.get(module_id)
        if module is None:
            continue
        if not module_evidence(module_id, module, compiled_sources, route_modules, tokens, declared):
            continue
        for role in sorted(roles):
            artifacts.append({"kind": "symbol", "name": f"{module_id}@{role}"})

    # Platform store permissions come from the real platform manifests.
    actual_permissions = harness.parse_repo_store_permissions(
        root, cell["platforms"], cell.get("profile")
    ) or {}
    for _canonical, raw in sorted(actual_permissions.items()):
        artifacts.append({"kind": "permission", "name": raw})

    # Pilot test-build exclusive scans: real frontend file patterns and binary
    # action/command/string leaks for the test-build target.
    pilot_targets: dict = {}
    pilot_path = root / "client/src/modules/pilot-targets.json"
    if pilot_path.exists():
        pilot_targets = load_json(pilot_path).get("test_builds", {})
    target = pilot_targets.get(cell.get("exclusion")) if cell.get("exclusion") else None
    if target is not None:
        target_module = str(target.get("module", ""))
        for path in target.get("exclusive", {}).get("file_patterns", []):
            for name in frontend_files:
                if path.lower() in name.lower():
                    artifacts.append({
                        "kind": "chunk",
                        "name": name,
                        "content": f"module:{target_module}",
                    })
        for action in target.get("exclusive", {}).get("actions", []):
            if binary_contains(binary_data, action):
                artifacts.append({"kind": "action", "name": action})
        for command in target.get("exclusive", {}).get("commands", []):
            if binary_contains(binary_data, command):
                artifacts.append({"kind": "action", "name": command})
        for text in target.get("exclusive", {}).get("strings", []):
            if binary_contains(binary_data, text):
                artifacts.append({"kind": "string", "name": text})
        for code_path in target.get("exclusive", {}).get("code_paths", []):
            if any(path_matches(code_path, rel) for rel in compiled_sources):
                artifacts.append({
                    "kind": "string",
                    "name": code_path.rstrip("/"),
                    "content": target_module,
                })

    deduped: list[dict] = []
    seen = set()
    for artifact in artifacts:
        key = (artifact.get("kind"), artifact.get("name"), artifact.get("content"))
        if key in seen:
            continue
        seen.add(key)
        deduped.append(artifact)

    bundle = {
        "build": {"succeeded": True},
        "binary": {"bytes": binary_size},
        "artifacts": deduped,
        "evidence": {
            "cell": args.cell,
            "frontend_route_modules": sorted(route_modules),
            "frontend_artifacts": len(frontend_artifacts),
            "dep_sources": len(dep_sources),
            "selected_modules": sorted(selected),
            "pilot_target": target.get("module") if target else None,
        },
    }
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(bundle, ensure_ascii=True, indent=1) + "\n", encoding="utf-8")
    print(f"OK: wrote {len(deduped)} artifacts to {args.out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
