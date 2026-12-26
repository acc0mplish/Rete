#!/usr/bin/env python3
"""M0-19 CI gate tests: intentional violation reproduction, SBOM, budget, matrix.

Run:
  python3 scripts/ci/test_ci_gates.py
"""
from __future__ import annotations

import ast
import contextlib
import datetime as dt
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[1]
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import ci_budget  # noqa: E402
import generate_sbom  # noqa: E402
import run_gates  # noqa: E402
import run_matrix_cell  # noqa: E402
from gates import GATES  # noqa: E402

HAN = chr(0x4E2D)
IGNORE_NAMES = {
    ".git",
    ".claude",
    "target",
    "node_modules",
    "ci-artifacts",
    "dist",
    "gen",
    ".gradle",
    "build",
    "__pycache__",
    ".venv",
}


def ignore_dirs(directory: str, names: list[str]) -> set[str]:
    ignored = {name for name in names if name in IGNORE_NAMES}
    if Path(directory).name == "client" and "dist" in names:
        ignored.add("dist")
    return ignored


class Fixture:
    def __init__(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup = self.temp.cleanup
        self.root = Path(self.temp.name) / "repo"
        shutil.copytree(REPO_ROOT, self.root, ignore=ignore_dirs)
        self.git("init", "-q")
        self.git("config", "user.email", "ci-gate-test@example.invalid")
        self.git("config", "user.name", "CI Gate Test")
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "base")
        self.base = self.git("rev-parse", "HEAD").strip()
        self.sequence = 0

    def cleanup(self) -> None:
        self.temp.cleanup()

    def git(self, *args: str) -> str:
        result = subprocess.run(
            ["git", "-C", str(self.root), *args],
            capture_output=True,
            text=True,
            encoding="utf-8",
            check=True,
        )
        return result.stdout

    def reset(self) -> None:
        self.git("reset", "--hard", "-q", self.base)
        self.git("clean", "-fdq")
        artifacts = self.root / "ci-artifacts"
        if artifacts.exists():
            shutil.rmtree(artifacts)

    def read(self, rel: str) -> str:
        return (self.root / rel).read_text(encoding="utf-8")

    def write(self, rel: str, text: str) -> None:
        path = self.root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")

    def replace(self, rel: str, old: str, new: str) -> None:
        text = self.read(rel)
        if old not in text:
            raise AssertionError(f"fixture mutation target missing in {rel}: {old!r}")
        self.write(rel, text.replace(old, new, 1))

    def commit(self, message: str) -> None:
        self.git("add", "-A")
        self.sequence += 1
        self.git("commit", "-q", "-m", f"{message} {self.sequence}")

    def run_gate(self, gate_id: str, baseline_ref: str | None = None) -> subprocess.CompletedProcess[str]:
        command = [
            sys.executable,
            str(self.root / "scripts/ci/run_gates.py"),
            "--root",
            str(self.root),
            "--gate",
            gate_id,
            "--out-dir",
            str(self.root / "ci-artifacts" / "test-gates"),
        ]
        if baseline_ref is not None:
            command.extend(["--baseline-ref", baseline_ref])
        return subprocess.run(
            command,
            cwd=self.root,
            capture_output=True,
            text=True,
            encoding="utf-8",
        )


def mutate_v5(root: Path, fixture: Fixture) -> None:
    path = "docs/prd/PRD-3-policy-entitlement.md"
    fixture.write(path, fixture.read(path) + "\n포함한다.한다.\n")


def mutate_inventory(root: Path, fixture: Fixture) -> None:
    path = "docs/prd/INVENTORY.md"
    fixture.write(path, fixture.read(path) + "\n<!-- ci inventory violation -->\n")


def mutate_completeness(root: Path, fixture: Fixture) -> None:
    path = "client/src-tauri/src/lib.rs"
    fixture.replace(path, "            host_state,\n", "            host_state,\n            ci_unowned_command,\n")


def mutate_manifest_drift(root: Path, fixture: Fixture) -> None:
    path = "client/src/generated/moduleRegistry.ts"
    fixture.write(path, fixture.read(path) + "// ci manifest drift\n")


def mutate_appendices(root: Path, fixture: Fixture) -> None:
    path = "docs/prd/PRD-1-module-foundation.md"
    fixture.write(path, fixture.read(path) + "\n- 부록 E 허공 참조 CI 변조\n")


def mutate_role_paths(root: Path, fixture: Fixture) -> None:
    path = "crates/rete-module/seeds/manifests.json"
    fixture.replace(path, "crates/rete-proto/src/terminal.rs", "client/src/ci-missing-role-path.rs")


def mutate_profile_matrix(root: Path, fixture: Fixture) -> None:
    path = "client/src/modules/pilot-targets.json"
    data = json.loads(fixture.read(path))
    data["test_builds"]["test-no-mic"]["cargo"]["features"] = ["profile-full", "test-no-terminal"]
    fixture.write(path, json.dumps(data, ensure_ascii=True, indent=2) + "\n")


def mutate_store_permissions(root: Path, fixture: Fixture) -> None:
    path = "client/src-tauri/Info.full.plist"
    fixture.replace(path, "<key>NSMicrophoneUsageDescription</key>", "<key>RemovedMicrophoneUsageDescription</key>")


def mutate_string_guard(root: Path, fixture: Fixture) -> None:
    fixture.write("client/src/lib/ci_guard_violation.ts", f'export const violation = "{HAN}";\n')


def mutate_baseline_immutability(root: Path, fixture: Fixture) -> None:
    path = "scripts/string_guard_baseline.tsv"
    fixture.write(path, fixture.read(path) + "# ci baseline violation\n")


def mutate_manifest_seed_strings(root: Path, fixture: Fixture) -> None:
    path = "crates/rete-module/seeds/manifests.json"
    data = json.loads(fixture.read(path))
    data["ci_violation"] = HAN
    fixture.write(path, json.dumps(data, ensure_ascii=True, indent=1) + "\n")


def mutate_sbom(root: Path, fixture: Fixture) -> None:
    path = "Cargo.lock"
    fixture.write(path, fixture.read(path) + "\n[[package]\nbroken = true\n")


def mutate_identity_single_source(root: Path, fixture: Fixture) -> None:
    fixture.write(
        "client/src/lib/ci_identity_violation.ts",
        'export const identity = "app.airhand.client";\n',
    )


def mutate_ci_budget(root: Path, fixture: Fixture) -> None:
    baseline_path = "docs/ci/budget-baseline.json"
    baseline = json.loads(fixture.read(baseline_path))
    for entry in baseline["cells"].values():
        entry["status"] = "measured"
        entry["baseline_seconds"] = 100.0
        entry["source"] = "fixture_measured"
    baseline["measurement_status"] = "measured"
    fixture.write(baseline_path, json.dumps(baseline, ensure_ascii=True, indent=1) + "\n")
    history_path = "docs/ci/budget-history.json"
    history = json.loads(fixture.read(history_path))
    durations = {cell: 150.0 for cell in baseline["cells"]}
    for index in range(2):
        history["runs"].append({
            "run_id": f"ci-overrun-{index + 1}",
            "started_at": f"2026-12-24T01:0{index}:00Z",
            "baseline": False,
            "durations_seconds": durations,
        })
    fixture.write(history_path, json.dumps(history, ensure_ascii=True, indent=1) + "\n")


VIOLATIONS = {
    "v5-consistency": mutate_v5,
    "inventory-generator": mutate_inventory,
    "completeness": mutate_completeness,
    "manifest-drift": mutate_manifest_drift,
    "appendix-references": mutate_appendices,
    "role-code-paths": mutate_role_paths,
    "profile-matrix": mutate_profile_matrix,
    "store-permissions": mutate_store_permissions,
    "string-guard": mutate_string_guard,
    "baseline-immutability": mutate_baseline_immutability,
    "manifest-seed-strings": mutate_manifest_seed_strings,
    "sbom": mutate_sbom,
    "ci-budget": mutate_ci_budget,
    "identity-single-source": mutate_identity_single_source,
}


class GateReproductionTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.fixture = Fixture()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.fixture.cleanup()

    def setUp(self) -> None:
        self.fixture.reset()

    def test_gate_denominator_has_one_violation_fixture_per_gate(self) -> None:
        gate_ids = [gate.id for gate in GATES]
        self.assertEqual(len(gate_ids), len(set(gate_ids)))
        self.assertEqual(set(gate_ids), set(VIOLATIONS))
        self.assertEqual(len(gate_ids), 14)
        docs = (REPO_ROOT / "docs/ci/CI_GATES.md").read_text(encoding="utf-8")
        for gate_id in gate_ids:
            self.assertIn(f"`{gate_id}`", docs, gate_id)
        self.assertIn("not closure evidence", docs)
        self.assertIn("FAIL 0", docs)

    def test_clean_base_passes_all_fourteen_gates(self) -> None:
        result = subprocess.run(
            [
                sys.executable,
                str(self.fixture.root / "scripts/ci/run_gates.py"),
                "--root",
                str(self.fixture.root),
                "--baseline-ref",
                self.fixture.base,
                "--out-dir",
                str(self.fixture.root / "ci-artifacts" / "clean-gates"),
            ],
            cwd=self.fixture.root,
            capture_output=True,
            text=True,
            encoding="utf-8",
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("GATES 14/14 passed", result.stdout)
        report = json.loads(
            (self.fixture.root / "ci-artifacts/clean-gates/gate-report.json").read_text(encoding="utf-8")
        )
        self.assertEqual(report["denominator"], 14)
        self.assertEqual(report["failed"], [])
        self.assertEqual(report["pending"], [])
        self.assertTrue((self.fixture.root / "ci-artifacts/clean-gates/sbom.cyclonedx.json").exists())

    def test_every_gate_fails_on_intentional_violation_commit(self) -> None:
        for gate in GATES:
            with self.subTest(gate=gate.id):
                self.fixture.reset()
                VIOLATIONS[gate.id](self.fixture.root, self.fixture)
                self.fixture.commit(f"ci violation {gate.id}")
                result = self.fixture.run_gate(gate.id, self.fixture.base)
                self.assertNotEqual(
                    result.returncode,
                    0,
                    f"{gate.id} did not fail on violation:\n{result.stdout}\n{result.stderr}",
                )
                self.assertIn("FAIL", result.stdout + result.stderr)
                self.fixture.reset()


class SbomTests(unittest.TestCase):
    def test_generator_writes_valid_cyclonedx(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            out = Path(directory) / "sbom.cdx.json"
            result = subprocess.run(
                [sys.executable, str(SCRIPT_DIR / "generate_sbom.py"), "--root", str(REPO_ROOT), "--out", str(out)],
                capture_output=True,
                text=True,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            data = json.loads(out.read_text(encoding="utf-8"))
            self.assertEqual(data["bomFormat"], "CycloneDX")
            self.assertEqual(data["specVersion"], "1.5")
            self.assertGreater(len(data["components"]), 100)
            self.assertEqual(generate_sbom.validate_sbom(data), [])
            ecosystems = {
                prop["value"]
                for component in data["components"]
                for prop in component["properties"]
                if prop["name"] == "rete:ecosystem"
            }
            self.assertEqual(ecosystems, {"cargo", "npm"})
            self.assertTrue(any(component["name"] == "serde" for component in data["components"]))
            self.assertTrue(any(component["name"] == "react" for component in data["components"]))

    def test_format_validation_rejects_bad_documents(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            out = Path(directory) / "sbom.cdx.json"
            subprocess.run(
                [sys.executable, str(SCRIPT_DIR / "generate_sbom.py"), "--root", str(REPO_ROOT), "--out", str(out)],
                check=True,
                capture_output=True,
            )
            valid = json.loads(out.read_text(encoding="utf-8"))

        bad = json.loads(json.dumps(valid))
        bad["bomFormat"] = "SPDX"
        self.assertTrue(any("bomFormat" in problem for problem in generate_sbom.validate_sbom(bad)))

        bad = json.loads(json.dumps(valid))
        bad["components"] = []
        self.assertTrue(any("components" in problem for problem in generate_sbom.validate_sbom(bad)))

        bad = json.loads(json.dumps(valid))
        bad["components"][1]["bom-ref"] = bad["components"][0]["bom-ref"]
        self.assertTrue(any("duplicates" in problem for problem in generate_sbom.validate_sbom(bad)))

        bad = json.loads(json.dumps(valid))
        bad["components"][0]["purl"] = "not-a-purl"
        self.assertTrue(any("purl" in problem for problem in generate_sbom.validate_sbom(bad)))

        bad = json.loads(json.dumps(valid))
        bad["metadata"]["timestamp"] = "yesterday"
        self.assertTrue(any("timestamp" in problem for problem in generate_sbom.validate_sbom(bad)))

    def test_validate_only_cli_fails_on_malformed_file(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "bad.json"
            path.write_text(json.dumps({"bomFormat": "Nope"}), encoding="utf-8")
            result = subprocess.run(
                [sys.executable, str(SCRIPT_DIR / "generate_sbom.py"), "--validate-only", str(path)],
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("FAIL", result.stderr)


class BudgetTests(unittest.TestCase):
    def baseline(self) -> dict:
        return {
            "cells": {"cell-a": {"baseline_seconds": 100.0}},
            "window": 5,
            "ratio": 1.2,
            "consecutive": 2,
        }

    def run_history(self, runs: list[dict]) -> dict:
        return ci_budget.evaluate(self.baseline(), runs)

    def test_single_exceedance_warns_and_consecutive_fails(self) -> None:
        over = {"durations_seconds": {"cell-a": 150.0}}
        single = self.run_history([{"run_id": "r1", "durations_seconds": {"cell-a": 150.0}}])
        self.assertEqual(single["status"], "warn")
        self.assertEqual(single["cells"]["cell-a"]["status"], "warning")
        self.assertEqual(single["cells"]["cell-a"]["consecutive_overruns"], 1)

        double = self.run_history([
            {"run_id": "r1", "durations_seconds": {"cell-a": 150.0}},
            {"run_id": "r2", "durations_seconds": {"cell-a": 150.0}},
        ])
        self.assertEqual(double["status"], "fail")
        self.assertEqual(double["cells"]["cell-a"]["status"], "fail")
        self.assertEqual(double["cells"]["cell-a"]["consecutive_overruns"], 2)

        recovered = self.run_history([
            {"run_id": "base", "baseline": True, "durations_seconds": {"cell-a": 100.0}},
            {"run_id": "r1", "durations_seconds": {"cell-a": 150.0}},
            {"run_id": "r2", "durations_seconds": {"cell-a": 150.0}},
            {"run_id": "r3", "durations_seconds": {"cell-a": 110.0}},
        ])
        self.assertEqual(recovered["status"], "ok")
        self.assertEqual(recovered["cells"]["cell-a"]["consecutive_overruns"], 0)
        del over

    def test_recent_five_median_is_the_reference_after_window(self) -> None:
        prior = [
            {"run_id": f"r{index}", "durations_seconds": {"cell-a": value}}
            for index, value in enumerate([100.0, 100.0, 110.0, 118.0, 119.0], 1)
        ]
        # Median of the five prior runs is 110, so 120% is 132.
        adapt = self.run_history(prior + [{"run_id": "r6", "durations_seconds": {"cell-a": 130.0}}])
        self.assertEqual(adapt["cells"]["cell-a"]["status"], "pass")
        self.assertEqual(adapt["cells"]["cell-a"]["events"][-1]["reference_source"], "recent-5-median")
        self.assertAlmostEqual(adapt["cells"]["cell-a"]["events"][-1]["limit_seconds"], 132.0)
        over = self.run_history(prior + [{"run_id": "r6", "durations_seconds": {"cell-a": 140.0}}])
        self.assertEqual(over["cells"]["cell-a"]["status"], "warning")

    def test_rollout_uses_baseline_until_five_runs_exist(self) -> None:
        runs = [
            {"run_id": f"r{index}", "durations_seconds": {"cell-a": value}}
            for index, value in enumerate([100.0, 100.0, 100.0, 100.0], 1)
        ]
        runs.append({"run_id": "r5", "durations_seconds": {"cell-a": 121.0}})
        report = self.run_history(runs)
        event = report["cells"]["cell-a"]["events"][-1]
        self.assertEqual(event["reference_source"], "baseline-rollout")
        self.assertAlmostEqual(event["limit_seconds"], 120.0)
        self.assertEqual(event["status"], "warning")

    def test_cli_returns_zero_for_warn_and_one_for_consecutive_fail(self) -> None:
        baseline = {
            "schema_version": 1,
            "unit": "seconds",
            "window": 5,
            "limit_ratio": 1.2,
            "consecutive_failures": 2,
            "cells": {"cell-a": {"baseline_seconds": 100.0}},
        }
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            baseline_path = root / "baseline.json"
            baseline_path.write_text(json.dumps(baseline), encoding="utf-8")
            warn_path = root / "warn.json"
            warn_path.write_text(json.dumps({"schema_version": 1, "runs": [
                {"run_id": "r1", "durations_seconds": {"cell-a": 150.0}}
            ]}), encoding="utf-8")
            warn = subprocess.run(
                [sys.executable, str(SCRIPT_DIR / "ci_budget.py"), "check",
                 "--baseline", str(baseline_path), "--history", str(warn_path)],
                capture_output=True, text=True,
            )
            self.assertEqual(warn.returncode, 0, warn.stderr)
            self.assertIn("BUDGET WARN", warn.stdout)
            fail_path = root / "fail.json"
            fail_path.write_text(json.dumps({"schema_version": 1, "runs": [
                {"run_id": "r1", "durations_seconds": {"cell-a": 150.0}},
                {"run_id": "r2", "durations_seconds": {"cell-a": 150.0}},
            ]}), encoding="utf-8")
            fail = subprocess.run(
                [sys.executable, str(SCRIPT_DIR / "ci_budget.py"), "check",
                 "--baseline", str(baseline_path), "--history", str(fail_path)],
                capture_output=True, text=True,
            )
            self.assertEqual(fail.returncode, 1)
            self.assertIn("BUDGET FAIL", fail.stdout)

    def test_checked_in_baseline_is_calibrated_from_first_live_ci(self) -> None:
        baseline = json.loads((REPO_ROOT / "docs/ci/budget-baseline.json").read_text(encoding="utf-8"))
        split = json.loads((REPO_ROOT / "scripts/ci/runner_split.json").read_text(encoding="utf-8"))
        self.assertEqual(set(baseline["cells"]), set(split["cells"]))
        self.assertEqual(len(baseline["cells"]), 19)
        self.assertEqual(baseline["measurement_status"], "measured")
        oracle = json.loads((REPO_ROOT / "crates/rete-module/seeds/profile_matrix.json").read_text(encoding="utf-8"))
        self.assertEqual(set(baseline["cells"]), {cell["id"] for cell in oracle["cells"]})
        for cell_id, entry in baseline["cells"].items():
            self.assertEqual(entry["runner"], split["cells"][cell_id]["runner"])
            self.assertEqual(entry["status"], "measured")
            self.assertGreater(entry["baseline_seconds"], 0)
            self.assertIsNotNone(entry["measured_at"])
            self.assertEqual(entry["source"], "first_live_ci")

    def test_calibrated_baseline_passes_checked_in_history(self) -> None:
        result = subprocess.run(
            [
                sys.executable, str(SCRIPT_DIR / "ci_budget.py"), "check",
                "--baseline", str(REPO_ROOT / "docs/ci/budget-baseline.json"),
                "--history", str(REPO_ROOT / "docs/ci/budget-history.json"),
            ],
            capture_output=True, text=True,
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("BUDGET OK", result.stdout)
        self.assertNotIn("PENDING", result.stdout)
        loaded = ci_budget.load_baseline(REPO_ROOT / "docs/ci/budget-baseline.json")
        self.assertEqual(len(loaded["pending"]), 0)
        history = ci_budget.load_history(REPO_ROOT / "docs/ci/budget-history.json")
        self.assertEqual(len(history), 1)
        self.assertEqual(history[0]["provenance"]["scope"], "local_host_not_ci")
        report = ci_budget.evaluate(loaded, history)
        self.assertEqual(report["status"], "ok")
        self.assertEqual(report["cells"]["full-macos"]["status"], "pass")
        self.assertEqual(report["cells"]["full-windows"]["status"], "pass")

    def test_append_run_records_provenance_and_accepts_timing_wrapper(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            history = root / "history.json"
            timings = root / "durations.json"
            timings.write_text(json.dumps({"durations_seconds": {"cell-a": 12.5}}), encoding="utf-8")
            provenance = root / "provenance.json"
            provenance.write_text(json.dumps({"scope": "local_host_not_ci", "host": "test"}), encoding="utf-8")
            result = subprocess.run(
                [sys.executable, str(SCRIPT_DIR / "ci_budget.py"), "append-run",
                 "--history", str(history), "--run-id", "local-test",
                 "--durations", f"@{timings}", "--provenance", f"@{provenance}"],
                capture_output=True, text=True,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            data = json.loads(history.read_text(encoding="utf-8"))
            self.assertEqual(data["runs"][0]["durations_seconds"], {"cell-a": 12.5})
            self.assertEqual(data["runs"][0]["provenance"]["scope"], "local_host_not_ci")

    def test_record_and_calibrate_set_measured_baselines(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "baseline.json"
            path.write_text(json.dumps({
                "schema_version": 1,
                "measurement_status": "pending_first_live_ci_calibration",
                "window": 5,
                "limit_ratio": 1.2,
                "consecutive_failures": 2,
                "cells": {
                    "cell-a": {"status": "pending_measurement", "baseline_seconds": None},
                    "cell-b": {"status": "pending_measurement", "baseline_seconds": None},
                },
            }), encoding="utf-8")
            provenance = Path(directory) / "provenance.json"
            provenance.write_text(json.dumps({"scope": "local_host_not_ci", "host": "test-host"}), encoding="utf-8")
            result = subprocess.run(
                [sys.executable, str(SCRIPT_DIR / "ci_budget.py"), "record",
                 "--baseline", str(path), "--cell", "cell-a", "--seconds", "42.5",
                 "--runner", "ubuntu-latest", "--source", "first_live_ci",
                 "--provenance", f"@{provenance}"],
                capture_output=True, text=True,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            data = json.loads(path.read_text(encoding="utf-8"))
            self.assertEqual(data["cells"]["cell-a"]["status"], "measured")
            self.assertEqual(data["cells"]["cell-a"]["baseline_seconds"], 42.5)
            self.assertEqual(data["cells"]["cell-a"]["runner"], "ubuntu-latest")
            self.assertEqual(data["cells"]["cell-a"]["provenance"]["scope"], "local_host_not_ci")
            self.assertEqual(data["measurement_status"], "pending_first_live_ci_calibration")
            timings = Path(directory) / "timings.json"
            timings.write_text(json.dumps({"durations_seconds": {"cell-a": 42.5, "cell-b": 55.0}}), encoding="utf-8")
            calibrated = subprocess.run(
                [sys.executable, str(SCRIPT_DIR / "ci_budget.py"), "calibrate",
                 "--baseline", str(path), "--timings", str(timings), "--source", "first_live_ci"],
                capture_output=True, text=True,
            )
            self.assertEqual(calibrated.returncode, 0, calibrated.stderr)
            data = json.loads(path.read_text(encoding="utf-8"))
            self.assertEqual(data["measurement_status"], "measured")
            self.assertEqual(data["cells"]["cell-b"]["status"], "measured")
            self.assertEqual(data["cells"]["cell-b"]["baseline_seconds"], 55.0)

    def matrix_job(
        self,
        cell: str,
        seconds: float,
        *,
        conclusion: str = "success",
        status: str = "completed",
        offset_minutes: int = 0,
        steps: list[dict] | None = None,
    ) -> dict:
        started = dt.datetime(2026, 12, 25, 1, 0, tzinfo=dt.timezone.utc) + dt.timedelta(minutes=offset_minutes)
        completed = started + dt.timedelta(seconds=seconds)
        if steps is None:
            step_conclusion = "success" if conclusion == "success" else "failure"
            steps = [{
                "name": "Run matrix cell",
                "status": "completed",
                "conclusion": step_conclusion,
            }]
        return {
            "name": f"profile-matrix {cell}",
            "status": status,
            "conclusion": conclusion,
            "started_at": started.isoformat().replace("+00:00", "Z"),
            "completed_at": completed.isoformat().replace("+00:00", "Z"),
            "steps": steps,
        }

    def fetch_history(
        self,
        workflow_runs: list[dict],
        jobs_by_run: dict[str, list[dict]],
        current: Path,
        out: Path,
    ) -> int:
        def fake_get(url: str, token: str) -> dict:
            del token
            if "/jobs?" in url:
                run_id = url.split("/actions/runs/", 1)[1].split("/jobs", 1)[0]
                return {"jobs": jobs_by_run.get(run_id, [])}
            return {"workflow_runs": workflow_runs}

        with mock.patch.object(ci_budget, "github_get", side_effect=fake_get):
            return ci_budget.main([
                "fetch-github-history",
                "--repo", "example/repo",
                "--workflow", "ci.yml",
                "--token", "test-token",
                "--limit", "20",
                "--current", str(current),
                "--out", str(out),
            ])

    def test_fetch_history_keeps_only_successful_matrix_cell_jobs(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            current = root / "current.json"
            current.write_text(json.dumps({
                "run_id": "103",
                "started_at": "2026-12-25T05:00:00Z",
                "durations_seconds": {"full-windows": 1000.0},
            }), encoding="utf-8")
            out = root / "history.json"
            workflow_runs = [
                {"id": 103, "run_started_at": "2026-12-25T05:00:00Z"},
                {"id": 102, "run_started_at": "2026-12-25T04:00:00Z"},
                {"id": 101, "run_started_at": "2026-12-25T03:00:00Z"},
                {"id": 100, "run_started_at": "2026-12-25T02:00:00Z"},
            ]
            jobs_by_run = {
                "103": [
                    self.matrix_job("full-windows", 31.0, conclusion="cancelled"),
                ],
                "102": [
                    self.matrix_job("full-windows", 65.0, conclusion="failure"),
                    self.matrix_job("full-linux", 500.0),
                    {"name": "gates", "status": "completed", "conclusion": "failure"},
                ],
                "101": [
                    self.matrix_job("full-windows", 31.0, conclusion="cancelled"),
                    self.matrix_job("controller-android", 17.0, conclusion="cancelled", offset_minutes=1),
                ],
                "100": [
                    self.matrix_job("full-windows", 840.0),
                    self.matrix_job("full-linux", 500.0, offset_minutes=1),
                    self.matrix_job("macOS batch", 600.0, offset_minutes=2),
                ],
            }
            rc = self.fetch_history(workflow_runs, jobs_by_run, current, out)
            self.assertEqual(rc, 0)
            data = json.loads(out.read_text(encoding="utf-8"))
            runs = {run["run_id"]: run["durations_seconds"] for run in data["runs"]}
            self.assertEqual(set(runs), {"100", "102", "103"})
            self.assertEqual(runs["100"], {"full-windows": 840.0, "full-linux": 500.0})
            self.assertEqual(runs["102"], {"full-linux": 500.0})
            self.assertNotIn("101", runs)
            # The current run's collected timing artifacts are appended even when
            # its historical job entries were canceled or failed.
            self.assertEqual(runs["103"], {"full-windows": 1000.0})

    def test_fetch_history_skips_malformed_timestamp_with_warning(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            current = root / "current.json"
            current.write_text(json.dumps({
                "run_id": "202",
                "started_at": "2026-12-25T05:00:00Z",
                "durations_seconds": {"cell-a": 1000.0},
            }), encoding="utf-8")
            out = root / "history.json"
            workflow_runs = [
                {"id": 202, "run_started_at": "2026-12-25T05:00:00Z"},
                {"id": 201, "run_started_at": "2026-12-25T04:00:00Z"},
                {"id": 200, "run_started_at": "2026-12-25T03:00:00Z"},
            ]
            good = self.matrix_job("full-windows", 840.0)
            bad_iso = self.matrix_job("full-linux", 500.0, offset_minutes=1)
            bad_iso["completed_at"] = "not-a-timestamp"
            bad_type = self.matrix_job("relay-server", 90.0, offset_minutes=2)
            bad_type["started_at"] = 1700000000
            jobs_by_run = {
                "202": [],
                "201": [good, bad_iso],
                "200": [bad_type],
            }
            stderr = io.StringIO()
            with contextlib.redirect_stderr(stderr):
                rc = self.fetch_history(workflow_runs, jobs_by_run, current, out)
            self.assertEqual(rc, 0)
            data = json.loads(out.read_text(encoding="utf-8"))
            runs = {run["run_id"]: run["durations_seconds"] for run in data["runs"]}
            self.assertEqual(set(runs), {"201", "202"})
            # A malformed timestamp skips only its own job; the other cell in
            # the same run is retained and the fetch still succeeds.
            self.assertEqual(runs["201"], {"full-windows": 840.0})
            self.assertEqual(runs["202"], {"cell-a": 1000.0})
            warning = stderr.getvalue()
            self.assertIn("WARNING", warning)
            self.assertIn("full-linux", warning)
            self.assertIn("relay-server", warning)
            self.assertIn("timestamp", warning)

    def test_fetch_history_excludes_success_job_with_failed_cell_step(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            current = root / "current.json"
            current.write_text(json.dumps({
                "run_id": "current",
                "started_at": "2026-12-25T05:00:00Z",
                "durations_seconds": {"cell-a": 1000.0},
            }), encoding="utf-8")
            out = root / "history.json"
            workflow_runs = [
                {"id": "current", "run_started_at": "2026-12-25T05:00:00Z"},
                {"id": "failed-step", "run_started_at": "2026-12-25T04:00:00Z"},
                {"id": "early-fail", "run_started_at": "2026-12-25T03:00:00Z"},
                {"id": "good", "run_started_at": "2026-12-25T02:00:00Z"},
            ]
            failed_step = self.matrix_job(
                "controller-linux",
                30.0,
                conclusion="success",
                steps=[
                    {"name": "Install client dependencies", "status": "completed", "conclusion": "success"},
                    {"name": "Run matrix cell", "status": "completed", "conclusion": "failure"},
                    {"name": "Upload cell artifact and timing", "status": "completed", "conclusion": "success"},
                ],
            )
            early_fail = self.matrix_job(
                "agent-linux",
                20.0,
                conclusion="success",
                steps=[
                    {"name": "Install client dependencies", "status": "completed", "conclusion": "failure"},
                    {"name": "Run matrix cell", "status": "completed", "conclusion": "skipped"},
                ],
            )
            good = self.matrix_job("cell-a", 900.0)
            jobs_by_run = {
                "current": [],
                "failed-step": [failed_step],
                "early-fail": [early_fail],
                "good": [good],
            }
            rc = self.fetch_history(workflow_runs, jobs_by_run, current, out)
            self.assertEqual(rc, 0)
            data = json.loads(out.read_text(encoding="utf-8"))
            runs = {run["run_id"]: run["durations_seconds"] for run in data["runs"]}
            # Jobs reported as successful at job level because of
            # continue-on-error are still excluded when the cell step failed or
            # was skipped; a genuine cell run remains sampled.
            self.assertEqual(set(runs), {"current", "good"})
            self.assertEqual(runs["good"], {"cell-a": 900.0})
            self.assertEqual(runs["current"], {"cell-a": 1000.0})

    def test_fetch_history_accepts_success_job_without_steps_compat(self) -> None:
        job = self.matrix_job("cell-a", 850.0)
        del job["steps"]
        measured = ci_budget.successful_matrix_job_duration(job)
        self.assertEqual(measured, ("cell-a", 850.0))

    def test_canceled_and_early_failed_runs_do_not_skew_recent_median(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            current = root / "current.json"
            current.write_text(json.dumps({
                "run_id": "current",
                "started_at": "2026-12-25T20:00:00Z",
                "durations_seconds": {"cell-a": 1000.0},
            }), encoding="utf-8")
            out = root / "history.json"
            workflow_runs = [
                {"id": "current", "run_started_at": "2026-12-25T20:00:00Z"},
                {"id": "failed", "run_started_at": "2026-12-25T19:00:00Z"},
                {"id": "canceled", "run_started_at": "2026-12-25T18:00:00Z"},
            ]
            jobs_by_run = {
                "current": [],
                "failed": [self.matrix_job("cell-a", 65.0, conclusion="failure")],
                "canceled": [self.matrix_job("cell-a", 31.0, conclusion="cancelled")],
            }
            valid = [1000.0, 1000.0, 800.0, 820.0, 840.0]
            for index, seconds in enumerate(valid):
                run_id = f"ok-{index}"
                workflow_runs.append({"id": run_id, "run_started_at": f"2026-12-25T1{index}:00:00Z"})
                jobs_by_run[run_id] = [self.matrix_job("cell-a", seconds, offset_minutes=index)]
            rc = self.fetch_history(workflow_runs, jobs_by_run, current, out)
            self.assertEqual(rc, 0)
            baseline = {
                "cells": {"cell-a": {"status": "measured", "baseline_seconds": 800.0}},
                "window": 5,
                "ratio": 1.2,
                "consecutive": 2,
            }
            history = ci_budget.load_history(out)
            report = ci_budget.evaluate(baseline, history)
            cell = report["cells"]["cell-a"]
            self.assertEqual(cell["status"], "pass")
            event = cell["events"][-1]
            self.assertEqual(event["run_id"], "current")
            self.assertEqual(event["reference_source"], "recent-5-median")
            self.assertAlmostEqual(event["reference_seconds"], 840.0)
            self.assertAlmostEqual(event["limit_seconds"], 1008.0)
            self.assertFalse(event["over"])
            # Without the filter the invalid short durations occupy the window
            # and reduce the reference to 800s (limit 960s), wrongly failing.
            unfiltered = [
                {"run_id": f"ok-{index}", "durations_seconds": {"cell-a": seconds}}
                for index, seconds in enumerate(valid)
            ] + [
                {"run_id": "canceled", "durations_seconds": {"cell-a": 31.0}},
                {"run_id": "failed", "durations_seconds": {"cell-a": 65.0}},
                {"run_id": "current", "durations_seconds": {"cell-a": 1000.0}},
            ]
            skewed = ci_budget.evaluate(baseline, unfiltered)
            skewed_event = skewed["cells"]["cell-a"]["events"][-1]
            self.assertAlmostEqual(skewed_event["reference_seconds"], 800.0)
            self.assertAlmostEqual(skewed_event["limit_seconds"], 960.0)
            self.assertTrue(skewed_event["over"])


class ProfileMatrixTests(unittest.TestCase):
    def test_contract_and_runner_split_cover_required_groups(self) -> None:
        result = subprocess.run(
            [sys.executable, str(SCRIPT_DIR / "run_profile_matrix.py"), "--validate-contract", "--root", str(REPO_ROOT)],
            capture_output=True, text=True,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("19 cells", result.stdout)
        self.assertIn("19 runner assignments", result.stdout)
        split = json.loads((REPO_ROOT / "scripts/ci/runner_split.json").read_text(encoding="utf-8"))
        self.assertEqual(len(split["cells"]), 19)
        groups = {
            group
            for entry in split["cells"].values()
            for group in entry.get("groups", [entry["group"]])
        }
        required = {"Windows", "macOS", "Linux", "Android", "iOS", "Web", "Server"}
        self.assertTrue(required <= groups, (required, groups))
        matrix = subprocess.run(
            [sys.executable, str(SCRIPT_DIR / "run_profile_matrix.py"), "--github-matrix", "--root", str(REPO_ROOT)],
            capture_output=True, text=True,
        )
        self.assertEqual(matrix.returncode, 0, matrix.stderr)
        include = json.loads(matrix.stdout)["include"]
        self.assertEqual(len(include), 19)
        for row in include:
            self.assertEqual(split["cells"][row["cell"]]["runner"], row["runner"])

    def test_tampered_contract_fails(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory) / "repo"
            shutil.copytree(REPO_ROOT, root, ignore=ignore_dirs)
            target = root / "scripts/ci/runner_split.json"
            split = json.loads(target.read_text(encoding="utf-8"))
            split["cells"]["full-macos"]["runner"] = "windows-latest"
            target.write_text(json.dumps(split), encoding="utf-8")
            result = subprocess.run(
                [sys.executable, str(root / "scripts/ci/run_profile_matrix.py"),
                 "--validate-contract", "--root", str(root)],
                capture_output=True, text=True,
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("FAIL", result.stderr)

    def run_collector(
        self,
        root: Path,
        cell: str,
        seed: Path,
        frontend_bundle: Path,
        dist: Path,
        manifest: Path | None,
        dep_info: Path | None,
        binary: Path,
        out: Path,
    ) -> subprocess.CompletedProcess[str]:
        command = [
            sys.executable, str(SCRIPT_DIR / "collect_build_artifacts.py"),
            "--root", str(root), "--cell", cell,
            "--seed-json", str(seed),
            "--frontend-bundle", str(frontend_bundle),
            "--frontend-dist", str(dist),
            "--binary", str(binary),
            "--out", str(out),
        ]
        if manifest is not None:
            command.extend(["--frontend-manifest", str(manifest)])
        if dep_info is not None:
            command.extend(["--dep-info", str(dep_info)])
        return subprocess.run(command, capture_output=True, text=True)

    def test_collector_preserves_all_frontend_artifacts_and_fails_empty_binary(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            seed = root / "seed.json"
            seed.write_text(json.dumps({
                "units": [
                    ["media.audio", "Host"],
                    ["media.audio", "Controller"],
                    ["session.view-only", "Host"],
                ]
            }), encoding="utf-8")
            frontend_bundle = root / "frontend.json"
            frontend_bundle.write_text(json.dumps({"artifacts": [
                {
                    "kind": "chunk",
                    "name": "audio.js",
                    "content": "module:media.audio entry:client/src/modules/entries/app-remote.tsx",
                },
                {
                    "kind": "chunk",
                    "name": "leaked-files-manager.js",
                    "content": "module:files.manager entry:client/src/modules/entries/files-manager.tsx",
                },
                {
                    "kind": "chunk",
                    "name": "shared-index.js",
                    "content": "file:shared-index.js",
                },
            ]}), encoding="utf-8")
            dist = root / "dist"
            dist.mkdir()
            manifest = root / "module-chunks.json"
            manifest.write_text(json.dumps({
                "boundaries": [{"module": "media.audio", "present": True}],
                "files": ["audio.js", "leaked-files-manager.js", "shared-index.js"],
                "chunkSources": [
                    {
                        "file": "shared-index.js",
                        "sources": ["client/src/lib/mic-encoder.ts", "client/src/lib/audio.ts"],
                    }
                ],
            }), encoding="utf-8")
            dep_info = root / "rete.d"
            dep_info.write_text(
                "rete: client/src-tauri/src/host/audio/mod.rs client/src-tauri/src/main.rs\n",
                encoding="utf-8",
            )
            binary = root / "rete"
            binary.write_bytes(b"binary rete-mic marker")
            out = root / "bundle.json"
            result = self.run_collector(
                REPO_ROOT, "test-no-mic-macos", seed, frontend_bundle, dist,
                manifest, dep_info, binary, out,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            bundle = json.loads(out.read_text(encoding="utf-8"))
            names = {(item["kind"], item["name"]) for item in bundle["artifacts"]}
            self.assertIn(("symbol", "media.audio@Host"), names)
            self.assertIn(("symbol", "media.audio@Controller"), names)
            self.assertIn(("symbol", "session.view-only@Host"), names)
            self.assertIn(("string", "rete-mic"), names)
            self.assertIn(("chunk", "leaked-files-manager.js"), names)
            self.assertIn(("chunk", "shared-index.js"), names)
            self.assertIn(("string", "client/src-tauri/src/host/audio"), names)
            self.assertTrue(any(kind == "permission" for kind, _ in names))
            # Excluded media.mic code hidden in a non-boundary shared chunk is caught.
            self.assertTrue(any(
                item.get("kind") == "string"
                and item.get("name") == "client/src/lib/mic-encoder.ts"
                and item.get("content") == "media.mic"
                for item in bundle["artifacts"]
            ))
            module_dir = REPO_ROOT / "crates/rete-module/scripts"
            if str(module_dir) not in sys.path:
                sys.path.insert(0, str(module_dir))
            import m0_17_harness as harness  # noqa: E402
            oracle = harness.load_oracle(harness.default_oracle())
            cell = next(c for c in oracle["cells"] if c["id"] == "test-no-mic-macos")
            manifests = harness.load_manifests(harness.default_manifests())
            tokens = harness.build_token_index(manifests)
            inspection = harness.inspect_bundle(cell, bundle, manifests, tokens)
            self.assertTrue(any(
                violation.get("type") == "excluded_artifact"
                and "media.mic" in violation.get("owners", [])
                for violation in inspection["violations"]
            ), inspection["violations"])

            empty = root / "empty-binary"
            empty.write_bytes(b"")
            failed_empty = self.run_collector(
                REPO_ROOT, "test-no-mic-macos", seed, frontend_bundle, dist,
                manifest, dep_info, empty, out,
            )
            self.assertNotEqual(failed_empty.returncode, 0)
            self.assertIn("empty", failed_empty.stderr.lower())
            missing = root / "missing-binary"
            failed_missing = self.run_collector(
                REPO_ROOT, "test-no-mic-macos", seed, frontend_bundle, dist,
                manifest, dep_info, missing, out,
            )
            self.assertNotEqual(failed_missing.returncode, 0)
            self.assertIn("missing", failed_missing.stderr.lower())

    def test_collector_container_ownership_keeps_excluded_paths_visible(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            module_dir = REPO_ROOT / "crates/rete-module/scripts"
            if str(module_dir) not in sys.path:
                sys.path.insert(0, str(module_dir))
            import m0_17_harness as harness  # noqa: E402

            oracle = harness.load_oracle(harness.default_oracle())
            cell = next(c for c in oracle["cells"] if c["id"] == "agent-macos")
            seed = root / "seed.json"
            seed.write_text(json.dumps({"units": cell["expected_units"]}), encoding="utf-8")
            frontend_bundle = root / "frontend.json"
            frontend_bundle.write_text(json.dumps({"artifacts": [
                {
                    "kind": "chunk",
                    "name": "terminal-agent.js",
                    "content": "module:terminal entry:client/src/modules/entries/terminal-agent.tsx",
                },
            ]}), encoding="utf-8")
            dist = root / "dist"
            dist.mkdir()
            (dist / "terminal-agent.js").write_text(
                'const moduleId = "terminal";',
                encoding="utf-8",
            )
            manifest = root / "module-chunks.json"
            manifest.write_text(json.dumps({
                "boundaries": [{
                    "module": "terminal",
                    "present": True,
                    "entry": "terminal-agent",
                    "files": ["terminal-agent.js"],
                }],
                "files": ["terminal-agent.js"],
                "chunkSources": [{
                    "file": "terminal-agent.js",
                    "sources": [
                        "client/src/App.tsx",
                        "client/src/components/TerminalView.tsx",
                        "client/src/lib/ack.ts",
                        "client/src/modules/entries/terminal-agent.tsx",
                    ],
                }],
            }), encoding="utf-8")
            dep_info = root / "rete.d"
            dep_info.write_text(
                "rete: client/src-tauri/src/lib.rs"
                " client/src-tauri/src/window_size.rs"
                " client/src-tauri/src/host/mod.rs"
                " client/src-tauri/src/host/terminal/mod.rs"
                " client/src-tauri/src/host/mic/mod.rs"
                " client/src-tauri/src/host/gate.rs"
                " client/src-tauri/src/config.rs"
                " crates/rete-link/src/lib.rs"
                " crates/rete-link/src/host/terminal.rs"
                " crates/rete-proto/src/lib.rs"
                " crates/rete-proto/src/terminal.rs\n",
                encoding="utf-8",
            )
            binary = root / "rete"
            binary.write_bytes(b"compiled agent binary")
            out = root / "bundle.json"
            result = self.run_collector(
                REPO_ROOT, "agent-macos", seed, frontend_bundle, dist,
                manifest, dep_info, binary, out,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            bundle = json.loads(out.read_text(encoding="utf-8"))
            strings = {
                item["name"]: item["content"]
                for item in bundle["artifacts"]
                if item["kind"] == "string"
            }
            # Containers own only residual compiled files, never nested owners.
            self.assertEqual(strings["client/src-tauri/src"], "core.ui-shell")
            self.assertEqual(strings["client/src-tauri/src/lib.rs"], "core.host core.ui-shell")
            self.assertEqual(strings["client/src-tauri/src/host"], "core.host")
            self.assertEqual(strings["client/src-tauri/src/host/mic"], "media.mic")
            self.assertEqual(strings["client/src/lib"], "core.controller")
            self.assertEqual(strings["client/src"], "core.ui-shell")
            self.assertEqual(strings["crates/rete-proto/src/terminal.rs"], "core.proto terminal")
            symbols = {
                item["name"]
                for item in bundle["artifacts"]
                if item["kind"] == "symbol"
            }
            for module in ("core.host", "core.identity", "core.link", "core.proto", "terminal"):
                self.assertIn(f"{module}@Agent", symbols)
            manifests = harness.load_manifests(harness.default_manifests())
            tokens = harness.build_token_index(manifests)
            inspection = harness.inspect_bundle(cell, bundle, manifests, tokens)
            self.assertEqual(inspection["observed_units"], set(map(tuple, cell["expected_units"])))
            violations = {
                (item.get("name"), tuple(item.get("owners", [])))
                for item in inspection["violations"]
                if item.get("type") == "excluded_artifact"
            }
            self.assertIn(("client/src-tauri/src", ("core.ui-shell",)), violations)
            self.assertIn(("client/src-tauri/src/host/mic", ("media.mic",)), violations)
            self.assertIn(("client/src/lib", ("core.controller",)), violations)
            self.assertIn(("client/src", ("core.ui-shell",)), violations)
            shared_names = {
                item["name"] for item in inspection["shared_retained_classified"]
            }
            self.assertIn("client/src-tauri/src/lib.rs", shared_names)
            self.assertNotIn("client/src-tauri/src", shared_names)
            self.assertNotIn("client/src/lib", shared_names)

    def test_collector_shared_container_file_does_not_evidence_sibling_modules(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            seed = root / "seed.json"
            seed.write_text(json.dumps({"units": [
                ["display.virtual", "Host"],
                ["display.privacy", "Host"],
                ["display.topology", "Host"],
            ]}), encoding="utf-8")
            frontend_bundle = root / "frontend.json"
            frontend_bundle.write_text(json.dumps({"artifacts": [
                {"kind": "chunk", "name": "app.js", "content": "file:app.js"},
            ]}), encoding="utf-8")
            dist = root / "dist"
            dist.mkdir()
            (dist / "app.js").write_text("const unrelated = 'value';", encoding="utf-8")
            manifest = root / "module-chunks.json"
            manifest.write_text(json.dumps({
                "boundaries": [],
                "files": ["app.js"],
                "chunkSources": [],
            }), encoding="utf-8")
            binary = root / "rete"
            binary.write_bytes(b"compiled full binary")
            out = root / "bundle.json"
            dep_info = root / "rete.d"

            def collect(paths: list[str]) -> tuple[set[str], dict[str, str]]:
                dep_info.write_text(
                    "rete: " + " ".join(paths) + "\n",
                    encoding="utf-8",
                )
                result = self.run_collector(
                    REPO_ROOT, "full-macos", seed, frontend_bundle, dist,
                    manifest, dep_info, binary, out,
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                bundle = json.loads(out.read_text(encoding="utf-8"))
                symbols = {
                    item["name"]
                    for item in bundle["artifacts"]
                    if item["kind"] == "symbol"
                }
                strings = {
                    item["name"]: item["content"]
                    for item in bundle["artifacts"]
                    if item["kind"] == "string"
                }
                return symbols, strings

            container_root = "client/src-tauri/src/host/virtual_display/mod.rs"
            symbols, strings = collect([container_root])
            # Display.virtual's own implementation is compiled, so only that
            # module is evidenced; privacy/topology must not inherit evidence
            # from the shared historical container directory.
            self.assertIn("display.virtual@Host", symbols)
            self.assertNotIn("display.privacy@Host", symbols)
            self.assertNotIn("display.topology@Host", symbols)
            self.assertEqual(strings[container_root], "display.virtual")
            self.assertNotIn("client/src-tauri/src/host/virtual_display", strings)

            privacy_file = "client/src-tauri/src/host/virtual_display/curtain.rs"
            symbols, strings = collect([container_root, privacy_file])
            self.assertIn("display.privacy@Host", symbols)
            self.assertNotIn("display.topology@Host", symbols)
            self.assertEqual(strings[privacy_file], "display.privacy")

            topology_file = "client/src-tauri/src/host/virtual_display/topology.rs"
            symbols, strings = collect([container_root, privacy_file, topology_file])
            self.assertIn("display.topology@Host", symbols)
            self.assertEqual(strings[topology_file], "display.topology")

    def test_collector_module_evidence_requires_exclusive_path(self) -> None:
        import collect_build_artifacts as collector  # noqa: E402

        module = {"role_code_paths": {"host": ["shared/container/"]}}
        declared = {"shared/container/": {"alpha", "beta"}}
        self.assertFalse(collector.module_evidence(
            "alpha", module,
            {"shared/container/impl.rs"}, set(), set(), declared,
        ))
        exclusive_module = {
            "role_code_paths": {
                "host": ["shared/container/", "alpha/src/impl.rs"],
            },
        }
        declared_with_exclusive = {
            **declared,
            "alpha/src/impl.rs": {"alpha"},
        }
        self.assertTrue(collector.module_evidence(
            "alpha", exclusive_module,
            {"shared/container/impl.rs", "alpha/src/impl.rs"},
            set(), set(), declared_with_exclusive,
        ))
        self.assertFalse(collector.module_evidence(
            "alpha", exclusive_module,
            {"shared/container/impl.rs"},
            set(), set(), declared_with_exclusive,
        ))

    def test_collector_stub_route_boundary_requires_implementation_evidence(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            seed = root / "seed.json"
            seed.write_text(json.dumps({"units": [
                ["core.host", "Agent"],
                ["terminal", "Agent"],
            ]}), encoding="utf-8")
            frontend_bundle = root / "frontend.json"
            frontend_bundle.write_text(json.dumps({"artifacts": [
                {
                    "kind": "chunk",
                    "name": "terminal-agent.js",
                    "content": "module:terminal entry:client/src/modules/entries/terminal-agent.tsx",
                },
            ]}), encoding="utf-8")
            dist = root / "dist"
            dist.mkdir()
            (dist / "terminal-agent.js").write_text(
                'data-module-id="terminal" data-terminal-host="true";',
                encoding="utf-8",
            )
            manifest = root / "module-chunks.json"
            base_manifest = {
                "boundaries": [{
                    "module": "terminal",
                    "present": True,
                    "entry": "terminal-agent",
                    "files": ["terminal-agent.js"],
                }],
                "files": ["terminal-agent.js"],
                "chunkSources": [{
                    "file": "terminal-agent.js",
                    "sources": ["client/src/modules/entries/terminal-agent.tsx"],
                }],
            }
            manifest.write_text(json.dumps(base_manifest), encoding="utf-8")
            dep_info = root / "rete.d"
            dep_info.write_text(
                "rete: client/src-tauri/src/host/mod.rs"
                " crates/rete-proto/src/terminal.rs\n",
                encoding="utf-8",
            )
            binary = root / "rete"
            binary.write_bytes(b"compiled agent binary")
            out = root / "bundle.json"
            stub_result = self.run_collector(
                REPO_ROOT, "agent-macos", seed, frontend_bundle, dist,
                manifest, dep_info, binary, out,
            )
            self.assertEqual(stub_result.returncode, 0, stub_result.stderr)
            stub_bundle = json.loads(out.read_text(encoding="utf-8"))
            symbols = {
                item["name"]
                for item in stub_bundle["artifacts"]
                if item["kind"] == "symbol"
            }
            self.assertIn("core.host@Agent", symbols)
            self.assertNotIn("terminal@Agent", symbols)

            module_dir = REPO_ROOT / "crates/rete-module/scripts"
            if str(module_dir) not in sys.path:
                sys.path.insert(0, str(module_dir))
            import m0_17_harness as harness  # noqa: E402
            oracle = harness.load_oracle(harness.default_oracle())
            cell = next(c for c in oracle["cells"] if c["id"] == "agent-macos")
            manifests = harness.load_manifests(harness.default_manifests())
            tokens = harness.build_token_index(manifests)
            stub_inspection = harness.inspect_bundle(cell, stub_bundle, manifests, tokens)
            self.assertNotIn(("terminal", "Agent"), stub_inspection["observed_units"])
            self.assertNotIn(("terminal", "Agent"), stub_inspection["positive_by_unit"])

            # Bundling a declared terminal implementation file restores evidence
            # while the route boundary entry remains the lightweight stub.
            manifest.write_text(json.dumps({
                **base_manifest,
                "chunkSources": [{
                    "file": "terminal-agent.js",
                    "sources": [
                        "client/src/modules/entries/terminal-agent.tsx",
                        "client/src/components/TerminalView.tsx",
                    ],
                }],
            }), encoding="utf-8")
            implemented_result = self.run_collector(
                REPO_ROOT, "agent-macos", seed, frontend_bundle, dist,
                manifest, dep_info, binary, out,
            )
            self.assertEqual(implemented_result.returncode, 0, implemented_result.stderr)
            implemented = json.loads(out.read_text(encoding="utf-8"))
            implemented_symbols = {
                item["name"]
                for item in implemented["artifacts"]
                if item["kind"] == "symbol"
            }
            self.assertIn("terminal@Agent", implemented_symbols)

    def test_collector_generic_word_does_not_create_false_marker(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            seed = root / "seed.json"
            seed.write_text(json.dumps({"units": [["core.host", "Host"]]}), encoding="utf-8")
            frontend_bundle = root / "frontend.json"
            frontend_bundle.write_text(json.dumps({"artifacts": [
                {"kind": "chunk", "name": "app.js", "content": "module:core.host"}
            ]}), encoding="utf-8")
            dist = root / "dist"
            dist.mkdir()
            (dist / "app.js").write_text("const host = 'media'; const core = 'session';", encoding="utf-8")
            manifest = root / "module-chunks.json"
            manifest.write_text(json.dumps({"boundaries": [], "files": ["app.js"]}), encoding="utf-8")
            dep_info = root / "rete.d"
            dep_info.write_text("rete: client/src-tauri/src/main.rs\n", encoding="utf-8")
            binary = root / "rete"
            binary.write_bytes(b"compiled")
            out = root / "bundle.json"
            result = self.run_collector(
                REPO_ROOT, "full-macos", seed, frontend_bundle, dist,
                manifest, dep_info, binary, out,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            bundle = json.loads(out.read_text(encoding="utf-8"))
            names = {(item["kind"], item["name"]) for item in bundle["artifacts"]}
            self.assertNotIn(("symbol", "core.host@Host"), names)
            self.assertIn(("chunk", "app.js"), names)

    def test_final_matrix_gate_enforces_gate_cells(self) -> None:
        module_dir = REPO_ROOT / "crates/rete-module/scripts"
        if str(module_dir) not in sys.path:
            sys.path.insert(0, str(module_dir))
        import test_m0_17_harness as fixture_helpers  # noqa: E402

        repo, oracle, manifests, _tokens = fixture_helpers.load_inputs()
        del repo
        with tempfile.TemporaryDirectory() as directory:
            artifacts = Path(directory) / "cells"
            for cell in oracle["cells"]:
                if cell["group"] != "build":
                    continue
                bundle = fixture_helpers.build_bundle(cell, manifests)
                path = artifacts / cell["id"] / "bundle.json"
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(json.dumps(bundle), encoding="utf-8")
            for cell_id in ("controller-android", "controller-ios"):
                path = artifacts / cell_id / "result.json"
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(json.dumps({
                    "cell_id": cell_id,
                    "binding_compile_status": "pass",
                }), encoding="utf-8")
            out = Path(directory) / "report.json"
            command = [
                sys.executable, str(SCRIPT_DIR / "run_profile_matrix.py"),
                "--final", "--root", str(REPO_ROOT),
                "--artifacts-root", str(artifacts),
                "--out", str(out), "--enforce-gate", "--seed-freeze-verified",
            ]
            result = subprocess.run(command, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            report = json.loads(out.read_text(encoding="utf-8"))
            self.assertEqual(report["summary"]["gate_cells"], 6)
            self.assertEqual(report["summary"]["gate_pass"], 6)
            self.assertEqual(report["evidence_status"], "gate_evidence")
            self.assertTrue(report["enforce_gate"]["ok"])

            # Without seed-freeze verification the same final report is provisional only.
            provisional_out = Path(directory) / "provisional.json"
            provisional_command = [
                sys.executable, str(SCRIPT_DIR / "run_profile_matrix.py"),
                "--final", "--root", str(REPO_ROOT),
                "--artifacts-root", str(artifacts),
                "--out", str(provisional_out), "--enforce-gate",
            ]
            provisional = subprocess.run(provisional_command, capture_output=True, text=True)
            self.assertEqual(provisional.returncode, 0, provisional.stdout + provisional.stderr)
            provisional_report = json.loads(provisional_out.read_text(encoding="utf-8"))
            self.assertEqual(provisional_report["evidence_status"], "provisional_not_gate_evidence")
            self.assertFalse(any(cell["counts_as_gate_pass"] for cell in provisional_report["cells"]))

            # Tamper with one gate cell: an excluded action leaks into test-no-terminal-macos.
            cell = next(c for c in oracle["cells"] if c["id"] == "test-no-terminal-macos")
            bundle_path = artifacts / "test-no-terminal-macos" / "bundle.json"
            bundle = fixture_helpers.build_bundle(
                cell,
                manifests,
                extra_artifacts=[{"kind": "action", "name": "SetRemoteTerminal"}],
            )
            bundle_path.write_text(json.dumps(bundle), encoding="utf-8")
            failed = subprocess.run(command, capture_output=True, text=True)
            self.assertNotEqual(failed.returncode, 0)
            report = json.loads(out.read_text(encoding="utf-8"))
            self.assertEqual(report["enforce_gate"]["failures"], ["test-no-terminal-macos"])

    def test_cell_runner_rejects_wrong_runner_assignment(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            result = subprocess.run(
                [
                    sys.executable, str(SCRIPT_DIR / "run_matrix_cell.py"),
                    "--root", str(REPO_ROOT), "--cell", "full-windows",
                    "--runner-label", "ubuntu-latest", "--out-dir", directory,
                ],
                capture_output=True, text=True,
            )
            self.assertEqual(result.returncode, 2)
            self.assertIn("must run on windows-latest", result.stderr)

    def test_cell_runner_drops_global_cargo_target_dir(self) -> None:
        tracked = (
            "CARGO_TARGET_DIR", "RETE_PROFILE", "AIRHAND_PROFILE",
            "RETE_FEATURES", "AIRHAND_FEATURES",
        )
        previous = {name: os.environ.get(name) for name in tracked}
        os.environ["CARGO_TARGET_DIR"] = "/tmp/developer-global-target"
        os.environ["RETE_PROFILE"] = "agent"
        os.environ["AIRHAND_PROFILE"] = "agent"
        os.environ["RETE_FEATURES"] = "test-no-mic"
        os.environ["AIRHAND_FEATURES"] = "test-no-mic"
        try:
            env = run_matrix_cell.sanitized_env()
            for name in tracked:
                self.assertNotIn(name, env, name)
            explicit = run_matrix_cell.sanitized_env({
                "CARGO_TARGET_DIR": "/tmp/workspace-target",
                "RETE_PROFILE": "controller",
                "AIRHAND_PROFILE": "controller",
            })
            self.assertEqual(explicit["CARGO_TARGET_DIR"], "/tmp/workspace-target")
            self.assertEqual(explicit["RETE_PROFILE"], "controller")
            self.assertEqual(explicit["AIRHAND_PROFILE"], "controller")
        finally:
            for name, value in previous.items():
                if value is None:
                    os.environ.pop(name, None)
                else:
                    os.environ[name] = value

    def test_workflow_registers_all_gates_matrix_and_artifacts(self) -> None:
        workflow = (REPO_ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8")
        for token in (
            "run_gates.py",
            "test_ci_gates.py",
            "test_identity_single_source.py",
            "fromJSON(needs.matrix-plan.outputs.matrix)",
            "run_matrix_cell.py",
            "--enforce-gate",
            "--seed-freeze-verified",
            "needs: [matrix-plan, profile-matrix, profile-matrix-macos, gates]",
            "cell-macos-batch",
            "generate_sbom.py",
            "sbom-cyclonedx",
            "ci_budget.py",
            "actions/upload-artifact",
            "cargo test --workspace",
            "client/src-tauri/Cargo.toml --lib --locked",
            "web/Cargo.toml --locked",
            "baseline_ref",
            "npm test",
        ):
            self.assertIn(token, workflow, token)


class SubprocessEncodingTests(unittest.TestCase):
    def test_run_command_decodes_utf8_diagnostics_under_cp1252_locale(self) -> None:
        payload = "diagnostic \u044f \ud55c\uae00"
        script = (
            "import sys; payload = 'diagnostic \\u044f \\ud55c\\uae00'; "
            "sys.stdout.buffer.write((payload + '\\n').encode('utf-8')); "
            "sys.stderr.buffer.write(('err ' + payload + '\\n').encode('utf-8'))"
        )
        with mock.patch.object(
            subprocess, "_text_encoding", return_value="cp1252", create=True
        ):
            result = run_gates.run_command(
                REPO_ROOT, [sys.executable, "-c", script], timeout=60
            )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(payload, result.stdout)
        self.assertIn("err " + payload, result.stderr)

    def test_audited_subprocess_text_calls_specify_utf8(self) -> None:
        audited = (
            "scripts/ci/run_gates.py",
            "crates/rete-module/scripts/m0_17_harness.py",
            "scripts/ci/m0_gate_report.py",
            "scripts/test_string_guard.py",
            "scripts/ci/test_rename_readiness.py",
            "docs/prd/gen_inventory.py",
        )
        for rel in audited:
            tree = ast.parse((REPO_ROOT / rel).read_text(encoding="utf-8"))
            for node in ast.walk(tree):
                if not isinstance(node, ast.Call):
                    continue
                func = node.func
                if not (
                    isinstance(func, ast.Attribute)
                    and func.attr == "run"
                    and isinstance(func.value, ast.Name)
                    and func.value.id == "subprocess"
                ):
                    continue
                keywords = {kw.arg: kw.value for kw in node.keywords if kw.arg}
                text_kw = keywords.get("text")
                if not (isinstance(text_kw, ast.Constant) and text_kw.value is True):
                    continue
                where = f"{rel}:{node.lineno}"
                self.assertIn("encoding", keywords, where)
                self.assertEqual(
                    getattr(keywords["encoding"], "value", None), "utf-8", where
                )
                self.assertIn("errors", keywords, where)
                self.assertEqual(
                    getattr(keywords["errors"], "value", None), "replace", where
                )


if __name__ == "__main__":
    unittest.main()
