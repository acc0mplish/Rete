#!/usr/bin/env python3
"""Tests for scripts/string_guard.py using temporary git fixtures."""
from __future__ import annotations

import hashlib
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

GUARD = Path(__file__).resolve().parent / "string_guard.py"

HAN_ITEM = chr(0x4E2D) + chr(0x6587)          # U+4E2D U+6587
HAN_ALTERNATE = chr(0x4F60) + chr(0x597D)     # U+4F60 U+597D
HAN_EXT_A = chr(0x3400)                       # U+3400, Extension A
HAN_EDGE = chr(0x9FFF)                        # U+9FFF, upper edge
KOREAN = chr(0xD55C) + chr(0xAE00)            # U+D55C U+AE00 (Hangul)

BASE_FILES = {
    "src/app.ts": 'const title = "' + HAN_ITEM + '";\n',
    "docs/guide.md": "Existing guide: " + HAN_ITEM + "\n",
    "src/main.rs": 'fn main() { println!("hello"); }\n',
}


class StringGuardTests(unittest.TestCase):
    def git(self, root: Path, *args: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            ["git", "-C", str(root), *args],
            check=True,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
        )

    def run_guard(
        self,
        root: Path,
        baseline: Path,
        excludes: Path,
        *extra: str,
    ) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [
                sys.executable,
                str(GUARD),
                "--root",
                str(root),
                "--baseline",
                str(baseline),
                "--excludes",
                str(excludes),
                *extra,
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            env={**os.environ, "PYTHONUTF8": "1"},
        )

    def write_file(self, root: Path, rel: str, content: str) -> None:
        path = root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")

    def make_fixture(
        self,
        files: dict[str, str],
        excludes: tuple[str, ...] = (),
    ) -> tuple[Path, Path, Path]:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        work = Path(tmp.name)
        root = work / "repo"
        root.mkdir()
        for rel, content in files.items():
            self.write_file(root, rel, content)

        excludes_path = work / "excludes.txt"
        excludes_path.write_text(
            "\n".join(excludes) + ("\n" if excludes else ""),
            encoding="utf-8",
        )
        baseline = work / "baseline.tsv"

        self.git(root, "init", "-q")
        self.git(root, "add", "-A")
        result = self.run_guard(root, baseline, excludes_path, "--write-baseline")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(baseline.exists())
        baseline.read_text(encoding="ascii")
        return root, baseline, excludes_path

    def test_untouched_baseline_passes(self) -> None:
        root, baseline, excludes = self.make_fixture(BASE_FILES)
        result = self.run_guard(root, baseline, excludes)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("OK:", result.stdout)
        self.assertNotIn("FAIL:", result.stderr)

    def test_adding_chinese_string_fails(self) -> None:
        root, baseline, excludes = self.make_fixture(BASE_FILES)
        self.write_file(root, "src/new.ts", 'const x = "' + HAN_ALTERNATE + '";\n')
        self.git(root, "add", "-A")
        result = self.run_guard(root, baseline, excludes)
        self.assertEqual(result.returncode, 1)
        self.assertIn("FAIL:", result.stderr)
        self.assertIn("baseline 0 -> current 1", result.stderr)

    def test_changing_chinese_string_fails(self) -> None:
        root, baseline, excludes = self.make_fixture(BASE_FILES)
        self.write_file(
            root,
            "src/app.ts",
            'const title = "' + HAN_ALTERNATE + '";\n',
        )
        self.git(root, "add", "-A")
        result = self.run_guard(root, baseline, excludes)
        self.assertEqual(result.returncode, 1)
        self.assertIn("FAIL:", result.stderr)
        self.assertIn("baseline 0 -> current 1", result.stderr)

    def test_adding_han_to_existing_string_fails(self) -> None:
        root, baseline, excludes = self.make_fixture(BASE_FILES)
        self.write_file(
            root,
            "src/main.rs",
            'fn main() { println!("hello ' + HAN_ITEM + '"); }\n',
        )
        self.git(root, "add", "-A")
        result = self.run_guard(root, baseline, excludes)
        self.assertEqual(result.returncode, 1)
        self.assertIn("FAIL:", result.stderr)
        self.assertIn("baseline 0 -> current 1", result.stderr)

    def test_removing_baseline_entry_fails(self) -> None:
        root, baseline, excludes = self.make_fixture(BASE_FILES)
        line = 'const title = "' + HAN_ITEM + '";'
        digest = hashlib.sha256(line.encode("utf-8")).hexdigest()
        rows = [
            row
            for row in baseline.read_text(encoding="utf-8").splitlines()
            if not row.startswith(digest + "\t")
        ]
        baseline.write_text("\n".join(rows) + "\n", encoding="utf-8")
        result = self.run_guard(root, baseline, excludes)
        self.assertEqual(result.returncode, 1)
        self.assertIn("baseline 0 -> current 1", result.stderr)

    def test_changing_baseline_entry_fails(self) -> None:
        root, baseline, excludes = self.make_fixture(BASE_FILES)
        line = 'const title = "' + HAN_ITEM + '";'
        digest = hashlib.sha256(line.encode("utf-8")).hexdigest()
        replacement = "f" * 64
        text = baseline.read_text(encoding="utf-8")
        baseline.write_text(
            text.replace(digest + "\t", replacement + "\t"),
            encoding="utf-8",
        )
        result = self.run_guard(root, baseline, excludes)
        self.assertEqual(result.returncode, 1)
        self.assertIn("baseline 0 -> current 1", result.stderr)

    def test_file_move_passes(self) -> None:
        root, baseline, excludes = self.make_fixture(BASE_FILES)
        (root / "moved").mkdir()
        self.git(root, "mv", "src/app.ts", "moved/app.ts")
        result = self.run_guard(root, baseline, excludes)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("OK:", result.stdout)

    def test_removing_chinese_string_passes(self) -> None:
        root, baseline, excludes = self.make_fixture(BASE_FILES)
        self.write_file(root, "src/app.ts", 'const title = "removed";\n')
        (root / "docs/guide.md").unlink()
        self.git(root, "add", "-A")
        result = self.run_guard(root, baseline, excludes)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("OK:", result.stdout)

    def test_increasing_existing_string_count_fails(self) -> None:
        root, baseline, excludes = self.make_fixture(BASE_FILES)
        self.write_file(root, "src/copy.md", "Existing guide: " + HAN_ITEM + "\n")
        self.git(root, "add", "-A")
        result = self.run_guard(root, baseline, excludes)
        self.assertEqual(result.returncode, 1)
        self.assertIn("baseline 1 -> current 2", result.stderr)

    def test_extension_a_and_upper_edge_fail(self) -> None:
        root, baseline, excludes = self.make_fixture(BASE_FILES)
        self.write_file(root, "src/ext-a.ts", 'const a = "' + HAN_EXT_A + '";\n')
        self.write_file(root, "src/edge.ts", 'const b = "' + HAN_EDGE + '";\n')
        self.git(root, "add", "-A")
        result = self.run_guard(root, baseline, excludes)
        self.assertEqual(result.returncode, 1)
        self.assertIn("FAIL: 2 new or increased Han string(s)", result.stderr)

    def test_new_english_and_korean_strings_pass(self) -> None:
        root, baseline, excludes = self.make_fixture(BASE_FILES)
        self.write_file(
            root,
            "src/new.ts",
            'const en = "hello";\nconst ko = "' + KOREAN + '";\n',
        )
        self.git(root, "add", "-A")
        result = self.run_guard(root, baseline, excludes)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("OK:", result.stdout)

    def test_only_listed_golden_fixtures_are_excluded(self) -> None:
        root, baseline, excludes = self.make_fixture(
            BASE_FILES,
            excludes=("**/fixtures/**",),
        )
        self.write_file(
            root,
            "tests/fixtures/golden.txt",
            "Golden: " + HAN_ALTERNATE + "\n",
        )
        self.git(root, "add", "-A")
        result = self.run_guard(root, baseline, excludes)
        self.assertEqual(result.returncode, 0, result.stderr)

        self.write_file(root, "docs/extra.md", "Doc: " + HAN_ALTERNATE + "\n")
        self.write_file(
            root,
            "src/comment.ts",
            "// comment " + HAN_ALTERNATE + "\n",
        )
        self.git(root, "add", "-A")
        result = self.run_guard(root, baseline, excludes)
        self.assertEqual(result.returncode, 1)
        self.assertIn("FAIL: 2 new or increased Han string(s)", result.stderr)

    def test_golden_and_fixture_segments_accepted(self) -> None:
        root, baseline, excludes = self.make_fixture(
            BASE_FILES,
            excludes=("**/golden/**", "tests/fixtures/**"),
        )
        self.write_file(root, "tests/golden/add.txt", "Golden: " + HAN_ALTERNATE + "\n")
        self.write_file(root, "tests/fixtures/add.txt", "Fixture: " + HAN_ALTERNATE + "\n")
        self.git(root, "add", "-A")
        result = self.run_guard(root, baseline, excludes)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("OK:", result.stdout)

    def test_non_golden_exclusion_is_rejected(self) -> None:
        root, baseline, excludes = self.make_fixture(BASE_FILES)
        excludes.write_text("src/**\n", encoding="utf-8")
        result = self.run_guard(root, baseline, excludes)
        self.assertEqual(result.returncode, 2)
        self.assertIn("golden/fixture/fixtures", result.stderr)

    def test_exclusion_requires_exact_segment(self) -> None:
        root, baseline, excludes = self.make_fixture(BASE_FILES)
        excludes.write_text("tests/fixture.txt\n", encoding="utf-8")
        result = self.run_guard(root, baseline, excludes)
        self.assertEqual(result.returncode, 2)
        self.assertIn("golden/fixture/fixtures", result.stderr)

    def test_docs_fixture_exclusion_is_rejected(self) -> None:
        root, baseline, excludes = self.make_fixture(BASE_FILES)
        excludes.write_text("docs/fixture.md\n", encoding="utf-8")
        result = self.run_guard(root, baseline, excludes)
        self.assertEqual(result.returncode, 2)
        self.assertIn("docs paths may never be excluded", result.stderr)

    def test_baseline_unchanged_check(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        work = Path(tmp.name)
        root = work / "repo"
        root.mkdir()
        for rel, content in BASE_FILES.items():
            self.write_file(root, rel, content)
        excludes = work / "excludes.txt"
        excludes.write_text("", encoding="utf-8")
        baseline = root / "scripts/string_guard_baseline.tsv"
        baseline.parent.mkdir(parents=True)

        self.git(root, "init", "-q")
        self.git(root, "add", "-A")
        result = self.run_guard(root, baseline, excludes, "--write-baseline")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.git(root, "add", "-A")
        self.git(
            root,
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "-q",
            "-m",
            "base",
        )

        result = self.run_guard(
            root, baseline, excludes, "--check-baseline-unchanged", "HEAD"
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("OK: baseline", result.stdout)

        baseline.write_text("# changed\n" + baseline.read_text(encoding="utf-8"), encoding="utf-8")
        result = self.run_guard(
            root, baseline, excludes, "--check-baseline-unchanged", "HEAD"
        )
        self.assertEqual(result.returncode, 1)
        self.assertIn("FAIL: baseline", result.stderr)


if __name__ == "__main__":
    unittest.main(verbosity=2)
