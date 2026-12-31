#!/usr/bin/env python3
"""Focused regression tests for the staged manifest file index verifier."""
from __future__ import annotations

import copy
import json
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import profile_packaging as P  # noqa: E402


class ManifestFileIndexTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="rete-stage-index-")
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name)
        self.manifest_path = self.root / "out" / "packaging-manifest.json"
        self.stage_dir = self.root / "out" / "packages" / "profile" / "cell"
        payloads = {
            "payload/bin/app": b"binary-payload",
            "payload/frontend/assets.js": b"export const ok = true;\n",
            "payload/icons/app.png": b"icon-payload",
        }
        files = []
        for rel, data in payloads.items():
            path = self.stage_dir / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
            files.append({
                "path": rel,
                "bytes": len(data),
                "sha256": P.sha256_file(path),
            })
        self.valid_files = files
        self.manifest = {
            "package": {"mode": "build", "stage_path": "packages/profile/cell"},
            "included": {
                "files": files,
                "binary": {"path": "payload/bin/app"},
                "frontend": {"files": ["payload/frontend/assets.js"]},
                "icons": [{"path": "payload/icons/app.png"}],
                "platform_files": [{"path": "payload/bin/app"}],
            },
        }
        self.manifest_path.parent.mkdir(parents=True, exist_ok=True)
        self.manifest_path.write_text(json.dumps(self.manifest), encoding="utf-8")

    def check(self, manifest) -> list[str]:
        return P.manifest_file_index(manifest, self.manifest_path)

    def test_valid_manifest_and_seed_only_rules(self) -> None:
        self.assertEqual(self.check(copy.deepcopy(self.manifest)), [])
        seed = copy.deepcopy(self.manifest)
        seed["package"] = {"mode": "seed-only", "stage_path": None}
        seed["included"] = {"files": "not-a-list"}
        self.assertEqual(self.check(seed), [])
        staged_seed = copy.deepcopy(self.manifest)
        staged_seed["package"] = {"mode": "seed-only", "stage_path": "packages/profile/cell"}
        self.assertEqual(
            self.check(staged_seed),
            ["seed-only manifest must not stage package files"],
        )

    def test_duplicate_paths_are_rejected_without_overwrite(self) -> None:
        manifest = copy.deepcopy(self.manifest)
        duplicate = {"path": "payload/bin/app", "bytes": 1, "sha256": "0" * 64}
        manifest["included"]["files"].append(duplicate)
        manifest["included"]["files"].append(dict(duplicate))
        self.assertEqual(
            self.check(manifest),
            [
                "duplicate staged file path: payload/bin/app",
                "duplicate staged file path: payload/bin/app",
            ],
        )

    def test_non_object_and_malformed_entries(self) -> None:
        manifest = copy.deepcopy(self.manifest)
        manifest["included"]["files"] = [
            "text", None, 7, {}, {"path": 5}, {"path": ""},
        ]
        self.assertEqual(
            self.check(manifest),
            [
                "staged file entry at index 0 must be an object",
                "staged file entry at index 1 must be an object",
                "staged file entry at index 2 must be an object",
                "staged file entry at index 3 has invalid path",
                "staged file entry at index 4 has invalid path",
                "staged file entry at index 5 has invalid path",
            ],
        )
        manifest["included"]["files"] = "payload/bin/app"
        self.assertEqual(
            self.check(manifest),
            ["build manifest included.files must be a list"],
        )

    def test_unsafe_and_noncanonical_paths(self) -> None:
        bad_paths = (
            "../escape",
            "/payload/bin/app",
            "payload/./bin/app",
            "payload//bin/app",
            "payload/bin/app/",
            "payload\\bin\\app",
            "C:/payload/bin/app",
            "payload/../bin/app",
            "./payload/bin/app",
            "payload/\x00app",
        )
        for rel in bad_paths:
            with self.subTest(rel=rel):
                manifest = copy.deepcopy(self.manifest)
                manifest["included"]["files"] = [
                    {"path": rel, "bytes": 1, "sha256": "0" * 64},
                ]
                manifest["included"]["binary"] = {"path": rel}
                manifest["included"]["frontend"] = {"files": [rel]}
                problems = self.check(manifest)
                self.assertIn(f"unsafe staged file path: {rel}", problems)
                self.assertIn("staged binary path is unsafe", problems)
                self.assertIn("staged frontend file path is unsafe", problems)

    def test_invalid_size_types_and_sha_type(self) -> None:
        expected_sha = P.sha256_file(self.stage_dir / "payload/bin/app")
        for size in (True, False, "1", 1.0, None, -1, []):
            with self.subTest(size=size):
                manifest = copy.deepcopy(self.manifest)
                manifest["included"]["files"] = [
                    {"path": "payload/bin/app", "bytes": size, "sha256": expected_sha},
                ]
                self.assertEqual(
                    self.check(manifest),
                    ["invalid staged file size: payload/bin/app"],
                )
        manifest = copy.deepcopy(self.manifest)
        manifest["included"]["files"] = [
            {"path": "payload/bin/app", "bytes": 14, "sha256": 123},
        ]
        self.assertEqual(
            self.check(manifest),
            ["invalid staged file sha256: payload/bin/app"],
        )

    def test_drift_missing_and_malformed_sections(self) -> None:
        manifest = copy.deepcopy(self.manifest)
        manifest["included"]["files"][0]["bytes"] += 1
        manifest["included"]["files"][0]["sha256"] = "0" * 64
        manifest["included"]["files"].append(
            {"path": "payload/bin/missing", "bytes": 1, "sha256": "0" * 64}
        )
        self.assertEqual(
            self.check(manifest),
            [
                "staged file size drift: payload/bin/app",
                "staged file sha256 drift: payload/bin/app",
                "staged file is missing: payload/bin/missing",
            ],
        )
        malformed = copy.deepcopy(self.manifest)
        malformed["included"]["binary"] = ["bad"]
        malformed["included"]["frontend"] = {"files": "bad"}
        self.assertEqual(
            self.check(malformed),
            [
                "build manifest included.binary must be an object",
                "build manifest included.frontend.files must be a list",
            ],
        )
        self.assertEqual(self.check(malformed), self.check(malformed))
        self.assertEqual(self.check([]), ["build manifest must be an object"])
        self.assertEqual(
            self.check({"package": "seed-only"}),
            [
                "build manifest package must be an object",
                "staged package directory is missing",
            ],
        )


if __name__ == "__main__":
    unittest.main()
