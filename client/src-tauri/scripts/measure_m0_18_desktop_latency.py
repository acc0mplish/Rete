#!/usr/bin/env python3
"""M0-18 real Desktop session-start latency: pre-change vs post-change (macOS).

Exports two git revisions with `git archive`, injects the ignored real Desktop
latency harness (`client/src-tauri/src/host/session/latency_bench.rs`) into both
trees, builds and runs 100 measured samples + 10 warmup per revision on the same
machine, and writes a JSON artifact with every raw sample, per-sample first real
video frame verification, and an explicit <= 1 RTT judgement.

Frozen scenario (matches the synthetic airhand-link measurement):
  * fresh delayed QUIC connection per sample (connection/TLS before timing)
  * one-way UDP relay delay 10 ms (Ping/Pong RTT measured per sample)
  * latency = controller establish start -> first HostMsg::Hello
  * criterion: after_latency_median - baseline_latency_median <= after_rtt_median
  * repeated 100-sample runs, alternating revision order to reduce drift bias

Real Desktop path:
  * drives the real Desktop Platform through airhand_link::host::serve
  * SessionMode::ViewOnly keeps pre-Hello Desktop work identical while avoiding
    input injection, privacy curtain, and control-only side effects
  * every sample must receive a first video packet produced by real screen
    capture (ScreenCaptureKit) + encoder (VideoToolbox), otherwise the run fails
    instead of producing a measurement artifact.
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
DEV_DEPS_BLOCK = """[target.'cfg(target_os = "macos")'.dev-dependencies]
# M0-18 real Desktop latency harness: loopback QUIC pair in the test binary.
rustls = { version = "0.23", default-features = false, features = ["ring", "std", "logging"] }
rcgen = { version = "0.14", default-features = false, features = ["ring"] }

