#!/usr/bin/env python3
"""Guard against re-introducing Chinese (Han) strings in tracked files.

Frozen detection range:
  - CJK Unified Ideographs Extension A: U+3400-U+4DBF
  - CJK Unified Ideographs:            U+4E00-U+9FFF

A "string" is one UTF-8 text line (without its line terminator) that contains
at least one character in the detection range. The baseline is a repository-wide
multiset of those strings, stored as SHA-256(line) plus occurrence count.

Only increases fail: a new Han string, or an existing Han string whose count
grows, fails. File moves and removals do not change the multiset and pass.
Exclusions come only from the explicit golden/fixture path list; comments and
docs are always scanned.

Baseline immutability: PRs must not regenerate the baseline. CI/R1 verifies
that the baseline file diff against a reference is 0 with
--check-baseline-unchanged REF. The initial PR bootstrap uses a commit that
contains the baseline (e.g. d350559) as PR evidence; after baseline
introduction, PRs and M0-19 use the PR base commit as REF. Updates to the
baseline require a separate approved PR. --write-baseline is not for normal
PR use.

Usage:
  python3 scripts/string_guard.py
  python3 scripts/string_guard.py --root PATH --baseline PATH --excludes PATH
  python3 scripts/string_guard.py --check-baseline-unchanged REF
  python3 scripts/string_guard.py --write-baseline   (freeze/regenerate; not CI)
"""
from __future__ import annotations

import argparse
import hashlib
import os
import re
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path, PurePosixPath

DETECTION_RANGES = ((0x3400, 0x4DBF), (0x4E00, 0x9FFF))
HAN_RE = re.compile(
    "["
    + chr(0x3400)
    + "-"
    + chr(0x4DBF)
    + chr(0x4E00)
    + "-"
    + chr(0x9FFF)
    + "]"
)
SHA256_RE = re.compile(r"[0-9a-f]{64}")
GOLDEN_FIXTURE_SEGMENTS = frozenset({"golden", "fixture", "fixtures"})

SCRIPT_DIR = Path(__file__).resolve().parent
DEFAULT_ROOT = SCRIPT_DIR.parent
DEFAULT_BASELINE = SCRIPT_DIR / "string_guard_baseline.tsv"
DEFAULT_EXCLUDES = SCRIPT_DIR / "string_guard_excludes.txt"

BASELINE_HEADER = (
    "# Frozen baseline for scripts/string_guard.py.\n"
    "# Multiset of tracked UTF-8 text lines containing U+3400-U+4DBF or U+4E00-U+9FFF.\n"
    "# Format: sha256(line) <TAB> count\n"
    "# Do not regenerate to admit new Chinese strings.\n"
)


@dataclass
class ScanResult:
    counts: dict[str, int]
    texts: dict[str, str]
    files_scanned: int
    files_with_han: int

    @property
    def total(self) -> int:
        return sum(self.counts.values())


def load_excludes(path: Path) -> list[str]:
    """Read the golden/fixture exclusion list.

    Every entry must have a path segment exactly equal to golden, fixture, or
    fixtures. Comments and docs may never be excluded: any entry with a docs
    path segment is rejected even if it also has a golden/fixture segment.
    Patterns are relative to the repository root and use PurePosixPath.match
    semantics (a leading **/ is also matched relative to the root).
    """
    patterns: list[str] = []
    for lineno, raw in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        item = raw.strip()
        if not item or item.startswith("#"):
            continue
        if item.startswith("./"):
            item = item[2:]
        if not item:
            continue
        segments = PurePosixPath(item).parts
        if item.startswith("/") or ".." in segments:
            raise ValueError(
                f"{path}:{lineno}: exclusion must be a relative path/glob: {item!r}"
            )
        if any(segment.lower() == "docs" for segment in segments):
            raise ValueError(
                f"{path}:{lineno}: docs paths may never be excluded: {item!r}"
            )
        if not any(segment in GOLDEN_FIXTURE_SEGMENTS for segment in segments):
            raise ValueError(
                f"{path}:{lineno}: only path segments exactly golden/fixture/fixtures "
                f"may be excluded: {item!r}"
            )
        patterns.append(item)
    return patterns


def is_excluded(relpath: str, patterns: list[str]) -> bool:
    path = PurePosixPath(relpath)
    for pattern in patterns:
        candidates = [pattern]
        if pattern.startswith("**/"):
            candidates.append(pattern[3:])
        for candidate in candidates:
            if path.match(candidate):
                return True
    return False


def tracked_files(root: Path) -> list[str]:
    completed = subprocess.run(
        ["git", "-C", str(root), "ls-files", "-z"],
        check=True,
        capture_output=True,
    )
    return [os.fsdecode(name) for name in completed.stdout.split(b"\0") if name]


def scan_repo(root: Path, patterns: list[str]) -> ScanResult:
    counts: dict[str, int] = {}
    texts: dict[str, str] = {}
    files_scanned = 0
    files_with_han = 0

    for relpath in tracked_files(root):
        if is_excluded(relpath, patterns):
            continue
        try:
            data = (root / relpath).read_bytes()
        except OSError:
            continue
        # Binary files are not strings; skip NUL bytes and non-UTF-8 files.
        if b"\0" in data:
            continue
        try:
            text = data.decode("utf-8")
        except UnicodeDecodeError:
            continue

        files_scanned += 1
        found = False
        for line in text.split("\n"):
            if line.endswith("\r"):
                line = line[:-1]
            if not HAN_RE.search(line):
                continue
            found = True
            digest = hashlib.sha256(line.encode("utf-8")).hexdigest()
            counts[digest] = counts.get(digest, 0) + 1
            texts[digest] = line
        if found:
            files_with_han += 1

    return ScanResult(counts, texts, files_scanned, files_with_han)


