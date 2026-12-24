#!/usr/bin/env python3
"""Validate the M0 gate report (M0-21) against the checklist and evidence.

The report at docs/prd/M0-gate-report.md is the single M0-21 evidence package.
This checker proves that:

  - every checklist item in docs/prd/M0-issues.md section 4 appears with a
    status and evidence marker,
  - unresolved blockers (M0-18 issue #13, M0-19 issue #30, M1 errata E-05/E-06,
    audit fail-closed deferral) are recorded and the report never declares M0
    complete or gates passed,
  - referenced local paths and commit hashes exist,
  - the Appendix D golden table covers all 12 rows,
  - the synthetic M0-18 artifact still records the synthetic 1.042 RTT failure
    and no real hardware measurement, while the separate real Desktop artifact
    records the valid real-hardware AC #3 PASS and M1 remote-relay residual,
  - the CI budget baseline is still pending live CI calibration and the
    provisional matrix is still marked provisional_not_gate_evidence.

Usage:
  python3 scripts/ci/m0_gate_report.py [--root .] [--report PATH]
"""
from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
DEFAULT_ROOT = SCRIPT_DIR.parents[1]
CHECKLIST_DOC = "docs/prd/M0-issues.md"
DEFAULT_REPORT = "docs/prd/M0-gate-report.md"
M0_18_SYNTHETIC_ARTIFACT = (
    "crates/airhand-link/bench-results/m0-18-session-start-latency.json"
)
M0_18_REAL_DESKTOP_ARTIFACT = (
    "client/src-tauri/bench-results/m0-18-desktop-session-start-latency.json"
)

ALLOWED_STATUS = {"증거 확보", "차단", "부분(차단)"}
GENERATED_IGNORED = {"client/src/lib/riv_web.wasm"}
PATH_PREFIXES = (
    "docs/",
    "scripts/",
    "crates/",
    "client/",
    "server/",
    "web/",
    ".github/",
    "android/",
    "ios/",
)
CLAIM_PATTERNS = (
    (
        "M0 completion",
        re.compile(r"(?i)\bM0\b[^.\n|]{0,30}\b(?:complete|completed|completion|done|finished|passed)\b"),
    ),
    (
        "all gates passed",
        re.compile(
            r"(?i)\b(?:all\s+)?gates?\s+(?:are\s+|have\s+|was\s+)?(?:passed|pass|green|complete|completed)\b"
        ),
    ),
    (
        "gate verification passed",
        re.compile(r"(?i)\bgate\s+verification\s+(?:passed|complete|completed)\b"),
    ),
    (
        "M0 완료 claim",
        re.compile(r"M0\s*(?:은|는|이|가|을|를|의|도|에서|으로|로)?\s*완료"),
    ),
    (
        "completed claim",
        re.compile(r"(?:완료|통과)(?:되었|됐|됨|되었습니다|됐습니다|되었음|됐음|되다|된다|했다|한다)"),
    ),
    (
        "gate pass claim",
        re.compile(
            r"(?:게이트\s*(?:은|는|이|가|도)?\s*(?:전체|전\s*항목|전부|모두|모든)\s*통과"
            r"|(?:전체|전\s*항목|전부|모두|모든)\s*게이트\s*(?:은|는|이|가|도)?\s*통과"
            r"|게이트\s*(?:은|는|이|가|도)?\s*통과)"
        ),
    ),
)
SENTENCE_SPLIT = re.compile(
    r"[.\n|!?;。,:]+|(?:지만|으나|는데|그러나|하지만|반면|며\s+|고\s+|\b(?:but|while|however|although|though)\b)"
)
NEGATION_PATTERN = re.compile(
    r"(?:아니|않|불가|미완료|미확정|미성립|보류|금지|없다|없음|못한다|못함|불가능|전까지|전에는"
    r"|\b(?:not|no|never|cannot|can't|mustn't|unresolved|blocked|pending|incomplete|"
    r"without|unless|until|before|none)\b)",
    re.IGNORECASE,
)
REQUIRED_MARKERS = (
    "M0 미완료",
    "M0 완료 선언 불가",
    "#13",
    "M0-18",
    "1.042",
    "0.6899",
    "600",
    "3/3",
    "실제 하드웨어",
    "원격 릴레이",
    "M1",
    "#30",
    "M0-19",
    "pending_first_live_ci_calibration",
    "E-05",
    "#9",
    "E-06",
    "#10",
    "fail-closed",
    "미성립",
)