"""


def repo_root() -> Path:
    return Path(__file__).resolve().parents[3]


def ensure_cargo_dev_deps(cargo_toml: Path) -> None:
    text = cargo_toml.read_text()
    if "rustls = " in text and "rcgen = " in text:
        return
    marker = "[profile.release]"
    if marker not in text:
        raise SystemExit(f"profile marker not found in {cargo_toml}")
    cargo_toml.write_text(text.replace(marker, DEV_DEPS_BLOCK + marker, 1))


def inject_harness(tree: Path, harness: Path) -> None:
    session_dir = tree / "client/src-tauri/src/host/session"
    session_dir.mkdir(parents=True, exist_ok=True)
    (session_dir / "latency_bench.rs").write_bytes(harness.read_bytes())
    session_rs = tree / "client/src-tauri/src/host/session.rs"
    text = session_rs.read_text()
    guarded = '#[cfg(all(test, target_os = "macos"))]\nmod latency_bench;\n'
    if "mod latency_bench;" not in text:
        session_rs.write_text(text + "\n" + guarded)
    else:
        old = "#[cfg(test)]\nmod latency_bench;\n"
        if old in text:
            session_rs.write_text(text.replace(old, guarded, 1))
    ensure_cargo_dev_deps(tree / "client/src-tauri/Cargo.toml")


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
    inject_harness(dest, harness)
    return full


def run_one(
    tree: Path,
    label: str,
    raw_path: Path,
    samples: int,
    warmup: int,
    delay_ms: int,
    video_timeout_ms: int,
    profile: str,
) -> list[dict]:
    env = os.environ.copy()
    # Isolate target directories per revision: a shared target dir can overwrite
    # artifacts with the same package hash and run the wrong revision's binary.
    env["CARGO_TARGET_DIR"] = str(tree / "target")
    env.update(
        {
            "AIRHAND_BENCH_LABEL": label,
            "AIRHAND_BENCH_SAMPLES": str(samples),
            "AIRHAND_BENCH_WARMUP": str(warmup),
            "AIRHAND_BENCH_DELAY_MS": str(delay_ms),
            "AIRHAND_BENCH_VIDEO_TIMEOUT_MS": str(video_timeout_ms),
            "AIRHAND_BENCH_RAW": str(raw_path),
        }
    )
    cmd = [
        "cargo",
        "test",
        "--lib",
        "host::session::latency_bench::desktop_session_start_latency_bench",
    ]
    if profile == "release":
        cmd.append("--release")
    cmd += ["--", "--ignored", "--nocapture"]
    proc = subprocess.run(
        cmd,
        cwd=tree / "client/src-tauri",
        env=env,
        text=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
    )
    if proc.returncode != 0:
        sys.stderr.write(proc.stdout)
        raise SystemExit(f"{label} desktop harness failed with exit {proc.returncode}")
    with raw_path.open(newline="") as f:
        rows = [
            {
                "sample": int(r["sample"]),
                "latency_ms": float(r["latency_ms"]),
                "rtt_ms": float(r["rtt_ms"]),
                "first_video_ms": None
                if r["first_video_ms"] in ("nan", "", "none")
                else float(r["first_video_ms"]),
                "displays": int(r["displays"]),
                "codecs": int(r["codecs"]),
            }
            for r in csv.DictReader(f)
        ]
    if len(rows) != samples:
        raise SystemExit(f"{label}: expected {samples} samples, got {len(rows)}")
    missing_video = [r["sample"] for r in rows if r["first_video_ms"] is None]
    if missing_video:
        raise SystemExit(
            f"{label}: real capture produced no first video frame for samples {missing_video[:10]}"
        )
    if any(r["displays"] <= 0 for r in rows):
        raise SystemExit(f"{label}: Hello reported zero real displays")
    if any(r["codecs"] <= 0 for r in rows):
        raise SystemExit(f"{label}: Hello reported zero real codecs")
    return rows


def p95(values: list[float]) -> float:
    ordered = sorted(values)
    return ordered[min(len(ordered) * 95 // 100, len(ordered) - 1)]


def summarize(rows: list[dict]) -> dict:
    lat = [r["latency_ms"] for r in rows]
    rtt = [r["rtt_ms"] for r in rows]
    video = [r["first_video_ms"] for r in rows]
    return {
        "samples": len(rows),
        "latency_median_ms": round(statistics.median(lat), 3),
        "latency_p95_ms": round(p95(lat), 3),
        "latency_min_ms": round(min(lat), 3),
        "latency_max_ms": round(max(lat), 3),
        "rtt_median_ms": round(statistics.median(rtt), 3),
        "rtt_p95_ms": round(p95(rtt), 3),
        "first_video_median_ms": round(statistics.median(video), 3),
        "first_video_p95_ms": round(p95(video), 3),
        "displays": max(r["displays"] for r in rows),
        "codecs": max(r["codecs"] for r in rows),
        "real_capture_video_samples": len(video),
        "raw": rows,
    }


def judge(baseline_rows: list[dict], after_rows: list[dict]) -> dict:
    # Judge using unrounded medians (rounding near the 1 RTT boundary must not flip the verdict)
    baseline_latency_median = statistics.median([r["latency_ms"] for r in baseline_rows])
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


def command_output(cmd: list[str]) -> str:
    try:
        return subprocess.run(cmd, check=True, text=True, capture_output=True).stdout.strip()
    except Exception as e:  # noqa: BLE001
        return f"unavailable ({e})"


def machine_info() -> dict:
    return {
        "os": command_output(["sw_vers", "-productVersion"]),
        "os_build": command_output(["sw_vers", "-buildVersion"]),
        "kernel": command_output(["uname", "-r"]),
        "arch": command_output(["uname", "-m"]),
        "model": command_output(["sysctl", "-n", "hw.model"]),
        "cpu": command_output(["sysctl", "-n", "machdep.cpu.brand_string"]),
    }


def main() -> int:
    root = repo_root()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", default=DEFAULT_BASE, help="pre-change revision")
    parser.add_argument("--post", default="HEAD", help="post-change revision")
    parser.add_argument(
        "--output",
        default=str(
            root
            / "client/src-tauri/bench-results/m0-18-desktop-session-start-latency.json"
        ),
    )
    parser.add_argument("--samples", type=int, default=100)
    parser.add_argument("--warmup", type=int, default=10)
    parser.add_argument("--delay-ms", type=int, default=10)
    parser.add_argument("--video-timeout-ms", type=int, default=5000)
    parser.add_argument("--runs", type=int, default=3)
    parser.add_argument("--profile", choices=("dev", "release"), default="dev")
    args = parser.parse_args()
    if args.runs < 1:
        raise SystemExit("--runs must be >= 1")
    if args.video_timeout_ms <= 0:
        raise SystemExit("--video-timeout-ms must be positive to verify real capture")

    harness = (
        root
        / "client/src-tauri/src/host/session/latency_bench.rs"
    )
    with tempfile.TemporaryDirectory(prefix="rete-m0-18-desktop-latency-") as tmp:
        tmp_path = Path(tmp)
        base_tree = tmp_path / "baseline"
        post_tree = tmp_path / "after"
        base_rev = export_rev(root, args.base, base_tree, harness)
        post_rev = export_rev(root, args.post, post_tree, harness)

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
                    args.video_timeout_ms,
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
    real_capture_ok = all(
        run["baseline"]["real_capture_video_samples"] == args.samples
        and run["after"]["real_capture_video_samples"] == args.samples
        and run["baseline"]["displays"] > 0
        and run["after"]["displays"] > 0
        and run["baseline"]["codecs"] > 0
        and run["after"]["codecs"] > 0
        for run in runs
    )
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
        "pass": overall_pass and real_capture_ok,
        "real_capture_verified": real_capture_ok,
    }
    artifact = {
        "issue": "M0-18",
        "scenario": {
            "platform": "macOS real Desktop Platform (SessionMode::ViewOnly)",
            "samples": args.samples,
            "warmup": args.warmup,
            "runs": args.runs,
            "profile": args.profile,
            "one_way_delay_ms": args.delay_ms,
            "video_timeout_ms": args.video_timeout_ms,
            "quic_connection": "fresh per sample; connection/TLS setup before timing",
            "latency": "controller establish start -> first HostMsg::Hello",
            "rtt": "same-session Ping/Pong median",
            "capture_path": "real Desktop -> Pipeline -> ScreenCaptureKit -> VideoToolbox; every sample must produce a first video packet",
            "view_only_reason": "ViewOnly keeps the pre-Hello Desktop display/codec path identical to Desktop mode while avoiding input injection and privacy curtain side effects during 100-sample benchmarking",
            "real_desktop_prewarm": "Only cached resource-free host identity (post R1 P7); no display/codec/capture/encoder/audio/mic/files/direct/camera work before Confirm",
            "remote_relay_residual": "M1: repeat this scenario on a real remote relay/network; R1 accepted loopback delayed UDP real-hardware evidence for AC3.",
        },
        "revisions": {
            "baseline_pre_change": base_rev,
            "after_change": post_rev,
        },
        "machine": machine_info(),
        "real_hardware_measurement": {
            "performed": True,
            "capture_hardware": "macOS real display via ScreenCaptureKit",
            "relay": "in-process loopback UDP relay with 10 ms one-way delay",
            "remote_relay_performed": False,
            "m1_residual": "Repeat on a real remote relay/network; R1 accepted loopback delayed UDP real-hardware evidence for AC3.",
            "video_samples_verified": real_capture_ok,
            "note": "Loopback relay (not a remote internet relay); same host hardware for pre/post.",
        },
        "gate_decision_request": {
            "issue": 13,
            "acceptance_criterion": "AC #3",
            "status": "PASS" if judgement["pass"] else "FAIL",
            "request": "R1 confirmed real-hardware AC3 evidence is valid with loopback relay; remote relay measurement remains M1 residual. Do not close #13 from this script; main updates M0-21 report/checker after merge.",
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
        f"worst_ratio={worst_ratio:.4f} real_capture={real_capture_ok} "
        f"overall={'PASS' if judgement['pass'] else 'FAIL'}"
    )
    print(f"artifact={output}")
    return 0 if judgement["pass"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
