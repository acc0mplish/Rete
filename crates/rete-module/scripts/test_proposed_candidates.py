"""Exercise PRD-251 rendering and the CLI in an isolated seed tree."""

import copy
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

if __name__ == "__main__":
    sys.dont_write_bytecode = True

import generate_proposed_candidates as generator
from check_catalog_coverage import EXPECTED_PROPOSED
from generate_ux_candidates import read_inventory


SCRIPTS = Path(__file__).resolve().parent
INPUTS = ("manifests.json", "ux-candidates.json", "rnd-catalog.json")
OUTPUT = "proposed-candidates.json"


class ProposedCandidatesTest(unittest.TestCase):
    def setUp(self):
        self.inputs = tuple(read_inventory(SCRIPTS.parent / "seeds" / name) for name in INPUTS)

    def test_render_is_reproducible(self):
        original = copy.deepcopy(self.inputs)
        output = generator.render(*self.inputs)
        payload = json.loads(output)
        self.assertEqual(output, (json.dumps(payload, ensure_ascii=False, indent=2) + "\n").encode("utf-8"))
        self.assertEqual(output, generator.render(*self.inputs))
        self.assertEqual(self.inputs, original)
        self.assertEqual(
            tuple((row["github"], row["module"]["id"]) for row in payload["candidates"]),
            tuple(EXPECTED_PROPOSED),
        )
        self.assertEqual({row["tier"] for row in payload["candidates"]}, {"free"})
        self.assertEqual(
            {row["github"]: row["module"]["protocol"]["extension_id"]
             for row in payload["candidates"] if row["module"]["protocol"] is not None},
            {108: 1013, 109: 1014, 112: 1012},
        )

    def test_render_rejects_dependency_mismatch(self):
        for field, value in (("roles", []), ("platforms", ["Windows", "Macos"])):
            with self.subTest(field=field):
                inventory, ux, catalog = copy.deepcopy(self.inputs)
                host = next(row for row in inventory["modules"] if row["id"] == "core.host")
                if field == "platforms":
                    host[field]["host"] = value
                else:
                    host[field] = value
                with self.assertRaises(ValueError):
                    generator.render(inventory, ux, catalog)

    def test_render_rejects_frozen_collision(self):
        inventory, ux, catalog = self.inputs
        module = next(row for row in inventory["modules"] if row["id"] == "ui.branding")
        module["id"] = "codec.color"
        with self.assertRaises(ValueError):
            generator.render(inventory, ux, catalog)

    def set_up_cli(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        scripts = root / "scripts"
        scripts.mkdir()
        self.seeds = root / "seeds"
        self.seeds.mkdir()
        for name in (
            "generate_proposed_candidates.py",
            "generate_ux_candidates.py",
            "check_catalog_coverage.py",
            "check_advertisement_budget.py",
            "rnd_protocols.py",
        ):
            shutil.copyfile(SCRIPTS / name, scripts / name)
        for name in INPUTS:
            shutil.copyfile(SCRIPTS.parent / "seeds" / name, self.seeds / name)
        self.script = scripts / "generate_proposed_candidates.py"
        self.output = self.seeds / OUTPUT

    def run_cli(self, *args, succeeds=True):
        result = subprocess.run(
            [sys.executable, "-B", str(self.script), *args],
            cwd=self.seeds.parent,
            capture_output=True,
            text=True,
            timeout=10,
        )
        if succeeds:
            self.assertEqual(result.returncode, 0, result.stderr)
        else:
            self.assertNotEqual(result.returncode, 0, result.stdout)
            self.assertTrue(result.stderr.strip())
        return result

    def seed_files(self):
        return {path.name: path.read_bytes() for path in self.seeds.iterdir()}

    def test_cli_generates_and_checks_only_proposed_output(self):
        self.set_up_cli()
        original = self.seed_files()
        self.run_cli("--check", succeeds=False)
        self.assertEqual(self.seed_files(), original)

        expected = generator.render(*self.inputs)
        self.run_cli()
        self.assertEqual(self.seed_files(), {**original, OUTPUT: expected})
        checked = self.run_cli("--check")
        self.assertEqual(checked.stdout.strip(), "Proposed seed drift 0")
        self.assertEqual(self.seed_files(), {**original, OUTPUT: expected})

        tampered = expected + b" "
        self.output.write_bytes(tampered)
        self.run_cli("--check", succeeds=False)
        self.assertEqual(self.seed_files(), {**original, OUTPUT: tampered})

        self.run_cli()
        self.assertEqual(self.seed_files(), {**original, OUTPUT: expected})

    def test_cli_rejects_each_missing_input_without_writing(self):
        self.set_up_cli()
        self.output.write_bytes(generator.render(*self.inputs))
        for name in INPUTS:
            with self.subTest(name=name):
                path = self.seeds / name
                saved = path.read_bytes()
                path.unlink()
                remaining = self.seed_files()
                self.run_cli(succeeds=False)
                self.assertEqual(self.seed_files(), remaining)
                self.run_cli("--check", succeeds=False)
                self.assertEqual(self.seed_files(), remaining)
                path.write_bytes(saved)


if __name__ == "__main__":
    unittest.main()
