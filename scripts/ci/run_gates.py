#!/usr/bin/env python3
"""Run the permanent M0-19 CI gate bundle and write reproducible reports.

Usage:
  python3 scripts/ci/run_gates.py --list
  python3 scripts/ci/run_gates.py --root . --baseline-ref <git-ref> \
      --out-dir ci-artifacts/gates
  python3 scripts/ci/run_gates.py --gate sbom --out-dir ci-artifacts/gates

Every gate in ``scripts/ci/gates.py`` is executed as a subprocess against the
repository rooted at ``--root``. Reports (stdout/stderr/return code/expected
patterns) are written to ``<out-dir>`` for CI artifact retention.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from gates import GATE_BY_ID, GATES  # noqa: E402

DEFAULT_ROOT = SCRIPT_DIR.parents[1]
PYTHON = sys.executable


def run_command(
    root: Path,
    args: list[str],
    *,
    env: dict[str, str] | None = None,
    timeout: int = 900,
) -> subprocess.CompletedProcess[str]:
    full_env = dict(os.environ)
    full_env.setdefault("PYTHONDONTWRITEBYTECODE", "1")
    full_env.setdefault("PYTHONUTF8", "1")
    if env:
        full_env.update(env)
    return subprocess.run(
        args,
        cwd=root,
        env=full_env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
    )


def checked(pattern: str, stdout: str, stderr: str, rc: int) -> list[str]:
    text = stdout + "\n" + stderr
    problems: list[str] = []
    if rc != 0:
        problems.append(f"return code {rc} != 0")
    if not re.search(pattern, text, re.M):
        problems.append(f"missing expected output pattern: {pattern}")
    return problems


def gate_plan(gate_id: str, root: Path, args: argparse.Namespace, out_dir: Path) -> list[dict]:
    """Return a list of subprocess steps and output assertions for a gate."""
    py = PYTHON
    gates_script = str(root / "scripts" / "ci" / "run_gates.py")
    del gates_script

    def cmd(*parts: object) -> list[str]:
        return [py, *[str(part) for part in parts]]

    if gate_id == "v5-consistency":
        return [{
            "command": cmd(root / "docs/prd/check_prd_consistency_v5.py", "docs/prd"),
            "patterns": [r"FAIL 0 / WARN 0"],
        }]
    if gate_id in {"inventory-generator", "completeness", "role-code-paths"}:
        patterns = []
        if gate_id == "inventory-generator":
            patterns = [r"OK 미매핑 0건", r"completeness 범위:"]
        elif gate_id == "completeness":
            patterns = [
                r"OK 미매핑 0건",
                r"분모: 세션 variant 60",
                r"분모: Tauri 커맨드 38\b",
            ]
        else:
            patterns = [
                r"M0-06 role_code_paths:",
                r"시드 동결 선언 가능: role_code_paths 파일시스템 실재 대조 PASS",
            ]
        return [{
            "command": cmd(root / "docs/prd/gen_inventory.py", "--check"),
            "patterns": patterns,
        }]
    if gate_id == "manifest-drift":
        return [
            {
                "command": cmd(root / "crates/rete-module/scripts/generate_seed_manifests.py", "--check"),
                "patterns": [r"drift 0"],
            },
            {
                "command": cmd(root / "crates/rete-module/scripts/generate_registry_bindings.py", "--check"),
                "patterns": [r"drift 0"],
            },
            {
                "command": cmd(root / "crates/rete-module/scripts/generate_profile_matrix.py", "--check"),
                "patterns": [r"OK: profile matrix oracle matches PRD-1"],
            },
            {
                "command": cmd(root / "crates/rete-module/scripts/check_catalog_coverage.py"),
                "patterns": [
                    r"^RND catalog OK: 33 issues, 20 free UX, 11 proposed, 2 existing-parent, "
                    r"18/21 advertised, 14 tombstones$",
                ],
            },
            {
                "command": cmd(root / "crates/rete-module/scripts/generate_proposed_candidates.py", "--check"),
                "patterns": [r"^Proposed seed drift 0$"],
            },
            {
                "command": cmd(root / "crates/rete-module/scripts/check_proposed_candidates.py"),
                "patterns": [r"^Proposed seeds OK: 11 candidates, 0 advertised, 0 tombstones$"],
            },
        ]
    if gate_id == "appendix-references":
        return [{
            "command": cmd(root / "docs/prd/check_appendices.py", "docs/prd"),
            "patterns": [r"PASS: appendix H rows=\d+", r"appendix E refs=\d+", r"fails=0"],
        }]
    if gate_id == "profile-matrix":
        return [
            {
                "command": cmd(root / "scripts/ci/run_profile_matrix.py", "--validate-contract", "--root", root),
                "patterns": [r"OK: profile matrix contract", r"19 cells", r"19 runner assignments", r"12 gate"],
            },
            {
                "command": cmd(root / "scripts/ci/profile_packaging.py", "--validate-contract", "--root", root),
                "patterns": [
                    r"OK: profile packaging contract",
                    r"19 cells",
                    r"12 gate",
                    r"stage=M2",
                    r"lifecycle ok",
                ],
            },
        ]
    if gate_id == "store-permissions":
        return [{
            "command": cmd(root / "scripts/ci/check_store_permissions.py", "--root", root),
            "patterns": [r"OK: store permissions"],
        }]
    if gate_id == "string-guard":
        return [{
            "command": cmd(root / "scripts/string_guard.py", "--root", root),
            "patterns": [r"OK: no new or increased Han strings"],
        }]
    if gate_id == "baseline-immutability":
        ref = args.baseline_ref or os.environ.get("CI_BASELINE_REF")
        if not ref:
            return [{
                "command": [],
                "error": "--baseline-ref (or CI_BASELINE_REF) is required for baseline immutability",
            }]
        return [{
            "command": cmd(
                root / "scripts/string_guard.py",
                "--root",
                root,
                "--check-baseline-unchanged",
                ref,
            ),
            "patterns": [r"OK: baseline scripts/string_guard_baseline.tsv unchanged from"],
        }]
    if gate_id == "manifest-seed-strings":
        return [{
            "command": cmd(root / "scripts/ci/check_manifest_strings.py", "--root", root),
            "patterns": [r"OK: manifest seed strings are en/ko only"],
        }]
    if gate_id == "sbom":
        return [{
            "command": cmd(
                root / "scripts/ci/generate_sbom.py",
                "--root",
                root,
                "--out",
                out_dir / "sbom.cyclonedx.json",
            ),
            "patterns": [r"OK: wrote .*cyclonedx\.json", r"validated CycloneDX JSON"],
        }]
    if gate_id == "ci-budget":
        return [{
            "command": cmd(
                root / "scripts/ci/ci_budget.py",
                "check",
                "--baseline",
                root / "docs/ci/budget-baseline.json",
                "--history",
                root / "docs/ci/budget-history.json",
            ),
            "patterns": [r"BUDGET (OK|WARN|PENDING)"],
        }]
    if gate_id == "identity-single-source":
        return [{
            "command": cmd(
                root / "scripts/ci/check_identity_single_source.py",
                "--check",
                "--root",
                root,
            ),
            "patterns": [
                r"OK: identifier single-source preflight passed",
                r"unexpected hardcoded occurrences: 0",
            ],
        }]
    raise KeyError(f"unknown gate: {gate_id}")


def execute_gate(
    gate_id: str,
    root: Path,
    args: argparse.Namespace,
    out_dir: Path,
) -> dict:
    started = time.monotonic()
    steps = gate_plan(gate_id, root, args, out_dir)
    results = []
    passed = True
    pending_gate = False
    for step in steps:
        if "error" in step:
            passed = False
            results.append({
                "command": step["command"],
                "returncode": None,
                "passed": False,
                "pending": False,
                "problems": [step["error"]],
                "stdout": "",
                "stderr": step["error"],
                "duration_seconds": 0.0,
            })
            continue
        step_started = time.monotonic()
        proc = run_command(root, step["command"])
        text = proc.stdout + "\n" + proc.stderr
        step_pending = proc.returncode == 3 and "BUDGET PENDING" in text
        problems = []
        if step_pending:
            for pattern in step["patterns"]:
                if not re.search(pattern, text, re.M):
                    problems.append(f"missing expected output pattern: {pattern}")
        else:
            for pattern in step["patterns"]:
                problems.extend(checked(pattern, proc.stdout, proc.stderr, proc.returncode))
            # If rc is non-zero, don't double-report missing patterns as separate noise.
            if proc.returncode != 0:
                problems = [p for p in problems if not p.startswith("missing expected")]
        step_passed = len(problems) == 0 and not step_pending
        passed = passed and step_passed
        pending_gate = pending_gate or (step_pending and not problems)
        results.append({
            "command": step["command"],
            "returncode": proc.returncode,
            "passed": step_passed,
            "pending": step_pending and not problems,
            "problems": problems,
            "stdout": proc.stdout,
            "stderr": proc.stderr,
            "duration_seconds": round(time.monotonic() - step_started, 4),
        })
    gate = GATE_BY_ID[gate_id]
    return {
        "id": gate.id,
        "title": gate.title,
        "acceptance": gate.acceptance,
        "blocking": gate.blocking,
        "passed": passed,
        "pending": pending_gate,
        "steps": results,
        "duration_seconds": round(time.monotonic() - started, 4),
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=DEFAULT_ROOT)
    parser.add_argument("--gate", action="append", default=[], help="gate id to run (repeatable)")
    parser.add_argument("--list", action="store_true", help="list gate ids and exit")
    parser.add_argument("--baseline-ref", default=None, help="git ref for baseline immutability")
    parser.add_argument("--out-dir", type=Path, default=None)
    parser.add_argument("--json-out", type=Path, default=None)
    args = parser.parse_args(argv)

    if args.list:
        for gate in GATES:
            print(f"{gate.id}\t{gate.title}")
        print(f"total={len(GATES)}")
        return 0

    root = args.root.resolve()
    out_dir = args.out_dir.resolve() if args.out_dir else root / "ci-artifacts" / "gates"
    out_dir.mkdir(parents=True, exist_ok=True)
    selected = args.gate or [gate.id for gate in GATES]
    unknown = [gate_id for gate_id in selected if gate_id not in GATE_BY_ID]
    if unknown:
        parser.error(f"unknown gate(s): {', '.join(unknown)}")

    reports = []
    failures = []
    pending = []
    for gate_id in selected:
        report = execute_gate(gate_id, root, args, out_dir)
        reports.append(report)
        log_path = out_dir / f"{gate_id}.log"
        lines = [
            f"gate: {gate_id}",
            f"title: {report['title']}",
            f"passed: {report['passed']}",
            f"pending: {report.get('pending', False)}",
            f"duration_seconds: {report['duration_seconds']}",
        ]
        for index, step in enumerate(report["steps"], 1):
            lines.append(f"--- step {index} ---")
            lines.append("command: " + " ".join(step["command"]))
            lines.append(f"returncode: {step['returncode']}")
            lines.append(f"passed: {step['passed']}")
            if step["problems"]:
                lines.append("problems: " + "; ".join(step["problems"]))
            if step["stdout"]:
                lines.append("stdout:")
                lines.append(step["stdout"].rstrip("\n"))
            if step["stderr"]:
                lines.append("stderr:")
                lines.append(step["stderr"].rstrip("\n"))
        log_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
        if report["passed"]:
            status = "PASS"
        elif report.get("pending"):
            status = "PENDING"
            pending.append(gate_id)
        else:
            status = "FAIL"
        print(f"{status} {gate_id} ({report['duration_seconds']:.2f}s)")
        if not report["passed"] and not report.get("pending"):
            failures.append(gate_id)
        if not report["passed"]:
            for step in report["steps"]:
                if step["problems"]:
                    print(f"  problems: {'; '.join(step['problems'])}", file=sys.stderr)
                tail = (step["stderr"] or step["stdout"]).strip().splitlines()[-3:]
                for line in tail:
                    print(f"  {line}", file=sys.stderr)

    summary = {
        "schema_version": 1,
        "owner": "M0-19",
        "root": str(root),
        "denominator": len(GATES),
        "selected": len(selected),
        "passed": sum(1 for report in reports if report["passed"]),
        "pending": pending,
        "failed": failures,
        "reports": reports,
    }
    json_path = args.json_out.resolve() if args.json_out else out_dir / "gate-report.json"
    json_path.parent.mkdir(parents=True, exist_ok=True)
    json_path.write_text(json.dumps(summary, ensure_ascii=True, indent=1) + "\n", encoding="utf-8")
    print(
        f"GATES {summary['passed']}/{summary['selected']} passed "
        f"(denominator {summary['denominator']}); pending={pending or 'none'}; failed={failures or 'none'}"
    )
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
