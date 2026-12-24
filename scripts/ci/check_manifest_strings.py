#!/usr/bin/env python3
"""Manifest seed string en/ko check (M0-19, handoff from M0-26/M0-04).

Fails when manifest seed artifacts contain a Han character
(U+3400-U+4DBF, U+4E00-U+9FFF) or any non-ASCII character outside Hangul.
The check decodes JSON strings (so \\uXXXX escapes are caught too) and scans
the generated Rust seed table line by line.

Usage:
  python3 scripts/ci/check_manifest_strings.py [--root PATH]
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

DEFAULT_FILES = (
    "crates/airhand-module/seeds/manifests.json",
    "crates/airhand-module/seeds/profile_matrix.json",
    "client/src/modules/pilot-targets.json",
    "crates/airhand-module/src/manifest/seeds.rs",
)

HAN_RE = re.compile("[\u3400-\u4dbf\u4e00-\u9fff]")
HANGUL_RANGES = (
    (0x1100, 0x11FF),
    (0x3130, 0x318F),
    (0xAC00, 0xD7A3),
)


def is_allowed_char(character: str) -> bool:
    code = ord(character)
    if code < 0x80:
        return True
    return any(start <= code <= end for start, end in HANGUL_RANGES)


def describe(character: str) -> str:
    if HAN_RE.match(character):
        return f"Han U+{ord(character):04X}"
    return f"non-en/ko U+{ord(character):04X}"


def walk_json(value, path: str, problems: list[str], counter: list[int]) -> None:
    if isinstance(value, dict):
        for key, item in value.items():
            walk_string(str(key), f"{path}.<key:{key}>", problems, counter)
            walk_json(item, f"{path}.{key}", problems, counter)
    elif isinstance(value, list):
        for index, item in enumerate(value):
            walk_json(item, f"{path}[{index}]", problems, counter)
    elif isinstance(value, str):
        walk_string(value, path, problems, counter)
    else:
        # Numbers, booleans and null are not strings.
        counter[0] += 0


def walk_string(text: str, path: str, problems: list[str], counter: list[int]) -> None:
    counter[0] += 1
    bad = {character for character in text if not is_allowed_char(character)}
    for character in sorted(bad):
        problems.append(f"{path}: forbidden {describe(character)} in {text!r}")


def check_json_file(path: Path, label: str) -> tuple[list[str], int]:
    problems: list[str] = []
    counter = [0]
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        return [f"{label}: cannot parse JSON: {exc}"], 0
    walk_json(data, "$", problems, counter)
    return [f"{label}: {problem}" for problem in problems], counter[0]


def check_text_file(path: Path, label: str) -> tuple[list[str], int]:
    problems: list[str] = []
    try:
        text = path.read_text(encoding="utf-8")
    except OSError as exc:
        return [f"{label}: cannot read: {exc}"], 0
    for lineno, line in enumerate(text.splitlines(), 1):
        bad = sorted({character for character in line if not is_allowed_char(character)})
        for character in bad:
            problems.append(f"{label}:{lineno}: forbidden {describe(character)}")
    return problems, len(text.splitlines())


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[2])
    args = parser.parse_args(argv)
    root = args.root.resolve()

    problems: list[str] = []
    total_strings = 0
    checked = 0
    for rel in DEFAULT_FILES:
        path = root / rel
        if not path.exists():
            problems.append(f"{rel}: missing manifest seed artifact")
            continue
        checked += 1
        if path.suffix == ".json":
            file_problems, count = check_json_file(path, rel)
        else:
            file_problems, count = check_text_file(path, rel)
        problems.extend(file_problems)
        total_strings += count

    if problems:
        print(f"FAIL: manifest seed strings are not en/ko only ({len(problems)} problem(s))", file=sys.stderr)
        for problem in problems[:40]:
            print(f"  {problem}", file=sys.stderr)
        if len(problems) > 40:
            print(f"  ... and {len(problems) - 40} more", file=sys.stderr)
        return 1
    print(
        f"OK: manifest seed strings are en/ko only "
        f"({checked} files, {total_strings} strings scanned)"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
