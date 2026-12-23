#!/usr/bin/env python3
"""Negative fixture tests for docs/prd/check_appendices.py."""
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

PRD_DIR = Path(__file__).resolve().parents[1]
CHECKER = PRD_DIR / "check_appendices.py"
INPUTS = (
    "PRD-1-module-foundation.md",
    "PRD-2-protocol.md",
    "PRD-3-policy-entitlement.md",
    "PRD-rest-categories.md",
    "INVENTORY.md",
)


class CheckAppendicesNegativeTests(unittest.TestCase):
    def run_mutated(self, mutate):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            for name in INPUTS:
                shutil.copy2(PRD_DIR / name, tmp_path / name)
            prd1 = tmp_path / "PRD-1-module-foundation.md"
            prd1.write_text(mutate(prd1.read_text(encoding="utf-8")), encoding="utf-8")
            return subprocess.run(
                [sys.executable, str(CHECKER), str(tmp_path)],
                capture_output=True,
                text=True,
            )

    def test_bad_appendix_h_row_fails(self):
        def mutate(text):
            old = "| `media.camera` | host | `usb.dock` | host | {platforms:[Windows,Linux],roles:[host],for_role:host} | none | |"
            new = "| `media.camera` | host | `usb.dock` | host | {platforms:[Bogus],roles:[host],for_role:host} | none | |"
            self.assertIn(old, text)
            return text.replace(old, new, 1)

        result = self.run_mutated(mutate)
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("FAIL:", result.stdout)

    def test_missing_provisional_row_fails(self):
        def mutate(text):
            old = "| `quality` | `core.controller` | `client/src-tauri/src/devices.rs` `Device` 필드 | `core.controller` 작업 게이트 |\n"
            self.assertIn(old, text)
            return text.replace(old, "", 1)

        result = self.run_mutated(mutate)
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("provisional_declarations 4행 표 파싱", result.stdout)

    def test_dangling_appendix_e_ref_fails(self):
        result = self.run_mutated(lambda text: text + "\n- 부록 E 허공 참조 테스트\n")
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("부록 E 참조가 PRD-rest-categories.md에 연결되지 않음", result.stdout)


if __name__ == "__main__":
    unittest.main()
