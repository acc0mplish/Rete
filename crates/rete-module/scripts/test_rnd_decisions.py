"""Check the pending RND decision export against the validated catalog."""

import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

if __name__ == "__main__":
    sys.dont_write_bytecode = True

from generate_ux_candidates import SEEDS, read_inventory
from rnd_decisions import pending


SCRIPTS = Path(__file__).resolve().parent
SEED_FILES = (
    "manifests.json",
    "ux-candidates.json",
    "rnd-catalog.json",
    "proposed-candidates.json",
)


def snapshot(root):
    return {
        path.relative_to(root): path.read_bytes()
        for path in root.rglob("*") if path.is_file()
    }


class RndDecisionsTest(unittest.TestCase):
    def assert_pending_document(self, document):
        self.assertEqual(document, {
            "schema_version": 1,
            "catalog_count": 33,
            "pending": [],
        })
        self.assertIs(type(document["schema_version"]), int)
        self.assertIs(type(document["catalog_count"]), int)

    def copy_cli(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        scripts = root / "scripts"
        seeds = root / "seeds"
        scripts.mkdir()
        seeds.mkdir()
        for name in (
            "rnd_decisions.py",
            "export_rnd_seeds.py",
            "check_proposed_candidates.py",
            "check_catalog_coverage.py",
            "check_advertisement_budget.py",
            "generate_ux_candidates.py",
            "rnd_protocols.py",
        ):
            shutil.copyfile(SCRIPTS / name, scripts / name)
        for name in SEED_FILES:
            shutil.copyfile(SEEDS / name, seeds / name)
        return root

    def run_cli(self, root):
        return subprocess.run(
            [sys.executable, "-B", str(root / "scripts" / "rnd_decisions.py")],
            cwd=root,
            capture_output=True,
            timeout=10,
        )

    def test_pending_matches_validated_catalog(self):
        self.assert_pending_document(pending())

    def test_pending_still_reports_unresolved_proposed_entries_in_issue_order(self):
        module = {"id": "codec.color", "roles": ["Host"], "platforms": {"host": ["Linux"]}}
        unresolved = {"status": "proposed", "tier": "unassigned", "module": module}
        entries = [
            {**unresolved, "github": 104},
            {**unresolved, "github": 108, "tier": "free"},
            {**unresolved, "github": 102},
        ]
        with patch("rnd_decisions.read_inventory"), patch(
            "rnd_decisions.render", return_value=json.dumps({"entries": entries}).encode("utf-8")
        ):
            document = pending()
        self.assertEqual(document, {
            "schema_version": 1,
            "catalog_count": 3,
            "pending": [
                {"github": issue, "module": module["id"], "roles": module["roles"],
                 "platforms": module["platforms"]}
                for issue in (102, 104)
            ],
        })

    def test_cli_exports_deterministic_json_without_writing(self):
        root = self.copy_cli()
        before = snapshot(root)
        first = self.run_cli(root)
        second = self.run_cli(root)
        for result in (first, second):
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stderr, b"")
        self.assertEqual(first.stdout, second.stdout)
        document = json.loads(first.stdout.decode("utf-8"))
        self.assert_pending_document(document)
        self.assertEqual(document, pending())
        self.assertEqual(snapshot(root), before)

    def test_cli_rejects_altered_tier_without_output_or_writes(self):
        root = self.copy_cli()
        path = root / "seeds" / "proposed-candidates.json"
        proposed = read_inventory(path)
        candidate = next(row for row in proposed["candidates"] if row["github"] == 102)
        self.assertEqual(candidate["tier"], "free")
        candidate["tier"] = "unassigned"
        path.write_text(json.dumps(proposed, ensure_ascii=False), encoding="utf-8")
        before = snapshot(root)

        result = self.run_cli(root)

        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, b"")
        self.assertIn(b"#102:", result.stderr)
        self.assertIn(b"PRD-251 candidate contract", result.stderr)
        self.assertEqual(snapshot(root), before)


if __name__ == "__main__":
    unittest.main()