def normalize(text: str) -> str:
    return re.sub(r"\s+", " ", text).strip()


def parse_checklist(root: Path) -> tuple[list[str], list[str]]:
    path = root / CHECKLIST_DOC
    text = path.read_text(encoding="utf-8")
    marker = "## 4. M0 완료 판정 체크리스트"
    if marker not in text:
        return [], []
    section = text.split(marker, 1)[1]
    section = re.split(r"\n## ", section, maxsplit=1)[0]
    gate: list[str] = []
    scope: list[str] = []
    current = None
    for line in section.splitlines():
        if "**게이트" in line:
            current = gate
            continue
        if "**범위 완료" in line:
            current = scope
            continue
        match = re.match(r"^\s*-\s*\[[ x]\]\s+(.*\S)\s*$", line)
        if match and current is not None:
            current.append(normalize(match.group(1)))
    return gate, scope


def parse_report_rows(text: str) -> dict[str, dict[str, str]]:
    rows: dict[str, dict[str, str]] = {}
    for line in text.splitlines():
        stripped = line.strip()
        if not stripped.startswith("|"):
            continue
        cells = [cell.strip() for cell in stripped.strip("|").split("|")]
        if len(cells) < 4:
            continue
        if not re.match(r"^[GS]\d+$", cells[0]):
            continue
        rows[cells[0]] = {"item": cells[1], "status": cells[2], "evidence": cells[3]}
    return rows


def has_evidence_marker(text: str) -> bool:
    return bool(re.search(r"`[^`]+`|\[[^\]]+\]\([^)]+\)|#\d+", text))


def check_checklist(text: str, gate: list[str], scope: list[str]) -> list[str]:
    errors: list[str] = []
    if len(gate) != 6:
        errors.append(f"checklist gate item count is {len(gate)}, expected 6")
    if len(scope) != 14:
        errors.append(f"checklist scope item count is {len(scope)}, expected 14")
    rows = parse_report_rows(text)
    expected_ids = {f"G{i}" for i in range(1, len(gate) + 1)} | {
        f"S{i}" for i in range(1, len(scope) + 1)
    }
    extra = sorted(set(rows) - expected_ids)
    if extra:
        errors.append(f"unknown checklist row ids: {', '.join(extra)}")
    for prefix, items in (("G", gate), ("S", scope)):
        for index, expected_item in enumerate(items, 1):
            row_id = f"{prefix}{index}"
            row = rows.get(row_id)
            if row is None:
                errors.append(f"missing checklist row: {row_id}")
                continue
            if normalize(row["item"]) != expected_item:
                errors.append(f"{row_id}: checklist item text differs from section 4")
            status = row["status"]
            if status not in ALLOWED_STATUS:
                errors.append(f"{row_id}: unknown status {status!r}")
            evidence = row["evidence"]
            if not evidence or not has_evidence_marker(evidence):
                errors.append(f"{row_id}: missing evidence marker")
    if rows.get("G4", {}).get("status") != "차단":
        errors.append("G4 must be 차단 while the 19-cell live CI run is pending")
    if rows.get("S12", {}).get("status") != "증거 확보":
        errors.append("S12 must be 증거 확보 after M0-18 AC3 real-hardware PASS")
    if rows.get("S13", {}).get("status") != "부분(차단)":
        errors.append("S13 must be 부분(차단) while M0-19 budget calibration is pending")
    return errors


def completion_claims(text: str) -> list[tuple[str, str]]:
    """Return positive completion claim fragments outside negative context."""
    claims: list[tuple[str, str]] = []
    for fragment in SENTENCE_SPLIT.split(text):
        stripped = fragment.strip()
        if not stripped or NEGATION_PATTERN.search(stripped):
            continue
        for label, pattern in CLAIM_PATTERNS:
            if pattern.search(stripped):
                claims.append((label, stripped[:120]))
                break
    return claims


def check_claims(text: str) -> list[str]:
    errors: list[str] = []
    for marker in REQUIRED_MARKERS:
        if marker not in text:
            errors.append(f"missing required report marker: {marker}")
    for label, fragment in completion_claims(text):
        errors.append(f"forbidden completion claim ({label}): {fragment}")
    return errors


