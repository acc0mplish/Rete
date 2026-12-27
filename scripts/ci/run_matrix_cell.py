#!/usr/bin/env python3
"""Execute one M0-17/M0-19 profile matrix cell on its assigned OS runner.

The runner builds real profile artifacts, runs the compiled profile seed
binary, runs the controller mobile binding compile where required, writes the
M0-17 artifact bundle for build cells, and records timing.json for the CI
budget rule.

Usage:
  python3 scripts/ci/run_matrix_cell.py --cell full-macos \
      --runner-label macos-latest --out-dir ci-artifacts/cells/full-macos
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
DEFAULT_ROOT = SCRIPT_DIR.parents[1]
PYTHON = sys.executable


def load_json(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def write_json(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text(json.dumps(data, ensure_ascii=True, indent=1) + "\n", encoding="utf-8")
    temporary.replace(path)


def sanitized_env(extra: dict[str, str] | None = None) -> dict[str, str]:
    env = dict(os.environ)
    for key in (
        "RETE_PROFILE",
        "RETE_BUILD_PROFILE",
        "RETE_FEATURES",
        "RETE_TEST_NO_TERMINAL",
        "RETE_TEST_NO_MIC",
        "RETE_EXCLUDE_MODULES",
        "RETE_WHITE_LABEL_CONFIG",
        "RETE_WHITE_LABEL_ROOT",
        "RETE_WHITE_LABEL_PLAN",
        "RETE_WHITE_LABEL_ASSETS_DIR",
        # A developer-global CARGO_TARGET_DIR must not redirect builds away
        # from the workspace-local target/ directory that find_binary inspects.
        "CARGO_TARGET_DIR",
    ):
        env.pop(key, None)
    if extra:
        env.update(extra)
    return env


def run_step(
    name: str,
    command: list[str],
    cwd: Path,
    env: dict[str, str],
    timeout: int,
    steps: list[dict],
) -> subprocess.CompletedProcess[str]:
    started = time.monotonic()
    result = subprocess.run(command, cwd=cwd, env=env, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=timeout)
    steps.append({
        "name": name,
        "command": command,
        "returncode": result.returncode,
        "duration_seconds": round(time.monotonic() - started, 3),
        "stdout_tail": result.stdout[-2000:],
        "stderr_tail": result.stderr[-2000:],
    })
    return result


def run_profile_seed(
    root: Path,
    cell: dict,
    out_dir: Path,
    steps: list[dict] | None = None,
) -> dict:
    command = [
        "cargo",
        "run",
        "-q",
        "-p",
        "rete-module",
        "--bin",
        "rete-profile-seed",
        "--",
        cell["profile"],
        ",".join(cell["platforms"]),
        cell["stage"],
    ]
    if cell.get("exclusion"):
        command.extend(["--exclude", cell["exclusion"]])
    env = sanitized_env({"CARGO_TARGET_DIR": str(root / "target" / "m0-17-seed")})
    started = time.monotonic()
    result = subprocess.run(command, cwd=root, env=env, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=600)
    duration = round(time.monotonic() - started, 3)
    if result.returncode != 0:
        if steps is not None:
            steps.append({
                "name": "profile-seed",
                "command": command,
                "returncode": result.returncode,
                "duration_seconds": duration,
                "stderr_tail": result.stderr[-2000:],
                "stdout_tail": result.stdout[-2000:],
            })
        raise RuntimeError(f"profile seed failed: {result.stderr.strip() or result.stdout.strip()}")
    seed = json.loads(result.stdout)
    write_json(out_dir / "seed.json", seed)
    if steps is not None:
        steps.append({
            "name": "profile-seed",
            "command": command,
            "returncode": 0,
            "duration_seconds": duration,
        })
    return seed


def run_binding_compile(root: Path, cell: dict, steps: list[dict], timeout: int) -> str:
    definition = cell.get("build_definition", {})
    workspace = root / definition.get("cargo_workspace", "")
    manifest = workspace / "Cargo.toml"
    if not manifest.exists():
        steps.append({"name": "binding-compile", "command": [], "returncode": 2, "error": f"missing {manifest}"})
        return "fail"
    command = [
        "cargo",
        "check",
        "--manifest-path",
        str(manifest),
        "--no-default-features",
        "--features",
        ",".join(definition.get("features", [])),
    ]
    if (workspace / "Cargo.lock").exists():
        command.append("--locked")
    result = run_step(
        "binding-compile",
        command,
        root,
        sanitized_env({"CARGO_TARGET_DIR": str(workspace / "target")}),
        timeout,
        steps,
    )
    return "pass" if result.returncode == 0 else "fail"


def matrix_runner_os(root: Path, cell_id: str) -> str | None:
    split = load_json(root / "scripts/ci/runner_split.json")
    assignment = split.get("cells", {}).get(cell_id, {})
    runner = assignment.get("runner")
    runner_info = split.get("runners", {}).get(runner, {})
    os_name = runner_info.get("os")
    return {"windows": "windows", "macos": "macos", "linux": "linux"}.get(os_name)


def find_binary(workspace: Path) -> Path | None:
    # Current crate produces `rete`; accept the alternative Cargo package
    # binary names used by the client/mobile workspaces.
    for name in ("rete", "rete.exe", "rete-client", "rete-client.exe"):
        candidate = workspace / "target" / "debug" / name
        if candidate.exists():
            return candidate
    return None


def find_dep_info(workspace: Path) -> Path | None:
    debug = workspace / "target" / "debug"
    for name in ("rete.d", "rete-client.d"):
        direct = debug / name
        if direct.exists():
            return direct
    for pattern in ("deps/rete-*.d", "deps/rete_*.d"):
        candidates = sorted(debug.glob(pattern), key=lambda path: path.stat().st_mtime)
        if candidates:
            return candidates[-1]
    return None


def run_build_cell(
    root: Path,
    cell: dict,
    out_dir: Path,
    steps: list[dict],
    timeout: int,
) -> tuple[bool, dict | None]:
    definition = cell.get("build_definition", {})
    features = list(definition.get("features", []))
    workspace_rel = definition.get("cargo_workspace", "client/src-tauri")
    workspace = root / workspace_rel
    client_dir = root / "client"

    # Profile seed calculation (compiled Rust binary, independent of the PRD oracle).
    seed = run_profile_seed(root, cell, out_dir, steps)

    # Frontend profile build.
    dist = client_dir / "dist"
    if dist.exists():
        shutil.rmtree(dist)
    frontend_features = [cell["exclusion"]] if cell.get("exclusion") else []
    frontend_command = [
        "node",
        str(client_dir / "scripts" / "build-profile.mjs"),
        "--no-typecheck",
        *frontend_features,
    ]
    env = sanitized_env({"RETE_PROFILE": cell["profile"]})
    runner_os = matrix_runner_os(root, cell["id"])
    if runner_os:
        env["TAURI_ENV_PLATFORM"] = runner_os
    frontend = run_step("frontend-build", frontend_command, root, env, timeout, steps)
    if frontend.returncode != 0:
        return False, seed
    bundle_command = [
        "node",
        str(client_dir / "scripts" / "m0-17-frontend-bundle.mjs"),
        "--dist",
        str(dist),
        "--out",
        str(out_dir / "frontend-bundle.json"),
    ]
    bundle_result = run_step("frontend-bundle", bundle_command, root, sanitized_env(), timeout, steps)
    if bundle_result.returncode != 0:
        return False, seed

    # Rust profile build.
    cargo_command = [
        "cargo",
        "build",
        "--manifest-path",
        str(workspace / "Cargo.toml"),
        "--no-default-features",
        "--features",
        ",".join(features),
    ]
    if (workspace / "Cargo.lock").exists():
        cargo_command.append("--locked")
    rust_env = sanitized_env({"CARGO_TARGET_DIR": str(workspace / "target")})
    if runner_os:
        rust_env["TAURI_ENV_PLATFORM"] = runner_os
        rust_env["TAURI_ENV_DEBUG"] = "true"
    rust = run_step("rust-build", cargo_command, root, rust_env, timeout, steps)
    if rust.returncode != 0:
        return False, seed
    binary = find_binary(workspace)
    if binary is None or not binary.is_file() or binary.stat().st_size <= 0:
        steps.append({
            "name": "binary-check",
            "command": [],
            "returncode": 1,
            "error": "compiled binary is missing or empty",
        })
        return False, seed
    dep_info = find_dep_info(workspace)
    collect_command = [
        PYTHON,
        str(root / "scripts/ci/collect_build_artifacts.py"),
        "--root",
        str(root),
        "--cell",
        cell["id"],
        "--seed-json",
        str(out_dir / "seed.json"),
        "--frontend-bundle",
        str(out_dir / "frontend-bundle.json"),
        "--frontend-dist",
        str(dist),
        "--frontend-manifest",
        str(dist / "module-chunks.json"),
        "--out",
        str(out_dir / "bundle.json"),
    ]
    if dep_info is not None:
        collect_command.extend(["--dep-info", str(dep_info)])
    collect_command.extend(["--binary", str(binary)])
    collected = run_step("collect-artifacts", collect_command, root, sanitized_env(), timeout, steps)
    if collected.returncode != 0:
        return False, seed
    packaged = run_packaging(
        root,
        cell,
        out_dir,
        steps,
        timeout,
        binary=binary,
        frontend_dist=dist,
    )
    return packaged, seed


def run_packaging(
    root: Path,
    cell: dict,
    out_dir: Path,
    steps: list[dict],
    timeout: int,
    *,
    binary: Path | None = None,
    frontend_dist: Path | None = None,
) -> bool:
    command = [
        PYTHON,
        str(root / "scripts/ci/profile_packaging.py"),
        "--root",
        str(root),
        "--cell",
        cell["id"],
        "--out-dir",
        str(out_dir),
        "--seed-json",
        str(out_dir / "seed.json"),
    ]
    if cell["group"] == "build":
        command.extend([
            "--mode",
            "build",
            "--bundle",
            str(out_dir / "bundle.json"),
            "--frontend-dist",
            str(frontend_dist if frontend_dist is not None else root / "client" / "dist"),
        ])
        if binary is not None:
            command.extend(["--binary", str(binary)])
    else:
        command.extend(["--mode", "seed-only"])
    result = run_step("package-profile", command, root, sanitized_env(), timeout, steps)
    return result.returncode == 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=DEFAULT_ROOT)
    parser.add_argument("--cell", required=True)
    parser.add_argument("--runner-label", default=None)
    parser.add_argument("--out-dir", type=Path, required=True)
    parser.add_argument("--timeout", type=int, default=3000)
    args = parser.parse_args(argv)
    root = args.root.resolve()
    out_dir = args.out_dir.resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    started = time.monotonic()

    oracle = load_json(root / "crates/rete-module/seeds/profile_matrix.json")
    split = load_json(root / "scripts/ci/runner_split.json")
    cell = next((item for item in oracle["cells"] if item["id"] == args.cell), None)
    if cell is None:
        print(f"FAIL: unknown cell {args.cell}", file=sys.stderr)
        return 2
    assignment = split["cells"].get(args.cell)
    if assignment is None:
        print(f"FAIL: cell {args.cell} missing from runner split", file=sys.stderr)
        return 2
    if args.runner_label and args.runner_label != assignment["runner"]:
        print(
            f"FAIL: cell {args.cell} must run on {assignment['runner']}, got {args.runner_label}",
            file=sys.stderr,
        )
        return 2

    steps: list[dict] = []
    status = "fail"
    binding_status = None
    try:
        if cell["group"] == "seed_calc":
            run_profile_seed(root, cell, out_dir, steps)
            packaged = run_packaging(root, cell, out_dir, steps, args.timeout)
            if cell.get("binding_compile"):
                binding_status = run_binding_compile(root, cell, steps, args.timeout)
                status = "pass" if binding_status == "pass" and packaged else "fail"
            else:
                status = "pass" if packaged else "fail"
        else:
            ok, _seed = run_build_cell(root, cell, out_dir, steps, args.timeout)
            status = "pass" if ok else "fail"
            if not ok:
                write_json(out_dir / "bundle.json", {
                    "build": {"succeeded": False},
                    "binary": {"bytes": 0},
                    "artifacts": [],
                })
    except Exception as exc:  # noqa: BLE001 - record the failure in result.json
        steps.append({"name": "exception", "command": [], "returncode": 1, "error": str(exc)})
        status = "fail"
    duration = round(time.monotonic() - started, 3)
    result = {
        "schema_version": 1,
        "cell_id": cell["id"],
        "group": cell["group"],
        "profile": cell["profile"],
        "platforms": cell["platforms"],
        "strength": cell["strength"],
        "runner": assignment["runner"],
        "status": status,
        "duration_seconds": duration,
        "binding_compile_status": binding_status,
        "steps": steps,
    }
    write_json(out_dir / "result.json", result)
    write_json(out_dir / "timing.json", {
        "cell_id": cell["id"],
        "duration_seconds": duration,
        "strength": cell["strength"],
        "group": cell["group"],
    })
    print(
        f"{status.upper()} cell {cell['id']} ({cell['group']}, {cell['strength']}) "
        f"on {assignment['runner']} in {duration:.2f}s"
    )
    if status != "pass":
        for step in steps:
            if step.get("returncode") not in (0, None):
                print(f"  step {step.get('name')} failed rc={step.get('returncode')}", file=sys.stderr)
                tail = (step.get("stderr_tail") or step.get("error") or "").strip().splitlines()[-5:]
                for line in tail:
                    print(f"  {line}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
