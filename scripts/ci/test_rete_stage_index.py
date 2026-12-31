#!/usr/bin/env python3
"""Focused regression tests for the staged manifest file index verifier."""
from __future__ import annotations

import copy
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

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
        self.identity = {
            "path": "client/build-identity.json",
            "sha256": "abc123",
            "product_name": "Rete",
            "bundle_id": "com.example.rete",
            "application_id": "rete",
            "data_path": "data",
            "service_identifier": "rete-svc",
            "virtual_device_identifier": "rete-vdd",
            "default_server": "https://example.invalid",
            "update_channel_prefix": "stable",
            "update_asset_name": "rete_{version}_{profile}_{target}",
            "tauri_config": {"product_name_matches": True, "identifier_matches": True},
        }

    def check(self, manifest) -> list[str]:
        return P.manifest_file_index(manifest, self.manifest_path)

    def full_manifest(self) -> dict:
        included = copy.deepcopy(self.manifest["included"])
        included["assets"] = []
        included["services"] = []
        return {
            "schema_version": 1,
            "manifest_kind": P.MANIFEST_KIND,
            "cell_id": "cell",
            "profile": "full",
            "platforms": ["Linux"],
            "stage": "M2",
            "strength": "deferred",
            "gate": False,
            "package": {
                "mode": "build",
                "stage_path": "packages/profile/cell",
                "version": "1.0.0",
                "asset_name": "rete_1.0.0_full_linux",
                "asset_name_template": self.identity["update_asset_name"],
                "target": "linux",
                "format": "deb",
                "directory": "full/cell",
                "artifact_status": "staged_profile_build_output",
                "native_installer_built": False,
            },
            "identifier_source": copy.deepcopy(self.identity),
            "seed": {
                "stage": "M2",
                "profile_stage": "M2",
                "units": [],
                "unit_count": 0,
                "oracle_match": True,
                "source": {
                    "independent_of_rust_implementation": True,
                    "path": "crates/rete-module/seeds/profile_matrix.json",
                },
                "shared_retained": [],
                "excluded_modules": [],
                "build_features": [],
                "test_exclusion": None,
            },
            "included": included,
            "lifecycle": P.lifecycle_plan(["Linux"], [], []),
            "permissions": {
                "store_platform": False,
                "store": {
                    "expected": [],
                    "actual": [],
                    "ok": False,
                    "missing": [],
                    "extra": [],
                },
                "module_expected": [],
            },
            "signing": {"status": "unsigned", "scope": "s", "evidence": "e", "handoff": "M2-10"},
            "notarization": {
                "status": "not_applicable",
                "scope": "s",
                "evidence": "e",
                "handoff": "M2-10",
            },
            "artifact_inspection": {
                "status": "pass",
                "binary_bytes": 14,
                "artifact_count": 3,
                "excluded_artifact_violations": 0,
                "positive_include": True,
                "expected_unit_count": 0,
                "observed_unit_count": 0,
                "bundle_path": "bundle.json",
            },
            "platform_build_evidence": {
                "native_installer_built": False,
                "signing_or_notarization_performed": False,
            },
        }

    def validate(self, manifest) -> list[str]:
        cell = {
            "id": "cell",
            "profile": "full",
            "platforms": ["Linux"],
            "stage": "M2",
            "strength": "deferred",
            "group": "build",
            "expected_units": [],
        }
        oracle = {"profile_stages": {"full": "M2"}}
        permissions = {
            "store_platform": False,
            "store": {"expected": [], "actual": [], "ok": False, "missing": [], "extra": []},
            "module_expected": [],
        }
        (self.manifest_path.parent / "bundle.json").write_text("{}", encoding="utf-8")
        with mock.patch.object(P, "package_version", return_value=("1.0.0", "x")), \
                mock.patch.object(P, "module_assets_services", return_value=([], [])), \
                mock.patch.object(P, "permission_summary", return_value=permissions):
            return P.validate_manifest(
                self.root, oracle, cell, manifest, self.manifest_path, {}, self.identity, object()
            )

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

    def test_omitted_index_entries_are_rejected(self) -> None:
        manifest = copy.deepcopy(self.manifest)
        manifest["included"]["files"] = [
            item for item in manifest["included"]["files"]
            if item["path"] != "payload/bin/app"
        ]
        self.assertEqual(
            self.check(manifest),
            ["staged binary path is not indexed in included.files: payload/bin/app"],
        )
        manifest = copy.deepcopy(self.manifest)
        manifest["included"]["files"] = [
            item for item in manifest["included"]["files"]
            if item["path"] != "payload/frontend/assets.js"
        ]
        self.assertEqual(
            self.check(manifest),
            ["staged frontend file path is not indexed in included.files: payload/frontend/assets.js"],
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
                "staged binary path is not indexed in included.files: payload/bin/app",
                "staged frontend file path is not indexed in included.files: payload/frontend/assets.js",
            ],
        )
        manifest["included"]["files"] = "payload/bin/app"
        self.assertEqual(
            self.check(manifest),
            [
                "build manifest included.files must be a list",
                "staged binary path is not indexed in included.files: payload/bin/app",
                "staged frontend file path is not indexed in included.files: payload/frontend/assets.js",
            ],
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
        tail = [
            "staged binary path is not indexed in included.files: payload/bin/app",
            "staged frontend file path is not indexed in included.files: payload/frontend/assets.js",
        ]
        for size in (True, False, "1", 1.0, None, -1, []):
            with self.subTest(size=size):
                manifest = copy.deepcopy(self.manifest)
                manifest["included"]["files"] = [
                    {"path": "payload/bin/app", "bytes": size, "sha256": expected_sha},
                ]
                self.assertEqual(
                    self.check(manifest),
                    ["invalid staged file size: payload/bin/app", *tail],
                )
        manifest = copy.deepcopy(self.manifest)
        manifest["included"]["files"] = [
            {"path": "payload/bin/app", "bytes": 14, "sha256": 123},
        ]
        self.assertEqual(
            self.check(manifest),
            ["invalid staged file sha256: payload/bin/app", *tail],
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
                "staged binary path is not indexed in included.files: payload/bin/app",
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

    def test_validate_manifest_requires_indexed_references(self) -> None:
        manifest = self.full_manifest()
        self.assertEqual(self.validate(manifest), [])
        missing_binary = copy.deepcopy(manifest)
        missing_binary["included"]["files"] = [
            item for item in missing_binary["included"]["files"]
            if item["path"] != "payload/bin/app"
        ]
        self.assertEqual(
            self.validate(missing_binary),
            ["staged binary path is not indexed in included.files: payload/bin/app"],
        )
        missing_frontend = copy.deepcopy(manifest)
        missing_frontend["included"]["files"] = [
            item for item in missing_frontend["included"]["files"]
            if item["path"] != "payload/frontend/assets.js"
        ]
        self.assertEqual(
            self.validate(missing_frontend),
            ["staged frontend file path is not indexed in included.files: payload/frontend/assets.js"],
        )

    def test_validate_manifest_malformed_shapes_are_deterministic(self) -> None:
        self.assertEqual(self.validate([]), ["build manifest must be an object"])
        for field, value, expected in (
            ("package", "bad", [
                "build manifest package must be an object",
                "staged package directory is missing",
            ]),
            ("included", "bad", [
                "build manifest included must be an object",
                "build manifest has no staged files",
                "build manifest missing included.binary",
                "build manifest missing included.frontend",
                "build manifest missing included.icons",
            ]),
        ):
            with self.subTest(field=field):
                manifest = self.full_manifest()
                manifest[field] = value
                self.assertEqual(self.validate(manifest), expected)
                self.assertEqual(self.validate(manifest), expected)
        manifest = self.full_manifest()
        manifest["included"]["binary"] = ["bad"]
        self.assertEqual(
            self.validate(manifest),
            ["build manifest included.binary must be an object"],
        )
        manifest = self.full_manifest()
        manifest["included"]["frontend"] = "bad"
        self.assertEqual(
            self.validate(manifest),
            ["build manifest included.frontend must be an object"],
        )

    def test_validate_seed_only_manifest_requires_included_object(self) -> None:
        expected = "build manifest included must be an object"
        for label, mutate in (
            ("missing", lambda manifest: manifest.pop("included")),
            ("string", lambda manifest: manifest.__setitem__("included", "bad")),
        ):
            with self.subTest(included=label):
                manifest = self.full_manifest()
                manifest["package"]["mode"] = "seed-only"
                manifest["package"]["stage_path"] = None
                mutate(manifest)
                self.assertIn(expected, self.validate(manifest))

    def test_verify_artifacts_malformed_root_is_diagnostic(self) -> None:
        cells_root = self.root / "cells"
        cell_dir = cells_root / "seed-cell"
        cell_dir.mkdir(parents=True)
        (cell_dir / P.MANIFEST_NAME).write_text("[]\n", encoding="utf-8")
        oracle = {"cells": [{"id": "seed-cell", "group": "seed"}]}
        harness = mock.Mock()
        harness.load_manifests.return_value = {}
        with mock.patch.object(P, "load_oracle", return_value=oracle), \
                mock.patch.object(P, "load_harness", return_value=harness), \
                mock.patch.object(P, "identity_snapshot", return_value={}):
            problems = P.verify_artifacts(self.root, cells_root, cell_ids=["seed-cell"])
        self.assertEqual(problems, ["seed-cell: build manifest must be an object"])

    def test_collisions_exclude_malformed_manifests(self) -> None:
        def entry(cell_id, directory, asset_name):
            return {
                "cell_id": cell_id,
                "profile": "full",
                "package": {
                    "directory": directory,
                    "target": "linux",
                    "asset_name": asset_name,
                },
            }
        problems = P.check_collisions([
            (self.manifest_path, []),
            (self.manifest_path, {"cell_id": "bad", "package": "bad"}),
            (self.manifest_path, {"cell_id": ["unhashable"], "profile": "full",
                                  "package": {"directory": "full/a", "target": "linux",
                                              "asset_name": "other"}}),
            (self.manifest_path, entry("a", "full/a", "same")),
            (self.manifest_path, entry("b", "full/a", "same")),
        ])
        self.assertEqual(problems, ["package directory collision: full/a (a vs b)"])


if __name__ == "__main__":
    unittest.main()