def load_baseline(path: Path) -> dict[str, int]:
    baseline: dict[str, int] = {}
    for lineno, raw in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        parts = line.split("\t")
        if len(parts) != 2 or not SHA256_RE.fullmatch(parts[0]):
            raise ValueError(f"{path}:{lineno}: expected '<sha256>\\t<count>'")
        digest, count_text = parts
        if not count_text.isdigit() or int(count_text) <= 0:
            raise ValueError(f"{path}:{lineno}: count must be a positive integer")
        if digest in baseline:
            raise ValueError(f"{path}:{lineno}: duplicate baseline hash {digest}")
        baseline[digest] = int(count_text)
    return baseline


def write_baseline(scan: ScanResult, path: Path) -> None:
    rows = [BASELINE_HEADER.rstrip("\n")]
    for digest in sorted(scan.counts):
        rows.append(f"{digest}\t{scan.counts[digest]}")
    path.write_text("\n".join(rows) + "\n", encoding="utf-8")


def check_baseline_unchanged(root: Path, baseline: Path, ref: str) -> int:
    baseline = baseline.resolve()
    try:
        relpath = baseline.relative_to(root).as_posix()
    except ValueError:
        print(
            f"ERROR: baseline must be inside --root to check git diff: {baseline}",
            file=sys.stderr,
        )
        return 2
    try:
        current = baseline.read_bytes()
    except OSError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 2
    completed = subprocess.run(
        ["git", "-C", str(root), "show", f"{ref}:{relpath}"],
        capture_output=True,
    )
    if completed.returncode != 0:
        detail = completed.stderr.decode("utf-8", "replace").strip()
        print(f"ERROR: git show {ref}:{relpath} failed: {detail}", file=sys.stderr)
        return 2
    if current != completed.stdout:
        print(
            f"FAIL: baseline {relpath} differs from {ref}:{relpath} "
            "(baseline immutability violated; update requires a separate approved PR)",
            file=sys.stderr,
        )
        return 1
    print(f"OK: baseline {relpath} unchanged from {ref}:{relpath}")
    return 0


def find_violations(
    scan: ScanResult, baseline: dict[str, int]
) -> list[tuple[str, str, int, int]]:
    violations: list[tuple[str, str, int, int]] = []
    for digest, current in scan.counts.items():
        allowed = baseline.get(digest, 0)
        if current > allowed:
            violations.append((digest, scan.texts[digest], allowed, current))
    violations.sort(key=lambda item: (item[1], item[0]))
    return violations


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description=(
            "Fail when a tracked Han string is new or its occurrence count "
            "increases over the frozen baseline."
        )
    )
    parser.add_argument("--root", type=Path, default=DEFAULT_ROOT)
    parser.add_argument("--baseline", type=Path, default=DEFAULT_BASELINE)
    parser.add_argument("--excludes", type=Path, default=DEFAULT_EXCLUDES)
    parser.add_argument(
        "--check-baseline-unchanged",
        metavar="REF",
        help="fail if --baseline bytes differ from REF:<baseline path>",
    )
    parser.add_argument(
        "--write-baseline",
        action="store_true",
        help="write the current multiset to --baseline instead of checking",
    )
    parser.add_argument("--max-reported", type=int, default=20)
    args = parser.parse_args(argv)
    if args.write_baseline and args.check_baseline_unchanged is not None:
        parser.error("--write-baseline and --check-baseline-unchanged are mutually exclusive")

    root = args.root.resolve()
    if args.check_baseline_unchanged is not None:
        return check_baseline_unchanged(root, args.baseline, args.check_baseline_unchanged)
    try:
        patterns = load_excludes(args.excludes)
        scan = scan_repo(root, patterns)
        if args.write_baseline:
            write_baseline(scan, args.baseline)
            print(
                f"Wrote baseline {args.baseline}: {scan.total} occurrences, "
                f"{len(scan.counts)} distinct strings, {scan.files_with_han} files"
            )
            return 0
        baseline = load_baseline(args.baseline)
    except (OSError, ValueError, subprocess.CalledProcessError) as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 2

    violations = find_violations(scan, baseline)
    if not violations:
        print(
            f"OK: no new or increased Han strings ({scan.total} occurrences in "
            f"{scan.files_with_han} files; baseline {sum(baseline.values())})"
        )
        return 0

    print(
        f"FAIL: {len(violations)} new or increased Han string(s) "
        f"({scan.total} occurrences; baseline {sum(baseline.values())}):",
        file=sys.stderr,
    )
    limit = max(0, args.max_reported)
    for _digest, text, allowed, current in violations[:limit]:
        print(f"  baseline {allowed} -> current {current}: {text}", file=sys.stderr)
    if len(violations) > limit:
        print(f"  ... and {len(violations) - limit} more", file=sys.stderr)
    print(
        "New/changed strings may use en source + ko only; do not add Chinese strings.",
        file=sys.stderr,
    )
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
