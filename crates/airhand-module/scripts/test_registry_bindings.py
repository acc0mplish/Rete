#!/usr/bin/env python3
"""Tests for generate_registry_bindings.py (M0-03 drift detection).

Each test builds a temporary repository root with a copy of the manifest
source, invokes the generator by CLI, and checks generation or drift behavior.
"""
from __future__ import annotations

import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

GENERATOR = Path(__file__).resolve().parent / "generate_registry_bindings.py"
REPO_ROOT = GENERATOR.parents[3]
SOURCE_REL = "crates/airhand-module/seeds/manifests.json"
OUTPUT_RELS = (
    "crates/airhand-module/src/registry/generated.rs",
    "client/src/generated/moduleRegistry.ts",
    "android/app/src/main/java/app/airhand/android/module/RegistryBindings.kt",
    "ios/Shared/ModuleRegistryBindings.swift",
)


class RegistryBindingTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="registry-bindings-")
        self.root = Path(self._tmp.name)
        source = self.root / SOURCE_REL
        source.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(REPO_ROOT / SOURCE_REL, source)
        self.source = source

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def run_generator(self, *args: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [sys.executable, str(GENERATOR), "--root", str(self.root), *args],
            check=False,
            capture_output=True,
            text=True,
            encoding="utf-8",
        )

    def generate(self) -> None:
        result = self.run_generator()
        self.assertEqual(result.returncode, 0, result.stderr)
        for rel in OUTPUT_RELS:
            self.assertTrue((self.root / rel).is_file(), f"missing {rel}")

    def mutate_source(self, module_id: str, field: str, value: object) -> None:
        data = json.loads(self.source.read_text(encoding="utf-8"))
        module = next(item for item in data["modules"] if item["id"] == module_id)
        self.assertNotEqual(module[field], value)
        module[field] = value
        self.source.write_text(
            json.dumps(data, indent=1, ensure_ascii=True) + "\n",
            encoding="utf-8",
        )

    def test_generate_then_check_passes(self) -> None:
        self.generate()
        result = self.run_generator("--check")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("4 registry bindings in sync", result.stdout)
        self.assertIn("drift 0", result.stdout)
        module_ids = [
            module["id"]
            for module in json.loads(self.source.read_text(encoding="utf-8"))["modules"]
        ]
        self.assertEqual(len(module_ids), 61)
        for rel in OUTPUT_RELS:
            text = (self.root / rel).read_text(encoding="utf-8")
            self.assertGreater(len(text), 1000)
            for module_id in module_ids:
                self.assertIn(json.dumps(module_id), text, f"{rel} omits {module_id}")

    def test_check_fails_when_source_edited_without_regeneration(self) -> None:
        self.generate()
        self.mutate_source("core.proto", "default_enabled", False)

        result = self.run_generator("--check")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("registry binding drift", result.stderr)
        for rel in OUTPUT_RELS:
            self.assertIn(f"drift {rel}", result.stderr)

    def test_drift_clears_after_regeneration(self) -> None:
        self.generate()
        self.mutate_source("core.proto", "default_enabled", False)
        self.assertNotEqual(self.run_generator("--check").returncode, 0)

        self.generate()
        result = self.run_generator("--check")
        self.assertEqual(result.returncode, 0, result.stderr)
        generated = (self.root / OUTPUT_RELS[1]).read_text(encoding="utf-8")
        self.assertIn("defaultEnabled: false", generated)

    def test_check_fails_when_generated_binding_is_edited(self) -> None:
        self.generate()
        target = self.root / OUTPUT_RELS[1]
        target.write_text(target.read_text(encoding="utf-8") + "\n", encoding="utf-8")

        result = self.run_generator("--check")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(f"drift {OUTPUT_RELS[1]}", result.stderr)
        for rel in OUTPUT_RELS:
            if rel != OUTPUT_RELS[1]:
                self.assertNotIn(f"drift {rel}", result.stderr)

    def test_check_fails_when_output_is_missing(self) -> None:
        self.generate()
        (self.root / OUTPUT_RELS[3]).unlink()
        result = self.run_generator("--check")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(f"missing {OUTPUT_RELS[3]}", result.stderr)

    def test_check_fails_when_source_has_too_few_modules(self) -> None:
        data = json.loads(self.source.read_text(encoding="utf-8"))
        data["modules"] = data["modules"][:-1]
        self.source.write_text(json.dumps(data), encoding="utf-8")
        result = self.run_generator("--check")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("expected 61 modules", result.stderr)


if __name__ == "__main__":
    unittest.main()
