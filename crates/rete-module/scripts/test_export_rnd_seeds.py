"""Check the PRD-302 RND seed export against the source inventories."""

from collections import Counter
import copy
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

from export_rnd_seeds import render
from generate_ux_candidates import SEEDS, read_inventory


SEED_FILES = (
    "manifests.json",
    "ux-candidates.json",
    "rnd-catalog.json",
    "proposed-candidates.json",
)
PARENT_DIGEST = "25a9d140a68a224ce11c8b278cbf81ffc37b2a16241097a9131608e2e668aa13"
EXTENSIONS = {108: 1013, 109: 1014, 112: 1012}


def canonical_json(value):
    return json.dumps(
        value, sort_keys=True, ensure_ascii=False, separators=(",", ":")
    ).encode("utf-8")


class ExportRndSeedsTest(unittest.TestCase):
    def setUp(self):
        self.inputs = tuple(read_inventory(SEEDS / name) for name in SEED_FILES)

    def test_exports_all_fields_in_catalog_order_without_mutating_inputs(self):
        before = copy.deepcopy(self.inputs)
        inventory, ux, catalog, proposed = before
        candidates = {row["github"]: row for row in ux["candidates"] + proposed["candidates"]}
        parent = next(module for module in inventory["modules"] if module["id"] == "core.identity")

        output = render(*self.inputs)
        self.assertIsInstance(output, bytes)
        document = json.loads(output.decode("utf-8"))
        self.assertEqual(document.keys(), {"schema_version", "entries"})
        self.assertIs(type(document["schema_version"]), int)
        self.assertEqual(document["schema_version"], 1)
        entries = document["entries"]
        self.assertEqual(len(entries), 33)
        self.assertEqual([row["github"] for row in entries],
                         [row["github"] for row in catalog["entries"]])

        for row, source in zip(entries, catalog["entries"]):
            with self.subTest(issue=source["github"]):
                if source["status"] == "existing-parent":
                    tier, module = "inherited", parent
                else:
                    candidate = candidates[source["github"]]
                    tier, module = candidate["tier"], candidate["module"]
                self.assertEqual(canonical_json(row), canonical_json({
                    "github": source["github"],
                    "status": source["status"],
                    "tier": tier,
                    "extension_id": EXTENSIONS.get(source["github"]),
                    "module": module,
                }))

        parents = [row for row in entries if row["status"] == "existing-parent"]
        self.assertEqual([row["github"] for row in parents], [115, 147])
        for row in parents:
            self.assertEqual(hashlib.sha256(canonical_json(row["module"])).hexdigest(),
                             PARENT_DIGEST)

        self.assertEqual(
            Counter((row["status"], row["tier"]) for row in entries),
            {("existing-parent", "inherited"): 2,
             ("proposed", "free"): 11, ("ux-candidate", "free"): 20},
        )
        self.assertEqual(
            {row["github"]: row["module"]["protocol"]["extension_id"]
             for row in entries if row["module"]["protocol"] is not None},
            EXTENSIONS,
        )
        self.assertEqual(
            output,
            (json.dumps(document, ensure_ascii=False, indent=2) + "\n").encode("utf-8"),
        )
        self.assertEqual(self.inputs, before)
        self.assertEqual(render(*self.inputs), output)
        self.assertEqual(self.inputs, before)

    def test_rejects_permissions_and_entitlement_tampering(self):
        for source in ("parent", "ux", "proposed"):
            for field, value in (
                ("permissions", [{"permission": "Microphone"}]),
                ("entitlement", "license.required"),
            ):
                with self.subTest(source=source, field=field):
                    inventory, ux, catalog, proposed = copy.deepcopy(self.inputs)
                    modules = {
                        "parent": next(
                            module for module in inventory["modules"]
                            if module["id"] == "core.identity"
                        ),
                        "ux": ux["candidates"][0]["module"],
                        "proposed": proposed["candidates"][0]["module"],
                    }
                    modules[source][field] = value
                    with self.assertRaises(ValueError):
                        render(inventory, ux, catalog, proposed)

    def test_rejects_parent_commands_tampering_and_exports_only_vault_settings(self):
        document = json.loads(render(*self.inputs).decode("utf-8"))
        parents = {
            row["github"]: row for row in document["entries"]
            if row["status"] == "existing-parent"
        }
        self.assertEqual(set(parents), {115, 147})
        for row in parents.values():
            self.assertEqual(row["module"]["commands"], ["vault_settings"])

        def parent_module(inventory):
            return next(module for module in inventory["modules"]
                        if module["id"] == "core.identity")

        mutations = (
            ("empty", lambda module: module.__setitem__("commands", [])),
            ("removed", lambda module: module.pop("commands")),
            ("replaced", lambda module: module.__setitem__("commands", ["Identity"])),
            ("unrecognized-addition",
             lambda module: module.__setitem__("commands", ["vault_settings", "Extra"])),
        )
        for name, mutate in mutations:
            with self.subTest(mutation=name):
                inventory, ux, catalog, proposed = copy.deepcopy(self.inputs)
                mutate(parent_module(inventory))
                with self.assertRaises(ValueError):
                    render(inventory, ux, catalog, proposed)

    def test_cli_writes_only_export_bytes_and_rejects_duplicate_json_keys(self):
        expected = render(*self.inputs)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            scripts = root / "scripts"
            seeds = root / "seeds"
            scripts.mkdir()
            seeds.mkdir()
            for name in (
                "export_rnd_seeds.py",
                "check_proposed_candidates.py",
                "check_catalog_coverage.py",
                "check_advertisement_budget.py",
                "generate_ux_candidates.py",
                "rnd_protocols.py",
            ):
                shutil.copyfile(Path(__file__).resolve().with_name(name), scripts / name)
            for name in SEED_FILES:
                shutil.copyfile(SEEDS / name, seeds / name)
            before = {path.relative_to(root): path.read_bytes()
                      for path in root.rglob("*") if path.is_file()}

            command = [sys.executable, "-B", str(scripts / "export_rnd_seeds.py")]
            result = subprocess.run(command, cwd=root, capture_output=True, timeout=10)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stderr, b"")
            self.assertEqual(result.stdout, expected)
            self.assertEqual(
                {path.relative_to(root): path.read_bytes()
                 for path in root.rglob("*") if path.is_file()},
                before,
            )

            catalog = seeds / "rnd-catalog.json"
            canonical = catalog.read_bytes()
            catalog.write_bytes(canonical.replace(b"{", b'{"schema_version": 1,', 1))
            result = subprocess.run(command, cwd=root, capture_output=True, timeout=10)
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(result.stdout, b"")


if __name__ == "__main__":
    unittest.main()
