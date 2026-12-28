"""Offline regression tests for the PRD-182 catalog validator."""

import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from copy import deepcopy
from pathlib import Path
from unittest.mock import patch

from check_catalog_coverage import validate_catalog
from generate_ux_candidates import SEEDS, read_inventory


SUCCESS = (
    "RND catalog OK: 33 issues, 20 free UX, 11 proposed, 2 existing-parent, "
    "18/21 advertised, 14 tombstones"
)


class CatalogCoverageTest(unittest.TestCase):
    def setUp(self):
        self.inventory = read_inventory(SEEDS / "manifests.json")
        self.ux = read_inventory(SEEDS / "ux-candidates.json")
        self.catalog = read_inventory(SEEDS / "rnd-catalog.json")

    def validate(self):
        validate_catalog(self.inventory, self.ux, self.catalog)

    def test_canonical_catalog(self):
        self.validate()

    def test_rejects_reclassified_entry(self):
        self.catalog["entries"][0]["status"] = "ux-candidate"
        with self.assertRaises(ValueError):
            self.validate()

    def test_rejects_missing_entry(self):
        self.catalog["entries"].pop()
        with self.assertRaises(ValueError):
            self.validate()

    def test_rejects_extra_entry(self):
        self.catalog["entries"].append(
            {"github": 148, "module": "ui.extra", "status": "proposed"}
        )
        with self.assertRaises(ValueError):
            self.validate()

    def test_rejects_count_preserving_duplicate(self):
        entries = self.catalog["entries"]
        entries[1] = entries[0].copy()
        with self.assertRaises(ValueError):
            self.validate()

    def test_rejects_out_of_order_entries(self):
        entries = self.catalog["entries"]
        entries[0], entries[1] = entries[1], entries[0]
        with self.assertRaises(ValueError):
            self.validate()

    def test_rejects_catalog_ux_link_drift(self):
        entry = next(row for row in self.catalog["entries"] if row["github"] == 126)
        entry["module"] = "ui.other"
        with self.assertRaises(ValueError):
            self.validate()

    def test_rejects_missing_existing_parent(self):
        parent = next(row for row in self.inventory["modules"] if row["id"] == "core.identity")
        parent["id"] = "core.no-identity"
        with self.assertRaises(ValueError):
            self.validate()

    def test_rejects_proposed_id_in_frozen_inventory(self):
        module = next(row for row in self.inventory["modules"] if row["id"] == "core.proto")
        module["id"] = "codec.color"
        with self.assertRaises(ValueError):
            self.validate()

    def test_rejects_noncanonical_ux_row(self):
        candidates = self.ux["candidates"]
        original = candidates[0]
        for key, value in (("tier", "paid"), ("github", float(original["github"]))):
            with self.subTest(key=key):
                candidates[0] = {**original, key: value}
                with self.assertRaises(ValueError):
                    self.validate()

    def test_rejects_noncanonical_ux_module(self):
        row = self.ux["candidates"][0]
        original = row["module"]
        for key, value in (
            ("permissions", ["session.control"]),
            ("entitlement", "license.required"),
            ("advertised_actions", {"host": ["enable"], "controller": []}),
            ("advertise_priority", 1),
            ("advertise_priority", False),
            ("schema_version", True),
            ("default_enabled", 0),
        ):
            with self.subTest(key=key, value=value):
                row["module"] = {**original, key: value}
                with self.assertRaises(ValueError):
                    self.validate()

    def test_rejects_matching_generator_and_output_ux_drift(self):
        for path, value in (
            (("status",), "active"),
            (("tier",), "paid"),
            (("module", "kind"), "Core"),
            (("module", "entitlement"), "license.required"),
            (("module", "permissions"), ["session.control"]),
            (("module", "default_enabled"), True),
            (("module", "default_enabled"), 0),
            (("module", "roles"), ["Local", "Host"]),
            (("module", "platforms", "host"), ["Windows"]),
            (("module", "depends_on", 0, "target_role"), "Host"),
            (("module", "depends_on", 0, "runtime_when"), {}),
            (("module", "role_code_paths", "local"), ["src/palette.rs"]),
            (("module", "advertised_actions", "host"), ["enable"]),
            (("module", "advertise_priority"), 1),
            (("module", "protocol"), {}),
            (("module", "protocol_variants"), [1]),
            (("module", "tombstone_extension_id"), 1),
            (("module", "commands"), ["enable"]),
            (("module", "lifecycle_hooks"), ["start"]),
        ):
            with self.subTest(path=path, value=value):
                ux = deepcopy(self.ux)
                target = ux["candidates"][-1]
                for key in path[:-1]:
                    target = target[key]
                target[path[-1]] = value
                with patch("generate_ux_candidates.render", return_value=json.dumps(ux)):
                    with self.assertRaisesRegex(ValueError, "free local UX contract"):
                        validate_catalog(self.inventory, ux, self.catalog)

    def test_rejects_noninteger_catalog_schema(self):
        for value in (True, 1.0):
            with self.subTest(value=value):
                self.catalog["schema_version"] = value
                with self.assertRaises(ValueError):
                    self.validate()

    def test_rejects_noninteger_catalog_issue(self):
        entry = self.catalog["entries"][0]
        entry["github"] = float(entry["github"])
        with self.assertRaises(ValueError):
            self.validate()

    def test_rejects_frozen_advertisement_drift(self):
        module = next(row for row in self.inventory["modules"] if row["protocol"] is not None)
        module["advertise_priority"] = True
        with self.assertRaises(ValueError):
            self.validate()

    def test_cli_accepts_canonical_seeds_and_rejects_drift(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            scripts = root / "scripts"
            scripts.mkdir()
            source = Path(__file__).resolve().parent
            for name in (
                "check_catalog_coverage.py",
                "check_advertisement_budget.py",
                "generate_ux_candidates.py",
            ):
                shutil.copyfile(source / name, scripts / name)

            seeds = root / "seeds"
            seeds.mkdir()
            for name in ("manifests.json", "ux-candidates.json", "rnd-catalog.json"):
                shutil.copyfile(SEEDS / name, seeds / name)

            command = [sys.executable, "-B", str(scripts / "check_catalog_coverage.py")]
            accepted = subprocess.run(command, cwd=root, capture_output=True, text=True, timeout=10)
            self.assertEqual(accepted.returncode, 0, accepted.stderr)
            self.assertEqual(accepted.stdout, SUCCESS + "\n")

            self.catalog["entries"].pop()
            (seeds / "rnd-catalog.json").write_text(json.dumps(self.catalog), encoding="utf-8")
            rejected = subprocess.run(command, cwd=root, capture_output=True, text=True, timeout=10)
            self.assertNotEqual(rejected.returncode, 0)
            self.assertNotIn(SUCCESS, rejected.stdout)


if __name__ == "__main__":
    unittest.main()