def check_paths_and_commits(root: Path, text: str) -> list[str]:
    errors: list[str] = []
    seen: set[str] = set()
    for token in re.findall(r"`([^`]+)`", text):
        tok = token.strip()
        if not tok or tok in seen:
            continue
        seen.add(tok)
        if tok in GENERATED_IGNORED:
            continue
        if any(tok.startswith(prefix) for prefix in PATH_PREFIXES):
            if any(ch in tok for ch in "<>") or " " in tok:
                continue
            if not (root / tok).exists():
                errors.append(f"missing referenced path: {tok}")
        elif re.fullmatch(r"[0-9a-f]{7,12}|[0-9a-f]{40}", tok):
            proc = subprocess.run(
                ["git", "-C", str(root), "cat-file", "-e", f"{tok}^{{commit}}"],
                capture_output=True,
                text=True,
            )
            if proc.returncode != 0:
                errors.append(f"unknown commit reference: {tok}")
    return errors


def check_ci_gates(text: str) -> list[str]:
    errors: list[str] = []
    if str(SCRIPT_DIR) not in sys.path:
        sys.path.insert(0, str(SCRIPT_DIR))
    from gates import GATES  # noqa: E402

    for gate in GATES:
        if f"`{gate.id}`" not in text:
            errors.append(f"missing CI gate id in report: {gate.id}")
    return errors


def check_appendix_d(root: Path, text: str) -> list[str]:
    errors: list[str] = []
    path = root / "crates/airhand-proto/tests/golden/appendix_d.json"
    data = json.loads(path.read_text(encoding="utf-8"))
    rows = data.get("rows", [])
    expected_keys = {(("HostMsg", number)) for number in range(29, 35)} | {
        ("ControllerMsg", number) for number in range(25, 31)
    }
    actual_keys = {(row.get("direction"), row.get("number")) for row in rows}
    if len(rows) != 12:
        errors.append(f"appendix D golden row count is {len(rows)}, expected 12")
    if actual_keys != expected_keys:
        errors.append("appendix D golden row keys do not cover HostMsg 29-34 and ControllerMsg 25-30")
    owner_counts: dict[str, int] = {}
    for row in rows:
        owner = row.get("owner", "")
        owner_counts[owner] = owner_counts.get(owner, 0) + 1
        label = f"{row.get('direction')} {row.get('number')}"
        if label not in text:
            errors.append(f"appendix D row missing from report: {label}")
        variant = row.get("variant", "")
        if variant and variant not in text:
            errors.append(f"appendix D variant missing from report: {variant}")
        golden = row.get("golden", "")
        if not golden or golden not in text:
            errors.append(f"appendix D golden bytes missing from report: {label}")
    if owner_counts != {"M0-15": 4, "M0-13": 2, "M0-23": 6}:
        errors.append(f"appendix D owner split is {owner_counts}, expected M0-15=4, M0-13=2, M0-23=6")
    if "12행" not in text:
        errors.append("report must state the 12-row appendix D golden table completeness")
    return errors


