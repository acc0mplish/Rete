#!/usr/bin/env python3
"""M0-18 session-start latency: pre-change vs post-change (frozen scenario).

Exports two git revisions with `git archive`, injects the ignored Rust harness
(`crates/airhand-link/src/host/latency_bench.rs`) into both trees, runs
100 samples + 10 warmup per revision on the same machine, and writes a JSON
artifact containing every raw sample plus an explicit <= 1 RTT judgement.

Frozen scenario:
  * fresh delayed QUIC connection per sample (connection/TLS before timing)
  * one-way UDP relay delay 10 ms (Ping/Pong RTT measured per sample)
  * 5 ms total simulated pre-Hello platform work. PURE_PREWARM_MS defaults to 0 after the
    R1 P7 fix (real Desktop pre-warm is limited to cached resource-free host identity), so
    both revisions pay the full 5 ms in start; the flag can model a pure pre-warm portion
    only if a platform actually has one.
  * latency = controller `establish` start -> first `HostMsg::Hello`
  * criterion: after_latency_median - baseline_latency_median <= after_rtt_median
  * repeated 100-sample runs, alternating revision order to reduce drift bias

The harness uses a synthetic Platform. This is NOT a real capture-hardware
measurement; a passing synthetic result alone must not close AC #3.
"""

import argparse
import csv
import io
import json
import os
import statistics
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path

DEFAULT_BASE = "532e38e"


def repo_root() -> Path:
    return Path(__file__).resolve().parents[3]


def ensure_prewarm_compat(session_rs: Path) -> bool:
    """Allow the shared harness to compile against pre-change revisions.

    Post-change adds a default no-op `Platform::prewarm` hook. Pre-change trees
    never call it, so adding the same default signature here changes no runtime
    behavior; the harness Fake overrides it, but the baseline drive never invokes it.
    """
    text = session_rs.read_text()
    if "fn prewarm(" in text:
        return False
    marker = "    fn confirmed(&mut self) {}\n"
    if marker not in text:
        raise SystemExit(f"Platform::confirmed marker not found in {session_rs}")
    shim = (
        marker
        + "\n    fn prewarm(&mut self, _admitted: &Admitted) -> impl Future<Output = ()> + Send {\n"
        + "        std::future::ready(())\n"
        + "    }\n"
    )
    session_rs.write_text(text.replace(marker, shim, 1))
    return True


def export_rev(root: Path, rev: str, dest: Path, harness: Path) -> tuple[str, bool]:
    full = subprocess.run(
        ["git", "-C", str(root), "rev-parse", rev],
        check=True,
        text=True,
        capture_output=True,
    ).stdout.strip()
    data = subprocess.run(
        ["git", "-C", str(root), "archive", "--format=tar", full],
        check=True,
        stdout=subprocess.PIPE,
    ).stdout
    dest.mkdir(parents=True, exist_ok=True)
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:") as tf:
        try:
            tf.extractall(dest, filter="data")
        except TypeError:
            tf.extractall(dest)
    host = dest / "crates/airhand-link/src/host"
    shimmed = ensure_prewarm_compat(host / "session.rs")
    (host / "latency_bench.rs").write_bytes(harness.read_bytes())
    mod_rs = host / "mod.rs"
    text = mod_rs.read_text()
    if "mod latency_bench;" not in text:
        marker = "pub mod pairing;"
        if marker not in text:
            raise SystemExit(f"mod marker not found in {mod_rs}")
        mod_rs.write_text(
            text.replace(marker, "#[cfg(test)]\nmod latency_bench;\n" + marker, 1)
        )
    return full, shimmed


def run_one(
    tree: Path,
    label: str,
    raw_path: Path,
    samples: int,
    warmup: int,
    delay_ms: int,
    start_ms: int,
    prewarm_ms: int,
    profile: str,
) -> list[dict]:
    env = os.environ.copy()
    # Use an isolated target directory per revision: a shared target dir can overwrite artifacts with the same package hash,
    # and could run the baseline binary as the post-change binary.
    env["CARGO_TARGET_DIR"] = str(tree / "target")
    env.update(
        {
            "AIRHAND_BENCH_LABEL": label,
            "AIRHAND_BENCH_SAMPLES": str(samples),
            "AIRHAND_BENCH_WARMUP": str(warmup),
            "AIRHAND_BENCH_DELAY_MS": str(delay_ms),
            "AIRHAND_BENCH_START_MS": str(start_ms),
            "AIRHAND_BENCH_PREWARM_MS": str(prewarm_ms),
            "AIRHAND_BENCH_RAW": str(raw_path),
        }
    )
    cmd = [
        "cargo",
        "test",
        "-p",
        "airhand-link",
        "--lib",
        "session_start_latency_bench",
        "--locked",
    ]
    if profile == "release":
        cmd.append("--release")
    cmd += ["--", "--ignored", "--nocapture"]
    proc = subprocess.run(
        cmd,
        cwd=tree,
        env=env,
        text=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
    )
    if proc.returncode != 0:
        sys.stderr.write(proc.stdout)
        raise SystemExit(f"{label} harness failed with exit {proc.returncode}")
    with raw_path.open(newline="") as f:
        rows = [
            {
                "sample": int(r["sample"]),
                "latency_ms": float(r["latency_ms"]),
                "rtt_ms": float(r["rtt_ms"]),
            }
            for r in csv.DictReader(f)
        ]
    if len(rows) != samples:
        raise SystemExit(f"{label}: expected {samples} samples, got {len(rows)}")
    return rows


