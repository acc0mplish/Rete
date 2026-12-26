#!/usr/bin/env python3
"""CI duration budget evaluator (M0-19).

Rule (frozen in docs/ci/CI_GATES.md):
  * every cell records its own measured baseline in docs/ci/budget-baseline.json;
  * each run is compared with 120% of the recent-5 median (the last five runs
    after the baseline; fewer than five runs at rollout use the baseline);
  * a single exceedance is a WARN, two or more consecutive exceedances FAIL.

Usage:
  python3 scripts/ci/ci_budget.py check --baseline ... --history ...
  python3 scripts/ci/ci_budget.py collect-timings --artifacts-dir DIR --out FILE
  python3 scripts/ci/ci_budget.py fetch-github-history --repo O/R --out FILE \
      --token TOKEN [--current FILE]
  python3 scripts/ci/ci_budget.py record --baseline FILE --cell CELL --seconds N
  python3 scripts/ci/ci_budget.py append-run --history FILE --run-id ID \
      --durations '{"cell": 12.3}'
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import statistics
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

DEFAULT_WINDOW = 5
DEFAULT_RATIO = 1.2
DEFAULT_CONSECUTIVE = 2
PROFILE_MATRIX_JOB_PREFIX = "profile-matrix "
MATRIX_RUN_STEP = "Run matrix cell"


def utc_now() -> str:
    return dt.datetime.now(tz=dt.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def load_baseline(path: Path) -> dict:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ValueError(f"cannot read baseline {path}: {exc}") from exc
    if not isinstance(data, dict):
        raise ValueError("baseline root must be an object")
    if data.get("schema_version") != 1:
        raise ValueError("baseline schema_version must be 1")
    cells = data.get("cells")
    if not isinstance(cells, dict) or not cells:
        raise ValueError("baseline cells must be a non-empty object")
    normalized: dict[str, dict] = {}
    pending: list[str] = []
    for cell_id, value in cells.items():
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            entry = {"baseline_seconds": float(value), "status": "measured"}
        elif isinstance(value, dict):
            entry = dict(value)
        else:
            raise ValueError(f"baseline cell {cell_id} must be an object or number")
        status = entry.get("status", "measured")
        if status == "pending_measurement":
            entry["baseline_seconds"] = None
            entry["status"] = "pending_measurement"
            pending.append(cell_id)
        elif status == "measured":
            seconds = entry.get("baseline_seconds")
            if not isinstance(seconds, (int, float)) or isinstance(seconds, bool) or seconds <= 0:
                raise ValueError(f"measured baseline cell {cell_id} baseline_seconds must be > 0")
            entry["baseline_seconds"] = float(seconds)
        else:
            raise ValueError(f"baseline cell {cell_id} has unknown status {status!r}")
        normalized[cell_id] = entry
    return {
        "data": data,
        "cells": normalized,
        "pending": pending,
        "measurement_status": data.get(
            "measurement_status",
            "measured" if not pending else "pending_first_live_ci_calibration",
        ),
        "window": int(data.get("window", DEFAULT_WINDOW)),
        "ratio": float(data.get("limit_ratio", DEFAULT_RATIO)),
        "consecutive": int(data.get("consecutive_failures", DEFAULT_CONSECUTIVE)),
    }


def load_history(path: Path) -> list[dict]:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ValueError(f"cannot read history {path}: {exc}") from exc
    if not isinstance(data, dict) or data.get("schema_version") != 1:
        raise ValueError("history schema_version must be 1")
    runs = data.get("runs")
    if not isinstance(runs, list):
        raise ValueError("history runs must be an array")
    normalized = []
    for index, run in enumerate(runs):
        if not isinstance(run, dict):
            raise ValueError(f"history run {index} must be an object")
        durations = run.get("durations_seconds", {})
        if not isinstance(durations, dict):
            raise ValueError(f"history run {index} durations_seconds must be an object")
        clean = {}
        for cell, seconds in durations.items():
            if not isinstance(seconds, (int, float)) or isinstance(seconds, bool) or seconds <= 0:
                raise ValueError(f"history run {index} cell {cell} duration must be > 0")
            clean[cell] = float(seconds)
        entry = {
            "run_id": str(run.get("run_id", f"run-{index}")),
            "started_at": run.get("started_at"),
            "baseline": bool(run.get("baseline", False)),
            "durations_seconds": clean,
        }
        if isinstance(run.get("provenance"), dict):
            entry["provenance"] = run["provenance"]
        normalized.append(entry)
    return normalized


def evaluate(
    baseline: dict,
    runs: list[dict],
    *,
    window: int | None = None,
    ratio: float | None = None,
    consecutive: int | None = None,
) -> dict:
    window = window or baseline["window"]
    ratio = ratio if ratio is not None else baseline["ratio"]
    consecutive = consecutive or baseline["consecutive"]
    cells: dict[str, dict] = {}
    any_fail = False
    any_warn = False
    any_pending = False
    for cell_id, entry in baseline["cells"].items():
        if entry.get("status", "measured") == "pending_measurement" or entry.get("baseline_seconds") is None:
            any_pending = True
            cells[cell_id] = {
                "baseline_seconds": None,
                "status": "pending",
                "consecutive_overruns": 0,
                "runs_evaluated": 0,
                "recent_median_seconds": None,
                "limit_seconds": None,
                "latest_seconds": None,
                "events": [],
                "detail": "baseline is pending first-live CI calibration; placeholder is not measured",
            }
            continue
        baseline_seconds = entry["baseline_seconds"]
        prior: list[float] = []
        events: list[dict] = []
        streak = 0
        for run in runs:
            if run.get("baseline"):
                continue
            if cell_id not in run["durations_seconds"]:
                continue
            duration = run["durations_seconds"][cell_id]
            if len(prior) >= window:
                reference = statistics.median(prior[-window:])
                reference_source = f"recent-{window}-median"
            else:
                reference = baseline_seconds
                reference_source = "baseline-rollout"
            limit = reference * ratio
            over = duration > limit + 1e-9
            if over:
                streak += 1
            else:
                streak = 0
            status = "fail" if streak >= consecutive else ("warning" if streak == 1 else "pass")
            events.append({
                "run_id": run["run_id"],
                "duration_seconds": round(duration, 3),
                "reference_seconds": round(reference, 3),
                "reference_source": reference_source,
                "limit_seconds": round(limit, 3),
                "over": over,
                "consecutive_overruns": streak,
                "status": status,
            })
            prior.append(duration)
        if streak >= consecutive:
            cell_status = "fail"
            any_fail = True
        elif streak == 1:
            cell_status = "warning"
            any_warn = True
        else:
            cell_status = "pass"
        recent = prior[-window:]
        reference_now = statistics.median(recent) if len(prior) >= window else baseline_seconds
        cells[cell_id] = {
            "baseline_seconds": baseline_seconds,
            "status": cell_status,
            "consecutive_overruns": streak,
            "runs_evaluated": len(prior),
            "recent_median_seconds": round(reference_now, 3),
            "limit_seconds": round(reference_now * ratio, 3),
            "latest_seconds": round(prior[-1], 3) if prior else None,
            "events": events,
        }
    overall = "fail" if any_fail else ("pending" if any_pending else ("warn" if any_warn else "ok"))
    return {
        "schema_version": 1,
        "window": window,
        "limit_ratio": ratio,
        "consecutive_failures": consecutive,
        "status": overall,
        "pending": any_pending,
        "cells": cells,
    }


def write_json(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text(json.dumps(data, ensure_ascii=True, indent=1) + "\n", encoding="utf-8")
    temporary.replace(path)


def cmd_check(args: argparse.Namespace) -> int:
    try:
        baseline = load_baseline(args.baseline)
        runs = load_history(args.history)
    except ValueError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 2
    report = evaluate(
        baseline,
        runs,
        window=args.window,
        ratio=args.ratio,
        consecutive=args.consecutive,
    )
    for cell_id, cell in report["cells"].items():
        label = {"pass": "PASS", "warning": "WARN", "fail": "FAIL", "pending": "PENDING"}[cell["status"]]
        if cell["status"] == "pending":
            print(f"{label} {cell_id}: baseline pending first-live CI calibration")
            continue
        line = (
            f"{label} {cell_id}: baseline={cell['baseline_seconds']:.1f}s "
            f"recent_limit={cell['limit_seconds']:.1f}s "
            f"latest={cell['latest_seconds'] if cell['latest_seconds'] is not None else 'n/a'}s "
            f"streak={cell['consecutive_overruns']}"
        )
        print(line)
    counts = {
        state: sum(1 for cell in report["cells"].values() if cell["status"] == state)
        for state in ("pass", "warning", "fail", "pending")
    }
    print(
        f"BUDGET {report['status'].upper()}: cells={len(report['cells'])} "
        f"pass={counts['pass']} warn={counts['warning']} fail={counts['fail']} pending={counts['pending']} "
        f"(window={report['window']}, ratio={report['limit_ratio']}, "
        f"consecutive_failures={report['consecutive_failures']})"
    )
    if args.json_out:
        write_json(args.json_out, report)
    if report["status"] == "fail":
        return 1
    if report["status"] == "pending":
        return 3
    return 0


def cmd_record(args: argparse.Namespace) -> int:
    try:
        baseline = load_baseline(args.baseline)
    except ValueError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 2
    if args.seconds <= 0:
        print("ERROR: --seconds must be > 0", file=sys.stderr)
        return 2
    data = baseline["data"]
    cells = data.setdefault("cells", {})
    entry = cells.get(args.cell)
    if not isinstance(entry, dict):
        entry = {}
    provenance = None
    if args.provenance:
        try:
            provenance = parse_json_object(args.provenance)
        except (OSError, json.JSONDecodeError, ValueError) as exc:
            print(f"ERROR: invalid --provenance: {exc}", file=sys.stderr)
            return 2
    entry["baseline_seconds"] = round(args.seconds, 3)
    entry["status"] = "measured"
    entry["runner"] = args.runner or entry.get("runner") or "unassigned"
    entry["source"] = args.source or "recorded_measured"
    entry["measured_at"] = args.measured_at or utc_now()
    if provenance is not None:
        entry["provenance"] = provenance
    cells[args.cell] = entry
    if all(
        isinstance(item, dict) and item.get("status") == "measured" and item.get("baseline_seconds")
        for item in cells.values()
    ):
        data["measurement_status"] = "measured"
    else:
        data["measurement_status"] = "pending_first_live_ci_calibration"
    write_json(args.baseline, data)
    print(f"OK: recorded measured {args.cell} baseline {entry['baseline_seconds']}s in {args.baseline}")
    return 0


def cmd_calibrate(args: argparse.Namespace) -> int:
    try:
        baseline = load_baseline(args.baseline)
        timings = json.loads(args.timings.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError, ValueError) as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 2
    durations = timings.get("durations_seconds", timings)
    if not isinstance(durations, dict):
        print("ERROR: timings must contain durations_seconds", file=sys.stderr)
        return 2
    data = baseline["data"]
    cells = data.setdefault("cells", {})
    missing: list[str] = []
    for cell_id, entry in cells.items():
        seconds = durations.get(cell_id)
        if not isinstance(seconds, (int, float)) or isinstance(seconds, bool) or seconds <= 0:
            missing.append(cell_id)
            continue
        entry["baseline_seconds"] = round(float(seconds), 3)
        entry["status"] = "measured"
        entry["source"] = args.source or "first_live_ci"
        entry["measured_at"] = args.measured_at or utc_now()
        entry.pop("provenance", None)
    if missing:
        print(f"ERROR: timings missing usable measurements for: {', '.join(sorted(missing))}", file=sys.stderr)
        return 1
    data["measurement_status"] = "measured"
    data["calibrated_at"] = args.measured_at or utc_now()
    data.pop("partial_local_measurement", None)
    write_json(args.baseline, data)
    print(f"OK: calibrated {len(cells)} measured cell baselines in {args.baseline}")
    return 0


def parse_durations(value: str) -> dict[str, float]:
    if value.startswith("@"):
        return json.loads(Path(value[1:]).read_text(encoding="utf-8"))
    return json.loads(value)


def parse_json_object(value: str) -> dict:
    data = json.loads(Path(value[1:]).read_text(encoding="utf-8") if value.startswith("@") else value)
    if not isinstance(data, dict):
        raise ValueError("value must be a JSON object")
    return data


def cmd_append_run(args: argparse.Namespace) -> int:
    path = args.history
    if path.exists():
        data = json.loads(path.read_text(encoding="utf-8"))
    else:
        data = {"schema_version": 1, "runs": []}
    if data.get("schema_version") != 1 or not isinstance(data.get("runs"), list):
        print("ERROR: invalid history schema", file=sys.stderr)
        return 2
    try:
        durations = parse_durations(args.durations)
    except (OSError, json.JSONDecodeError) as exc:
        print(f"ERROR: invalid --durations: {exc}", file=sys.stderr)
        return 2
    if isinstance(durations, dict) and isinstance(durations.get("durations_seconds"), dict):
        durations = durations["durations_seconds"]
    if not isinstance(durations, dict) or not durations:
        print("ERROR: durations must be a non-empty object", file=sys.stderr)
        return 2
    provenance = None
    if args.provenance:
        try:
            provenance = parse_json_object(args.provenance)
        except (OSError, json.JSONDecodeError, ValueError) as exc:
            print(f"ERROR: invalid --provenance: {exc}", file=sys.stderr)
            return 2
    run = {
        "run_id": args.run_id or f"local-{int(time.time())}",
        "started_at": args.started_at or utc_now(),
        "baseline": bool(args.baseline_run),
        "durations_seconds": {str(key): float(value) for key, value in durations.items()},
    }
    if provenance is not None:
        run["provenance"] = provenance
    data["runs"].append(run)
    write_json(path, data)
    print(f"OK: appended run {run['run_id']} ({len(run['durations_seconds'])} cells) to {path}")
    return 0


def collect_artifacts_timings(artifacts_dir: Path) -> dict[str, float]:
    durations: dict[str, float] = {}
    for timing_file in sorted(artifacts_dir.rglob("timing.json")):
        try:
            data = json.loads(timing_file.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        cell_id = data.get("cell_id")
        seconds = data.get("duration_seconds")
        if isinstance(cell_id, str) and isinstance(seconds, (int, float)) and seconds > 0:
            durations[cell_id] = float(seconds)
    if not durations:
        for result_file in sorted(artifacts_dir.rglob("result.json")):
            try:
                data = json.loads(result_file.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                continue
            cell_id = data.get("cell_id")
            seconds = data.get("duration_seconds")
            if isinstance(cell_id, str) and isinstance(seconds, (int, float)) and seconds > 0:
                durations[cell_id] = float(seconds)
    return durations


def cmd_collect_timings(args: argparse.Namespace) -> int:
    durations = collect_artifacts_timings(args.artifacts_dir.resolve())
    if not durations:
        print(f"ERROR: no timing.json/result.json durations under {args.artifacts_dir}", file=sys.stderr)
        return 2
    run = {
        "run_id": args.run_id or os.environ.get("GITHUB_RUN_ID") or f"local-{int(time.time())}",
        "started_at": args.started_at or utc_now(),
        "baseline": False,
        "durations_seconds": durations,
    }
    write_json(args.out, run)
    print(f"OK: collected {len(durations)} cell timings to {args.out}")
    return 0


def github_get(url: str, token: str) -> dict:
    request = urllib.request.Request(
        url,
        headers={
            "Accept": "application/vnd.github+json",
            "Authorization": f"Bearer {token}",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "airhand-ci-budget",
        },
    )
    with urllib.request.urlopen(request, timeout=30) as response:  # noqa: S310 - fixed api.github.com URL
        return json.loads(response.read().decode("utf-8"))


def parse_time(value: str) -> dt.datetime:
    return dt.datetime.fromisoformat(value.replace("Z", "+00:00"))


def matrix_cell_step_succeeded(job: dict) -> bool:
    """Return whether the matrix cell step completed successfully.

    Deferred cells run with job-level ``continue-on-error: true``. A payload
    can therefore report the job conclusion as ``success`` even though the
    step that ran the cell failed (for example during dependency installation
    or an early cell failure). When the API job entry includes a ``steps``
    list, require the ``Run matrix cell`` step to be present, completed, and
    concluded ``success`` so failed or skipped early cells cannot contribute a
    short duration to the recent-5 median. Job entries without a steps list
    keep the conclusion-based behavior for backward compatibility.
    """
    steps = job.get("steps")
    if steps is None:
        return True
    if not isinstance(steps, list):
        return False
    cell_steps = [
        step
        for step in steps
        if isinstance(step, dict) and step.get("name") == MATRIX_RUN_STEP
    ]
    if not cell_steps:
        return False
    return all(
        step.get("status") in (None, "completed") and step.get("conclusion") == "success"
        for step in cell_steps
    )


def successful_matrix_job_duration(job: dict) -> tuple[str, float] | None:
    """Return (cell_id, seconds) for a valid, completed profile-matrix cell job.

    Only jobs that completed successfully represent a full cell measurement.
    Canceled jobs and jobs that fail early (for example during dependency
    installation or lockfile validation, before the matrix cell builds) report
    short wall-clock durations that are not valid cell build timings. Jobs
    without a successful conclusion, a successful ``Run matrix cell`` step
    (when step data is present), or usable start/finish timestamps are skipped
    rather than guessed; an unparseable timestamp skips only that job with a
    warning. Batch jobs (for example "macOS batch") aggregate several cells
    and have no per-cell duration here.
    """
    if not isinstance(job, dict):
        return None
    if job.get("status") not in (None, "completed"):
        return None
    if job.get("conclusion") != "success":
        return None
    if not matrix_cell_step_succeeded(job):
        return None
    name = str(job.get("name", ""))
    if not name.startswith(PROFILE_MATRIX_JOB_PREFIX):
        return None
    cell_id = name[len(PROFILE_MATRIX_JOB_PREFIX):].strip()
    if not cell_id or " " in cell_id:
        return None
    started = job.get("started_at")
    completed = job.get("completed_at")
    if not started or not completed:
        return None
    try:
        seconds = (parse_time(completed) - parse_time(started)).total_seconds()
    except (AttributeError, TypeError, ValueError) as exc:
        print(
            f"WARNING: skipping profile-matrix job {name!r}: invalid start/complete timestamp ({exc})",
            file=sys.stderr,
        )
        return None
    if seconds <= 0:
        return None
    return cell_id, round(seconds, 3)


def cmd_fetch_github_history(args: argparse.Namespace) -> int:
    token = args.token or os.environ.get("GITHUB_TOKEN")
    if not token:
        print("ERROR: GITHUB_TOKEN/--token is required", file=sys.stderr)
        return 2
    base = "https://api.github.com"
    api_runs = f"{base}/repos/{args.repo}/actions/workflows/{args.workflow}/runs"
    try:
        runs_payload = github_get(f"{api_runs}?per_page={args.limit}&status=completed", token)
        workflow_runs = list(reversed(runs_payload.get("workflow_runs", [])))
        history_runs = []
        for run in workflow_runs:
            jobs_payload = github_get(
                f"{base}/repos/{args.repo}/actions/runs/{run['id']}/jobs?per_page=100",
                token,
            )
            durations: dict[str, float] = {}
            for job in jobs_payload.get("jobs", []):
                if not isinstance(job, dict):
                    print(
                        "WARNING: skipping malformed GitHub Actions job entry (not an object)",
                        file=sys.stderr,
                    )
                    continue
                measured = successful_matrix_job_duration(job)
                if measured is None:
                    continue
                cell_id, seconds = measured
                durations[cell_id] = seconds
            if durations:
                history_runs.append({
                    "run_id": str(run.get("id")),
                    "started_at": run.get("run_started_at") or run.get("created_at"),
                    "baseline": False,
                    "durations_seconds": durations,
                })
        if args.current is not None:
            current = json.loads(args.current.read_text(encoding="utf-8"))
            current_run_id = str(current.get("run_id", ""))
            history_runs = [run for run in history_runs if run["run_id"] != current_run_id]
            history_runs.append({
                "run_id": current_run_id or f"run-{int(time.time())}",
                "started_at": current.get("started_at") or utc_now(),
                "baseline": False,
                "durations_seconds": current.get("durations_seconds", {}),
            })
    except (urllib.error.URLError, urllib.error.HTTPError, KeyError, ValueError, json.JSONDecodeError) as exc:
        print(f"ERROR: GitHub Actions history fetch failed: {exc}", file=sys.stderr)
        return 2
    write_json(args.out, {"schema_version": 1, "runs": history_runs})
    print(f"OK: fetched {len(history_runs)} CI runs to {args.out}")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)

    check = sub.add_parser("check", help="evaluate the budget rule")
    check.add_argument("--baseline", type=Path, required=True)
    check.add_argument("--history", type=Path, required=True)
    check.add_argument("--window", type=int, default=None)
    check.add_argument("--ratio", type=float, default=None)
    check.add_argument("--consecutive", type=int, default=None)
    check.add_argument("--json-out", type=Path, default=None)
    check.set_defaults(func=cmd_check)

    record = sub.add_parser("record", help="record or adjust one cell baseline")
    record.add_argument("--baseline", type=Path, required=True)
    record.add_argument("--cell", required=True)
    record.add_argument("--seconds", type=float, required=True)
    record.add_argument("--runner", default=None)
    record.add_argument("--source", default=None)
    record.add_argument("--measured-at", default=None)
    record.add_argument("--provenance", default=None, help="JSON object or @file with measurement provenance")
    record.set_defaults(func=cmd_record)

    calibrate = sub.add_parser("calibrate", help="record first-live measured baselines from a timings file")
    calibrate.add_argument("--baseline", type=Path, required=True)
    calibrate.add_argument("--timings", type=Path, required=True)
    calibrate.add_argument("--source", default=None)
    calibrate.add_argument("--measured-at", default=None)
    calibrate.set_defaults(func=cmd_calibrate)

    append = sub.add_parser("append-run", help="append a run entry to history")
    append.add_argument("--history", type=Path, required=True)
    append.add_argument("--run-id", default=None)
    append.add_argument("--started-at", default=None)
    append.add_argument("--durations", required=True)
    append.add_argument("--baseline-run", action="store_true")
    append.add_argument("--provenance", default=None, help="JSON object or @file with measurement provenance")
    append.set_defaults(func=cmd_append_run)

    collect = sub.add_parser("collect-timings", help="collect cell timing artifacts")
    collect.add_argument("--artifacts-dir", type=Path, required=True)
    collect.add_argument("--out", type=Path, required=True)
    collect.add_argument("--run-id", default=None)
    collect.add_argument("--started-at", default=None)
    collect.set_defaults(func=cmd_collect_timings)

    fetch = sub.add_parser("fetch-github-history", help="build history from GitHub Actions")
    fetch.add_argument("--repo", required=True)
    fetch.add_argument("--workflow", default="ci.yml")
    fetch.add_argument("--token", default=None)
    fetch.add_argument("--limit", type=int, default=10)
    fetch.add_argument("--current", type=Path, default=None)
    fetch.add_argument("--out", type=Path, required=True)
    fetch.set_defaults(func=cmd_fetch_github_history)

    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