def check_m0_18_artifact(root: Path, text: str) -> list[str]:
    errors: list[str] = []
    # Synthetic artifact stays frozen with its failed/blocked metadata shape.
    synthetic_path = root / M0_18_SYNTHETIC_ARTIFACT
    data = json.loads(synthetic_path.read_text(encoding="utf-8"))
    judgement = data.get("judgement", {})
    real = data.get("real_hardware_measurement", {})
    if real.get("performed") is not False:
        errors.append(
            "M0-18 synthetic artifact must keep real_hardware_measurement.performed=false"
        )
    if real.get("issue_13_close_blocked") is not True:
        errors.append(
            "M0-18 synthetic artifact must keep issue_13_close_blocked=true"
        )
    if data.get("gate_decision_request", {}).get("status") != "BLOCKED":
        errors.append(
            "M0-18 synthetic artifact must keep gate_decision_request.status=BLOCKED"
        )
    if judgement.get("pass") is not False or judgement.get("all_runs_pass") is not False:
        errors.append("M0-18 synthetic artifact must keep a failed synthetic judgement")
    ratio = judgement.get("pooled_delta_over_after_rtt")
    if not isinstance(ratio, (int, float)):
        errors.append("M0-18 synthetic artifact is missing pooled_delta_over_after_rtt")
    else:
        ratio_text = f"{ratio:.3f}"
        if ratio_text not in text:
            errors.append(f"report must record M0-18 synthetic pooled ratio {ratio_text}")
    worst = judgement.get("worst_run_delta_over_after_rtt")
    if isinstance(worst, (int, float)) and f"{worst:.4f}" not in text:
        errors.append(f"report must record M0-18 synthetic worst run ratio {worst:.4f}")

    # Separate real Desktop artifact is the final AC #3 evidence.
    real_path = root / M0_18_REAL_DESKTOP_ARTIFACT
    if not real_path.exists():
        errors.append(f"missing real Desktop M0-18 artifact: {M0_18_REAL_DESKTOP_ARTIFACT}")
        return errors
    real_data = json.loads(real_path.read_text(encoding="utf-8"))
    real_hw = real_data.get("real_hardware_measurement", {})
    real_judgement = real_data.get("judgement", {})
    if real_hw.get("performed") is not True:
        errors.append("real Desktop artifact must record real_hardware_measurement.performed=true")
    if real_hw.get("video_samples_verified") is not True:
        errors.append("real Desktop artifact must verify real capture video samples")
    if real_hw.get("remote_relay_performed") is not False:
        errors.append("real Desktop artifact must keep remote_relay_performed=false")
    if not real_hw.get("m1_residual"):
        errors.append("real Desktop artifact must record the remote relay M1 residual")
    if real_judgement.get("pass") is not True or real_judgement.get("all_runs_pass") is not True:
        errors.append("real Desktop artifact must record a PASS judgement")
    if real_judgement.get("real_capture_verified") is not True:
        errors.append("real Desktop artifact must record real_capture_verified=true")
    runs = real_data.get("runs", [])
    measured = sum(
        run.get(side, {}).get("samples", 0)
        for run in runs
        for side in ("baseline", "after")
    )
    if measured != 600:
        errors.append(
            f"real Desktop artifact measured sample count is {measured}, expected 600"
        )
    runs_passed = real_judgement.get("runs_passed")
    runs_requested = real_judgement.get("runs_requested")
    if runs_requested != 3 or runs_passed != 3:
        errors.append(
            f"real Desktop artifact runs must be 3/3, got {runs_passed}/{runs_requested}"
        )
    real_ratio = real_judgement.get("pooled_delta_over_after_rtt")
    if not isinstance(real_ratio, (int, float)):
        errors.append("real Desktop artifact is missing pooled_delta_over_after_rtt")
    else:
        ratio_text = f"{real_ratio:.4f}"
        if ratio_text not in text:
            errors.append(
                f"report must record real Desktop pooled ratio {ratio_text}"
            )
    for marker in ("600", "3/3", "원격 릴레이", "M1"):
        if marker not in text:
            errors.append(f"report must record real Desktop evidence marker {marker}")
    for rel in (M0_18_SYNTHETIC_ARTIFACT, M0_18_REAL_DESKTOP_ARTIFACT):
        if f"`{rel}`" not in text:
            errors.append(f"report must reference {rel}")
    return errors


