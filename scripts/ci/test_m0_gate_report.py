#!/usr/bin/env python3
"""Tests for the M0-21 gate report validator (scripts/ci/m0_gate_report.py)."""
from __future__ import annotations

import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts/ci/m0_gate_report.py"
REPORT = ROOT / "docs/prd/M0-gate-report.md"

SPEC = importlib.util.spec_from_file_location("m0_gate_report", SCRIPT)
report_check = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(report_check)

ARTIFACT_PATHS = (
    "crates/airhand-proto/tests/golden/appendix_d.json",
    "crates/airhand-link/bench-results/m0-18-session-start-latency.json",
    "client/src-tauri/bench-results/m0-18-desktop-session-start-latency.json",
    "docs/ci/budget-baseline.json",
    "docs/ci/budget-history.json",
    "crates/airhand-module/reports/m0-17-provisional-matrix.json",
)


def run_report_check(*args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, str(SCRIPT), "--root", str(ROOT), *args],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        env={**os.environ, "PYTHONUTF8": "1"},
    )


def replace_row_evidence(text: str, row_id: str, evidence: str) -> str:
    lines = text.splitlines()
    for index, line in enumerate(lines):
        if line.startswith(f"| {row_id} |"):
            cells = line.split("|")
            cells[-2] = f" {evidence} "
            lines[index] = "|".join(cells)
            return "\n".join(lines) + "\n"
    raise AssertionError(f"row not found: {row_id}")


class TempReportMixin:
    def write_report(self, text: str) -> Path:
        handle = tempfile.NamedTemporaryFile(
            "w", suffix=".md", encoding="utf-8", delete=False
        )
        handle.write(text)
        handle.close()
        path = Path(handle.name)
        self.addCleanup(path.unlink, missing_ok=True)
        return path


class ReportContractTests(TempReportMixin, unittest.TestCase):
    def test_checked_in_report_passes(self) -> None:
        proc = run_report_check()
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("OK: M0 gate report matches", proc.stdout)

    def test_missing_gate_row_fails(self) -> None:
        text = REPORT.read_text(encoding="utf-8")
        lines = [line for line in text.splitlines() if not line.startswith("| G1 |")]
        report = self.write_report("\n".join(lines) + "\n")
        proc = run_report_check("--report", str(report))
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("missing checklist row: G1", proc.stderr)

    def test_item_text_mismatch_fails(self) -> None:
        text = REPORT.read_text(encoding="utf-8")
        mutated = text.replace(
            "완료 게이트 ① 판정 결정표 테스트 전 셀 통과 (M0-07)",
            "완료 게이트 ① 판정 결정표 테스트 전 셀 통과",
        )
        proc = run_report_check("--report", str(self.write_report(mutated)))
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("G1: checklist item text differs", proc.stderr)

    def test_missing_evidence_fails(self) -> None:
        text = REPORT.read_text(encoding="utf-8")
        mutated = replace_row_evidence(text, "S1", "없음")
        proc = run_report_check("--report", str(self.write_report(mutated)))
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("S1: missing evidence marker", proc.stderr)

    def test_completion_claim_detector_recognizes_positive_claims(self) -> None:
        for variant in (
            "M0 완료.",
            "M0 완료. 게이트 전체 통과.",
            "M0는 완료되었다.",
            "M0 complete.",
            "All gates passed.",
            "M0 gates passed",
            "declare M0 complete",
            "M0 milestone completed",
        ):
            with self.subTest(variant=variant):
                self.assertTrue(report_check.completion_claims(variant), variant)

    def test_negative_completion_statements_are_allowed(self) -> None:
        allowed = (
            "M0 미완료 (M0 완료 선언 불가)",
            "M0 완료 선언이 아니며, 게이트 전체 통과 선언도 아니다.",
            "게이트 전체 통과나 M0 완료로 선언하지 않는다.",
            "M0는 완료되지 않았다.",
            "게이트 전부 통과되지 않았다.",
            "이 두 errata 미해소는 M0 완료를 막지 않고 게이트 보고서에 명시만 한다.",
            "M0 is not complete; all gates have not passed.",
        )
        for sentence in allowed:
            with self.subTest(sentence=sentence):
                self.assertEqual(report_check.completion_claims(sentence), [], sentence)

    def test_gate_status_must_follow_artifacts(self) -> None:
        text = REPORT.read_text(encoding="utf-8")
        lines = text.splitlines()
        for index, line in enumerate(lines):
            if line.startswith("| G4 |"):
                cells = line.split("|")
                cells[3] = " 차단 "
                lines[index] = "|".join(cells)
                break
        proc = run_report_check("--report", str(self.write_report("\n".join(lines) + "\n")))
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("G4 must be 증거 확보", proc.stderr)

    def test_missing_blocker_marker_fails(self) -> None:
        text = REPORT.read_text(encoding="utf-8").replace("1.042", "unknown")
        proc = run_report_check("--report", str(self.write_report(text)))
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("missing required report marker: 1.042", proc.stderr)

    def test_unknown_path_fails(self) -> None:
        text = REPORT.read_text(encoding="utf-8") + "\n`crates/airhand-module/src/nope.rs`\n"
        proc = run_report_check("--report", str(self.write_report(text)))
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("missing referenced path: crates/airhand-module/src/nope.rs", proc.stderr)

    def test_unknown_commit_fails(self) -> None:
        text = REPORT.read_text(encoding="utf-8") + "\n`deadbee`\n"
        proc = run_report_check("--report", str(self.write_report(text)))
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("unknown commit reference: deadbee", proc.stderr)

    def test_missing_ci_gate_id_fails(self) -> None:
        text = REPORT.read_text(encoding="utf-8").replace("`sbom`", "sbom")
        proc = run_report_check("--report", str(self.write_report(text)))
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("missing CI gate id in report: sbom", proc.stderr)


class ArtifactDriftTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        for rel in ARTIFACT_PATHS:
            destination = self.root / rel
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy(ROOT / rel, destination)
        self.text = REPORT.read_text(encoding="utf-8")

    def test_checklist_counts(self) -> None:
        gate, scope = report_check.parse_checklist(ROOT)
        self.assertEqual(len(gate), 6)
        self.assertEqual(len(scope), 14)

    def test_appendix_d_missing_row_fails(self) -> None:
        path = self.root / "crates/airhand-proto/tests/golden/appendix_d.json"
        data = json.loads(path.read_text(encoding="utf-8"))
        data["rows"].pop()
        path.write_text(json.dumps(data), encoding="utf-8")
        errors = report_check.check_appendix_d(self.root, self.text)
        self.assertTrue(any("row count is 11" in error for error in errors), errors)

    def test_m0_18_ratio_drift_fails(self) -> None:
        path = self.root / "crates/airhand-link/bench-results/m0-18-session-start-latency.json"
        data = json.loads(path.read_text(encoding="utf-8"))
        data["judgement"]["pooled_delta_over_after_rtt"] = 1.25
        path.write_text(json.dumps(data), encoding="utf-8")
        errors = report_check.check_m0_18_artifact(self.root, self.text)
        self.assertTrue(any("1.250" in error for error in errors), errors)

    def test_m0_18_synthetic_resolution_is_rejected(self) -> None:
        path = self.root / "crates/airhand-link/bench-results/m0-18-session-start-latency.json"
        data = json.loads(path.read_text(encoding="utf-8"))
        data["real_hardware_measurement"]["performed"] = True
        data["real_hardware_measurement"]["issue_13_close_blocked"] = False
        data["gate_decision_request"]["status"] = "RESOLVED"
        data["judgement"]["pass"] = True
        data["judgement"]["all_runs_pass"] = True
        path.write_text(json.dumps(data), encoding="utf-8")
        errors = report_check.check_m0_18_artifact(self.root, self.text)
        self.assertTrue(
            any("synthetic artifact must keep" in error for error in errors), errors
        )

    def test_m0_18_real_desktop_ratio_drift_fails(self) -> None:
        path = self.root / "client/src-tauri/bench-results/m0-18-desktop-session-start-latency.json"
        data = json.loads(path.read_text(encoding="utf-8"))
        data["judgement"]["pooled_delta_over_after_rtt"] = 0.9999
        path.write_text(json.dumps(data), encoding="utf-8")
        errors = report_check.check_m0_18_artifact(self.root, self.text)
        self.assertTrue(any("0.9999" in error for error in errors), errors)

    def test_m0_18_real_desktop_non_pass_is_rejected(self) -> None:
        path = self.root / "client/src-tauri/bench-results/m0-18-desktop-session-start-latency.json"
        data = json.loads(path.read_text(encoding="utf-8"))
        data["judgement"]["pass"] = False
        data["judgement"]["all_runs_pass"] = False
        path.write_text(json.dumps(data), encoding="utf-8")
        errors = report_check.check_m0_18_artifact(self.root, self.text)
        self.assertTrue(
            any("real Desktop artifact must record a PASS judgement" in error for error in errors),
            errors,
        )

    def test_m0_18_real_desktop_requires_video_capture_proof(self) -> None:
        path = self.root / "client/src-tauri/bench-results/m0-18-desktop-session-start-latency.json"
        data = json.loads(path.read_text(encoding="utf-8"))
        data["real_hardware_measurement"]["video_samples_verified"] = False
        path.write_text(json.dumps(data), encoding="utf-8")
        errors = report_check.check_m0_18_artifact(self.root, self.text)
        self.assertTrue(
            any("real capture video samples" in error for error in errors), errors
        )

    def test_m0_18_real_desktop_requires_remote_relay_residual(self) -> None:
        path = self.root / "client/src-tauri/bench-results/m0-18-desktop-session-start-latency.json"
        data = json.loads(path.read_text(encoding="utf-8"))
        data["real_hardware_measurement"]["remote_relay_performed"] = True
        data["real_hardware_measurement"]["m1_residual"] = ""
        path.write_text(json.dumps(data), encoding="utf-8")
        errors = report_check.check_m0_18_artifact(self.root, self.text)
        self.assertTrue(
            any("remote_relay_performed=false" in error for error in errors), errors
        )
        self.assertTrue(
            any("remote relay M1 residual" in error for error in errors), errors
        )

    def test_measured_baseline_rejects_pending_report_text(self) -> None:
        errors = report_check.check_budget_and_matrix(
            self.root, self.text + "\npending_first_live_ci_calibration\n"
        )
        self.assertTrue(any("budget baseline is measured" in error for error in errors), errors)

    def _partial_baseline(self, *, with_provenance: bool, mismatch: bool) -> dict:
        path = self.root / "docs/ci/budget-baseline.json"
        data = json.loads(path.read_text(encoding="utf-8"))
        for cell_id, cell in data["cells"].items():
            if cell_id == "full-macos":
                cell["status"] = "measured"
                cell["source"] = "local_host_measurement"
                cell["baseline_seconds"] = 10.0
                cell["measured_at"] = "2026-12-24T00:00:00Z"
                if with_provenance:
                    cell["provenance"] = {"scope": "local_host_not_ci"}
                else:
                    cell.pop("provenance", None)
            else:
                cell["status"] = "pending_measurement"
                cell["source"] = "pending_first_live_ci_calibration"
                cell["baseline_seconds"] = None
                cell["measured_at"] = None
                cell.pop("provenance", None)
        pending = sorted(cell for cell in data["cells"] if cell != "full-macos")
        if mismatch:
            pending.pop()
        data["measurement_status"] = "pending_first_live_ci_calibration"
        data["partial_local_measurement"] = {
            "measured_cells": ["full-macos"],
            "pending_cells": pending,
        }
        path.write_text(json.dumps(data), encoding="utf-8")
        return data

    def test_partial_local_baseline_requires_provenance(self) -> None:
        self._partial_baseline(with_provenance=False, mismatch=False)
        text = self.text + "\npending_first_live_ci_calibration local_host_measurement pending_measurement BUDGET PENDING\n"
        errors = report_check.check_budget_and_matrix(self.root, text)
        self.assertTrue(any("provenance.scope=local_host_not_ci" in error for error in errors), errors)

    def test_partial_local_baseline_pending_mismatch_fails(self) -> None:
        self._partial_baseline(with_provenance=True, mismatch=True)
        text = self.text + "\npending_first_live_ci_calibration local_host_measurement pending_measurement BUDGET PENDING\n"
        errors = report_check.check_budget_and_matrix(self.root, text)
        self.assertTrue(any("pending_cells does not match" in error for error in errors), errors)

    def test_all_pending_baseline_requires_empty_history(self) -> None:
        baseline_path = self.root / "docs/ci/budget-baseline.json"
        data = json.loads(baseline_path.read_text(encoding="utf-8"))
        for cell in data["cells"].values():
            cell["status"] = "pending_measurement"
            cell["baseline_seconds"] = None
            cell["source"] = "pending_first_live_ci_calibration"
            cell["measured_at"] = None
            cell.pop("provenance", None)
        data.pop("partial_local_measurement", None)
        baseline_path.write_text(json.dumps(data), encoding="utf-8")
        errors = report_check.check_budget_and_matrix(self.root, self.text)
        self.assertTrue(any("budget history must be empty" in error for error in errors), errors)

    def test_provisional_matrix_resolved_requires_report_refresh(self) -> None:
        path = self.root / "crates/airhand-module/reports/m0-17-provisional-matrix.json"
        data = json.loads(path.read_text(encoding="utf-8"))
        data["evidence_status"] = "final_gate_evidence"
        path.write_text(json.dumps(data), encoding="utf-8")
        errors = report_check.check_budget_and_matrix(self.root, self.text)
        self.assertTrue(any("no longer provisional" in error for error in errors), errors)


if __name__ == "__main__":
    unittest.main()
