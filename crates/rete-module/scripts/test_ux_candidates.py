"""Offline tests for the PRD-47 catalog. All output fixtures live in temp files."""

import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import generate_ux_candidates as generator


class UxCandidatesTest(unittest.TestCase):
    def setUp(self):
        self.inventory = generator.read_inventory(generator.SEEDS / "manifests.json")

    def test_candidate_contract(self):
        output = generator.render(self.inventory)
        self.assertEqual(output, generator.render(self.inventory))
        candidates = json.loads(output)["candidates"]
        self.assertEqual(
            [(row["github"], row["module"]["id"]) for row in candidates],
            [
                (126, "ui.palette"),
                (127, "ui.profiles"),
                (128, "ui.resume"),
                (129, "ui.drop"),
                (130, "ui.capture"),
                (131, "ui.cursor"),
                (132, "ui.text-send"),
                (133, "ui.keys"),
                (134, "ui.minimap"),
                (135, "ui.tabs"),
                (136, "ui.view-filter"),
                (138, "ui.keystroke"),
                (139, "ui.history"),
                (140, "ui.toolbar"),
                (141, "ui.app-lock"),
                (142, "ui.backup"),
                (143, "ui.home"),
                (144, "ui.modifier"),
                (145, "ui.workspace"),
                (146, "ui.snippets"),
            ],
        )
        for row in candidates:
            module = row["module"]
            with self.subTest(module=module["id"]):
                self.assertEqual(set(row), {"status", "tier", "github", "module"})
                self.assertEqual((row["status"], row["tier"]), ("candidate", "free"))
                self.assertEqual(set(module), set(self.inventory["modules"][0]))
                self.assertEqual(module["kind"], "Optional")
                self.assertIs(module["default_enabled"], False)
                self.assertIsNone(module["entitlement"])
                self.assertIsNone(module["protocol"])
                self.assertIsNone(module["tombstone_extension_id"])
                self.assertEqual(module["advertise_priority"], 0)
                self.assertEqual(module["advertised_actions"], {"host": [], "controller": []})
                self.assertEqual(module["roles"], ["Local"])
                self.assertEqual(module["platforms"]["local"], ["Windows", "Macos", "Linux", "Web"])
                self.assertTrue(all(not values for role, values in module["platforms"].items() if role != "local"))
                self.assertTrue(all(not values for values in module["role_code_paths"].values()))
                for field in ("permissions", "protocol_variants", "actions", "session_modes"):
                    self.assertEqual(module[field], [], field)
                self.assertEqual(
                    [(dep["module"], dep["build_when"]["platforms"]) for dep in module["depends_on"]],
                    [("core.ui-shell", ["Windows", "Macos", "Linux"]), ("console.web", ["Web"])],
                )
                for dep in module["depends_on"]:
                    self.assertEqual((dep["for_role"], dep["target_role"]), ("Local", "Local"))
                    self.assertEqual(dep["build_when"]["for_role"], "Local")
                    self.assertEqual(dep["build_when"]["roles"], [])
                    self.assertIsNone(dep["runtime_when"])

    def test_rejects_missing_frozen_module(self):
        self.inventory["modules"].pop()
        with self.assertRaisesRegex(ValueError, "expected 61 frozen modules"):
            generator.render(self.inventory)

    def test_rejects_duplicate_frozen_id(self):
        self.inventory["modules"][0] = self.inventory["modules"][1]
        with self.assertRaisesRegex(ValueError, "duplicate frozen module ID"):
            generator.render(self.inventory)

    def test_rejects_candidate_collision(self):
        self.inventory["modules"][0]["id"] = "ui.palette"
        with self.assertRaisesRegex(ValueError, "candidate ID already in frozen inventory"):
            generator.render(self.inventory)

    def test_rejects_duplicate_candidate_issue_or_id(self):
        for duplicate in ((126, "ui.another"), (999, "ui.palette")):
            with self.subTest(duplicate=duplicate):
                with patch.object(generator, "CANDIDATES", generator.CANDIDATES + (duplicate,)):
                    with self.assertRaisesRegex(ValueError, "duplicate candidate issue or module ID"):
                        generator.render(self.inventory)

    def test_rejects_frozen_field_drift(self):
        self.inventory["modules"][0]["new_field"] = None
        with self.assertRaisesRegex(ValueError, "pinned seed fields"):
            generator.render(self.inventory)

    def test_rejects_missing_dependency(self):
        target = next(row for row in self.inventory["modules"] if row["id"] == "console.web")
        target["id"] = "console.replacement"
        with self.assertRaisesRegex(ValueError, "missing Local dependency: console.web"):
            generator.render(self.inventory)

    def test_rejects_wrong_dependency_role_or_platform(self):
        for module_id, field, value in (
            ("core.ui-shell", "roles", ["Controller"]),
            ("console.web", "platforms", ["Linux"]),
            ("core.ui-shell", "platforms", ["Windows", "Linux"]),
        ):
            with self.subTest(module=module_id, field=field):
                inventory = generator.read_inventory(generator.SEEDS / "manifests.json")
                target = next(row for row in inventory["modules"] if row["id"] == module_id)
                if field == "platforms":
                    target[field]["local"] = value
                else:
                    target[field] = value
                with self.assertRaisesRegex(ValueError, "Local dependency does not support"):
                    generator.render(inventory)

    def test_rejects_duplicate_json_key(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "manifests.json"
            path.write_text('{"schema_version": 1, "schema_version": 1}', encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "duplicate JSON key"):
                generator.read_inventory(path)

    def test_check_is_read_only_and_rejects_tampering(self):
        expected = generator.render(self.inventory)
        with tempfile.TemporaryDirectory() as directory:
            seeds = Path(directory)
            (seeds / "manifests.json").write_text(json.dumps(self.inventory), encoding="utf-8")
            output = seeds / "ux-candidates.json"
            with patch.object(generator, "SEEDS", seeds), patch("sys.argv", ["generate", "--check"]):
                with patch("sys.stderr"):
                    self.assertEqual(generator.main(), 1)
                self.assertFalse(output.exists())

                output.write_bytes(expected)
                self.assertEqual(generator.main(), 0)

                for field, value in (
                    ("advertised_actions", {"host": ["NewAction"], "controller": []}),
                    ("entitlement", "Paid"),
                    ("default_enabled", True),
                    ("platforms", {"local": ["Ios"]}),
                ):
                    with self.subTest(field=field):
                        payload = json.loads(expected)
                        payload["candidates"][0]["module"][field] = value
                        self.assert_tamper_rejected(output, payload)

                payload = json.loads(expected)
                new_candidate = next(row for row in payload["candidates"] if row["github"] == 128)
                new_candidate["tier"] = "paid"
                self.assert_tamper_rejected(output, payload)

                payload = json.loads(expected)
                payload["candidates"] = [row for row in payload["candidates"] if row["github"] != 128]
                self.assert_tamper_rejected(output, payload)

    def assert_tamper_rejected(self, output, payload):
        tampered = (json.dumps(payload, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
        output.write_bytes(tampered)
        with patch("sys.stderr"):
            self.assertEqual(generator.main(), 1)
        self.assertEqual(output.read_bytes(), tampered)


if __name__ == "__main__":
    unittest.main()