def check_budget_and_matrix(root: Path, text: str) -> list[str]:
    errors: list[str] = []
    baseline = json.loads(
        (root / "docs/ci/budget-baseline.json").read_text(encoding="utf-8")
    )
    history = json.loads((root / "docs/ci/budget-history.json").read_text(encoding="utf-8"))
    cells = baseline.get("cells", {})
    if not isinstance(cells, dict) or not cells:
        errors.append("budget baseline cells must be a non-empty object")
        cells = {}
    if len(cells) != 19:
        errors.append(f"budget baseline cell count is {len(cells)}, expected 19")
    pending_cells: list[str] = []
    measured_cells: list[str] = []
    for cell_id, cell in cells.items():
        status = cell.get("status")
        if status == "pending_measurement":
            pending_cells.append(cell_id)
            if cell.get("baseline_seconds") is not None:
                errors.append(f"budget cell {cell_id} pending entry has baseline_seconds")
            if cell.get("measured_at") is not None:
                errors.append(f"budget cell {cell_id} pending entry has measured_at")
            if cell.get("source") != "pending_first_live_ci_calibration":
                errors.append(f"budget cell {cell_id} pending source must be pending_first_live_ci_calibration")
        elif status == "measured":
            measured_cells.append(cell_id)
            seconds = cell.get("baseline_seconds")
            if not isinstance(seconds, (int, float)) or isinstance(seconds, bool) or seconds <= 0:
                errors.append(f"budget cell {cell_id} measured baseline_seconds must be > 0")
            if not cell.get("measured_at"):
                errors.append(f"budget cell {cell_id} measured entry needs measured_at")
            source = cell.get("source")
            if not source:
                errors.append(f"budget cell {cell_id} measured entry needs source")
            if source == "local_host_measurement":
                provenance = cell.get("provenance")
                if not isinstance(provenance, dict) or provenance.get("scope") != "local_host_not_ci":
                    errors.append(
                        f"budget cell {cell_id} local measurement needs provenance.scope=local_host_not_ci"
                    )
        else:
            errors.append(f"budget cell {cell_id} has unknown status {status!r}")
    if pending_cells:
        if baseline.get("measurement_status") != "pending_first_live_ci_calibration":
            errors.append("budget baseline measurement_status must stay pending_first_live_ci_calibration")
        if "pending_first_live_ci_calibration" not in text:
            errors.append("report must record pending_first_live_ci_calibration")
        if measured_cells:
            for marker in ("local_host_measurement", "pending_measurement", "BUDGET PENDING"):
                if marker not in text:
                    errors.append(f"report must record partial baseline marker {marker}")
            partial = baseline.get("partial_local_measurement")
            if not isinstance(partial, dict):
                errors.append("partially measured baseline must record partial_local_measurement")
            else:
                if set(partial.get("measured_cells", [])) != set(measured_cells):
                    errors.append("partial_local_measurement.measured_cells does not match measured cells")
                if set(partial.get("pending_cells", [])) != set(pending_cells):
                    errors.append("partial_local_measurement.pending_cells does not match pending cells")
        elif history.get("runs"):
            errors.append("budget history must be empty while baseline is all pending")
    else:
        if baseline.get("measurement_status") != "measured":
            errors.append("fully measured budget baseline must set measurement_status=measured")
        if "pending_first_live_ci_calibration" in text:
            errors.append("budget baseline is measured; refresh M0-gate-report.md blocker B2")
    runs = history.get("runs")
    if not isinstance(runs, list):
        errors.append("budget history runs must be an array")
    else:
        for index, run in enumerate(runs):
            durations = run.get("durations_seconds")
            if not isinstance(durations, dict) or not durations:
                errors.append(f"budget history run {index} must record durations_seconds")
                continue
            for cell_id, seconds in durations.items():
                if not isinstance(seconds, (int, float)) or isinstance(seconds, bool) or seconds <= 0:
                    errors.append(f"budget history run {index} cell {cell_id} duration must be > 0")
            provenance = run.get("provenance")
            if isinstance(provenance, dict) and provenance.get("scope") == "local_host_not_ci":
                unknown = sorted(set(durations) - set(measured_cells))
                if unknown:
                    errors.append(
                        f"local budget history run {index} includes unmeasured cells: {unknown}"
                    )
                if not isinstance(provenance.get("host"), dict):
                    errors.append(f"local budget history run {index} missing host provenance")

    provisional = json.loads(
        (root / "crates/airhand-module/reports/m0-17-provisional-matrix.json").read_text(
            encoding="utf-8"
        )
    )
    if provisional.get("evidence_status") == "provisional_not_gate_evidence":
        for marker in ("provisional_not_gate_evidence", "not_evaluated"):
            if marker not in text:
                errors.append(f"report must record provisional matrix marker {marker}")
        summary = provisional.get("summary", {})
        if summary.get("gate_cells") != 6:
            errors.append("provisional matrix must record 6 gate-strength cells")
        if summary.get("gate_status") != "not_evaluated":
            errors.append("provisional matrix gate_status must be not_evaluated")
    else:
        errors.append("provisional matrix is no longer provisional; refresh M0-gate-report.md")
    return errors


def validate(root: Path, report: Path) -> list[str]:
    errors: list[str] = []
    if not report.exists():
        return [f"report not found: {report}"]
    text = report.read_text(encoding="utf-8")
    gate, scope = parse_checklist(root)
    errors.extend(check_checklist(text, gate, scope))
    errors.extend(check_claims(text))
    errors.extend(check_paths_and_commits(root, text))
    errors.extend(check_ci_gates(text))
    errors.extend(check_appendix_d(root, text))
    errors.extend(check_m0_18_artifact(root, text))
    errors.extend(check_budget_and_matrix(root, text))
    return errors


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=DEFAULT_ROOT)
    parser.add_argument("--report", type=Path, default=None)
    parser.add_argument("--check", action="store_true", help="validate the report (default action)")
    args = parser.parse_args(argv)
    root = args.root.resolve()
    report = args.report.resolve() if args.report else root / DEFAULT_REPORT
    errors = validate(root, report)
    if errors:
        for error in errors:
            print(f"FAIL: {error}", file=sys.stderr)
        print(f"FAIL M0 gate report: {len(errors)} error(s)")
        return 1
    print(
        "OK: M0 gate report matches 4장 checklist (6 gates + 14 scope items), "
        "blockers recorded, artifacts consistent"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
