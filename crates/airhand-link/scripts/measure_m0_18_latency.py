#!/usr/bin/env python3
"""M0-18 session-start latency: pre-change vs post-change (frozen scenario).

Exports two git revisions with `git archive`, injects the ignored Rust harness
(`crates/airhand-link/src/host/latency_bench.rs`) into both trees, runs
100 samples + 10 warmup per revision on the same machine, and writes a JSON
artifact containing every raw sample plus an explicit <= 1 RTT judgement.

Frozen scenario:
  * fresh delayed QUIC connection per sample (connection/TLS before timing)
  * one-way UDP relay delay 10 ms (Ping/Pong RTT measured per sample)
  * 5 ms simulated platform-start work
  * latency = controller `establish` start -> first `HostMsg::Hello`
  * criterion: after_latency_median - baseline_latency_median <= after_rtt_median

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


def export_rev(root: Path, rev: str, dest: Path, harness: Path) -> str:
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
    return full


def run_one(
    tree: Path,
    label: str,
    raw_path: Path,
    samples: int,
    warmup: int,
    delay_ms: int,
    start_ms: int,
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
            "AIRHAND_BENCH_RAW": str(raw_path),
        }
    )
    proc = subprocess.run(
        [
            "cargo",
            "test",
            "-p",
            "airhand-link",
            "--lib",
            "session_start_latency_bench",
            "--locked",
            "--",
            "--ignored",
            "--nocapture",
        ],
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
    args = parser.parse_args()

    harness = root / "crates/airhand-link/src/host/latency_bench.rs"
    with tempfile.TemporaryDirectory(prefix="rete-m0-18-latency-") as tmp:
        tmp_path = Path(tmp)
        base_tree = tmp_path / "baseline"
        post_tree = tmp_path / "after"
        base_rev = export_rev(root, args.base, base_tree, harness)
        post_rev = export_rev(root, args.post, post_tree, harness)

        baseline_rows = run_one(
            base_tree,
            "baseline",
            tmp_path / "baseline-raw.csv",
            args.samples,
            args.warmup,
            args.delay_ms,
            args.start_ms,
        )
        after_rows = run_one(
            post_tree,
            "after",
            tmp_path / "after-raw.csv",
            args.samples,
            args.warmup,
            args.delay_ms,
            args.start_ms,
        )

    baseline = summarize(baseline_rows)
    after = summarize(after_rows)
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
    judgement = {
        "criterion": "after_latency_median_ms - baseline_latency_median_ms <= after_rtt_median_ms (unrounded medians; artifact fields rounded for display)",
        "baseline_latency_median_ms": baseline["latency_median_ms"],
        "after_latency_median_ms": after["latency_median_ms"],
        "delta_median_ms": round(delta, 3),
        "after_rtt_median_ms": after["rtt_median_ms"],
        "baseline_rtt_median_ms": baseline["rtt_median_ms"],
        "delta_over_after_rtt": round(ratio, 4),
        "pass": passed,
        "note": "Synthetic in-process Platform; real capture hardware/relay measurement not performed. Do not treat as real-hardware AC #3 pass.",
    }
    artifact = {
        "issue": "M0-18",
        "scenario": {
            "samples": args.samples,
            "warmup": args.warmup,
            "one_way_delay_ms": args.delay_ms,
            "simulated_platform_start_ms": args.start_ms,
            "quic_connection": "fresh per sample; connection/TLS setup before timing",
            "latency": "controller establish start -> first HostMsg::Hello",
            "rtt": "same-session Ping/Pong median",
        },
        "revisions": {"baseline_pre_change": base_rev, "after_change": post_rev},
        "baseline": baseline,
        "after": after,
        "judgement": judgement,
    }
    output = Path(args.output)
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(artifact, indent=2, ensure_ascii=False) + "\n")

    print(
        f"baseline ({base_rev}): latency median={baseline['latency_median_ms']:.3f} ms "
        f"rtt median={baseline['rtt_median_ms']:.3f} ms"
    )
    print(
        f"after    ({post_rev}): latency median={after['latency_median_ms']:.3f} ms "
        f"rtt median={after['rtt_median_ms']:.3f} ms"
    )
    print(
        f"delta median={delta:.3f} ms; after rtt median={rtt:.3f} ms; "
        f"delta/after_rtt={ratio:.4f}; judgement={'PASS' if passed else 'FAIL'}"
    )
    print(f"artifact={output}")
    return 0 if passed else 1


if __name__ == "__main__":
    raise SystemExit(main())