def p95(values: list[float]) -> float:
    ordered = sorted(values)
    return ordered[min(len(ordered) * 95 // 100, len(ordered) - 1)]


def summarize(rows: list[dict]) -> dict:
    lat = [r["latency_ms"] for r in rows]
    rtt = [r["rtt_ms"] for r in rows]
    return {
        "samples": len(rows),
        "latency_median_ms": round(statistics.median(lat), 3),
        "latency_p95_ms": round(p95(lat), 3),
        "latency_min_ms": round(min(lat), 3),
        "latency_max_ms": round(max(lat), 3),
        "rtt_median_ms": round(statistics.median(rtt), 3),
        "rtt_p95_ms": round(p95(rtt), 3),
        "raw": rows,
    }


def judge(baseline_rows: list[dict], after_rows: list[dict]) -> dict:
    # Judge using unrounded medians (rounding near the 1 RTT boundary must not flip the verdict)
    baseline_latency_median = statistics.median(
        [r["latency_ms"] for r in baseline_rows]
    )
    baseline_rtt_median = statistics.median([r["rtt_ms"] for r in baseline_rows])
    after_latency_median = statistics.median([r["latency_ms"] for r in after_rows])
    after_rtt_median = statistics.median([r["rtt_ms"] for r in after_rows])
    delta = after_latency_median - baseline_latency_median
    rtt = after_rtt_median
    ratio = delta / rtt
    passed = delta <= rtt
    return {
        "criterion": "after_latency_median_ms - baseline_latency_median_ms <= after_rtt_median_ms (unrounded medians; artifact fields rounded for display)",
        "baseline_latency_median_ms": round(baseline_latency_median, 3),
        "after_latency_median_ms": round(after_latency_median, 3),
        "delta_median_ms": round(delta, 3),
        "after_rtt_median_ms": round(after_rtt_median, 3),
        "baseline_rtt_median_ms": round(baseline_rtt_median, 3),
        "delta_over_after_rtt": round(ratio, 4),
        "pass": passed,
    }


def main() -> int:
    root = repo_root()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", default=DEFAULT_BASE, help="pre-change revision")
    parser.add_argument("--post", default="HEAD", help="post-change revision")
    parser.add_argument(
        "--output",
        default=str(root / "crates/airhand-link/bench-results/m0-18-session-start-latency.json"),
    )
    parser.add_argument("--samples", type=int, default=100)
    parser.add_argument("--warmup", type=int, default=10)
    parser.add_argument("--delay-ms", type=int, default=10)
    parser.add_argument("--start-ms", type=int, default=5)
    parser.add_argument("--prewarm-ms", type=int, default=0)
    parser.add_argument("--runs", type=int, default=3)
    parser.add_argument("--profile", choices=("dev", "release"), default="dev")
    args = parser.parse_args()
    if args.runs < 1:
        raise SystemExit("--runs must be >= 1")
    if args.prewarm_ms > args.start_ms:
        raise SystemExit("--prewarm-ms must be <= --start-ms")

    harness = root / "crates/airhand-link/src/host/latency_bench.rs"
    with tempfile.TemporaryDirectory(prefix="rete-m0-18-latency-") as tmp:
        tmp_path = Path(tmp)
        base_tree = tmp_path / "baseline"
        post_tree = tmp_path / "after"
        base_rev, base_shimmed = export_rev(root, args.base, base_tree, harness)
        post_rev, post_shimmed = export_rev(root, args.post, post_tree, harness)
        if post_shimmed:
            raise SystemExit("post revision does not define Platform::prewarm")

        runs = []
        for run in range(1, args.runs + 1):
            # Alternate revision order across runs so slow drift does not always penalize one side.
            order = ("baseline", "after") if run % 2 == 1 else ("after", "baseline")
            raw = {}
            for side in order:
                tree = base_tree if side == "baseline" else post_tree
                raw[side] = run_one(
                    tree,
                    side,
                    tmp_path / f"{side}-run{run}-raw.csv",
                    args.samples,
                    args.warmup,
                    args.delay_ms,
                    args.start_ms,
                    args.prewarm_ms,
                    args.profile,
                )
            baseline_rows = raw["baseline"]
            after_rows = raw["after"]
            judgement = judge(baseline_rows, after_rows)
            runs.append(
                {
                    "run": run,
                    "order": list(order),
                    "baseline": summarize(baseline_rows),
                    "after": summarize(after_rows),
                    "judgement": judgement,
                }
            )
            print(
                f"run {run} ({' -> '.join(order)}): delta={judgement['delta_median_ms']:.3f} ms, "
                f"after_rtt={judgement['after_rtt_median_ms']:.3f} ms, "
                f"ratio={judgement['delta_over_after_rtt']:.4f}, "
                f"judgement={'PASS' if judgement['pass'] else 'FAIL'}"
            )

    all_baseline_rows = [r for run in runs for r in run["baseline"]["raw"]]
    all_after_rows = [r for run in runs for r in run["after"]["raw"]]
    pooled = judge(all_baseline_rows, all_after_rows)
    all_runs_pass = all(run["judgement"]["pass"] for run in runs)
    worst_ratio = max(run["judgement"]["delta_over_after_rtt"] for run in runs)
    overall_pass = all_runs_pass and pooled["pass"]
    judgement = {
        "criterion": pooled["criterion"],
        "runs_requested": args.runs,
        "runs_passed": sum(1 for run in runs if run["judgement"]["pass"]),
        "all_runs_pass": all_runs_pass,
        "pooled_baseline_latency_median_ms": pooled["baseline_latency_median_ms"],
        "pooled_after_latency_median_ms": pooled["after_latency_median_ms"],
        "pooled_delta_median_ms": pooled["delta_median_ms"],
        "pooled_after_rtt_median_ms": pooled["after_rtt_median_ms"],
        "pooled_delta_over_after_rtt": pooled["delta_over_after_rtt"],
        "worst_run_delta_over_after_rtt": worst_ratio,
        "pooled_pass": pooled["pass"],
        "pass": overall_pass,
        "note": "Synthetic in-process Platform; real capture hardware/relay measurement not performed. Do not treat as real-hardware AC #3 pass.",
    }
    artifact = {
        "issue": "M0-18",
        "scenario": {
            "samples": args.samples,
            "warmup": args.warmup,
            "runs": args.runs,
            "profile": args.profile,
            "one_way_delay_ms": args.delay_ms,
            "simulated_platform_start_ms": args.start_ms,
            "simulated_prewarm_ms": args.prewarm_ms,
            "prewarm_model": "total pre-Hello platform work START_MS; optional pure pre-warm portion PREWARM_MS overlaps the Confirm flight via Platform::prewarm (default 0: Desktop pre-warms only cached resource-free host identity; display/codec/encoder work stays after Confirm); pre-change revision never calls prewarm and pays full START_MS in start",
            "quic_connection": "fresh per sample; connection/TLS setup before timing",
            "latency": "controller establish start -> first HostMsg::Hello",
            "rtt": "same-session Ping/Pong median",
        },
        "revisions": {
            "baseline_pre_change": base_rev,
            "after_change": post_rev,
            "baseline_prewarm_compat_shim": base_shimmed,
        },
        "real_hardware_measurement": {
            "performed": False,
            "reason": "Synthetic in-process Platform harness only; no real capture device or relay session was run in this environment.",
            "issue_13_close_blocked": True,
        },
        "gate_decision_request": {
            "issue": 13,
            "acceptance_criterion": "AC #3",
            "status": "BLOCKED",
            "synthetic_repeated_pass": overall_pass,
            "request": "Do not close issue #13 AC #3. Re-run the frozen 100-sample pre/post scenario on real capture hardware/relay with the same builds before judging the <=1 RTT budget; synthetic evidence alone does not satisfy the real-hardware gate.",
        },
        "runs": runs,
        "judgement": judgement,
    }
    output = Path(args.output)
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(artifact, indent=2, ensure_ascii=False) + "\n")

    print(
        f"pooled: baseline={pooled['baseline_latency_median_ms']:.3f} ms, "
        f"after={pooled['after_latency_median_ms']:.3f} ms, "
        f"delta={pooled['delta_median_ms']:.3f} ms, "
        f"after_rtt={pooled['after_rtt_median_ms']:.3f} ms, "
        f"ratio={pooled['delta_over_after_rtt']:.4f}"
    )
    print(
        f"runs_passed={judgement['runs_passed']}/{args.runs} "
        f"worst_ratio={worst_ratio:.4f} overall={'PASS' if overall_pass else 'FAIL'}"
    )
    print(f"artifact={output}")
    return 0 if overall_pass else 1


if __name__ == "__main__":
    raise SystemExit(main())
