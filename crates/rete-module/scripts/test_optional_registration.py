#!/usr/bin/env python3
"""Tests for check_optional_registration.py (M2-02 completeness checker).

Includes negative tests: removing one registration facet, one module row, an
entire module from the seed corpus, or duplicating a module/facet must fail the
completeness check.
"""
from __future__ import annotations

import copy
import importlib.util
import sys
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent / "check_optional_registration.py"
REPO_ROOT = SCRIPT.parents[3]
SPEC = importlib.util.spec_from_file_location("check_optional_registration", SCRIPT)
assert SPEC and SPEC.loader
CHECK = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(CHECK)


class OptionalRegistrationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.manifests, cls.load_errors = CHECK.load_manifests(REPO_ROOT)
        cls.rows, cls.source_errors = CHECK.build_registration_rows(
            REPO_ROOT, cls.manifests
        )

    def test_real_repo_registration_is_complete(self) -> None:
        self.assertEqual(self.load_errors, [])
        self.assertEqual(self.source_errors, [])
        self.assertEqual(len(self.rows), 20)
        self.assertEqual(len(CHECK.EXISTING_OPTIONAL), 20)
        self.assertEqual(len(CHECK.FACETS), 11)
        for row in self.rows:
            self.assertEqual(set(row["facets"]), set(CHECK.FACETS))
            for entry in row["facets"].values():
                self.assertIn(entry["status"], ("registered", "na"))
                self.assertTrue(entry["detail"].strip())
        self.assertEqual(
            CHECK.validate_registration_rows(self.rows, self.manifests), []
        )
        self.assertEqual(CHECK.check_root(REPO_ROOT), [])

    def test_removing_one_registration_facet_fails(self) -> None:
        rows = copy.deepcopy(self.rows)
        target = next(row for row in rows if row["module"] == "media.audio")
        del target["facets"]["runtime_toggle"]
        errors = CHECK.validate_registration_rows(rows, self.manifests)
        self.assertTrue(
            any(
                "media.audio" in error and "missing facet runtime_toggle" in error
                for error in errors
            ),
            errors,
        )

    def test_removing_module_row_fails_bidirectional_check(self) -> None:
        rows = copy.deepcopy(self.rows)
        rows = [row for row in rows if row["module"] != "clipboard.files"]
        errors = CHECK.validate_registration_rows(rows, self.manifests)
        self.assertTrue(
            any("missing module clipboard.files" in error for error in errors), errors
        )

    def test_removing_seed_module_fails_full_check(self) -> None:
        manifests = copy.deepcopy(self.manifests)
        del manifests["terminal"]
        errors = CHECK.check_root(REPO_ROOT, manifests_override=manifests)
        self.assertTrue(
            any("missing Optional seed manifest for terminal" in error for error in errors),
            errors,
        )
        self.assertTrue(
            any("seed manifest missing for terminal" in error for error in errors),
            errors,
        )

    def test_duplicate_module_and_facet_and_unknown_module_fail(self) -> None:
        rows = copy.deepcopy(self.rows)
        rows.append(copy.deepcopy(rows[0]))
        errors = CHECK.validate_registration_rows(rows, self.manifests)
        self.assertTrue(
            any("duplicate module media.audio" in error for error in errors), errors
        )

        rows = copy.deepcopy(self.rows)
        rows[0]["facets"]["extra_facet"] = {"status": "registered", "detail": "x"}
        errors = CHECK.validate_registration_rows(rows, self.manifests)
        self.assertTrue(any("unknown facet extra_facet" in error for error in errors), errors)

        rows = copy.deepcopy(self.rows)
        rows.append(
            {
                "module": "files.manager",
                "facets": copy.deepcopy(rows[0]["facets"]),
            }
        )
        errors = CHECK.validate_registration_rows(rows, self.manifests)
        self.assertTrue(any("unknown module files.manager" in error for error in errors), errors)

        rows = copy.deepcopy(self.rows)
        rows[0]["facets"]["ui_surface"]["detail"] = "  "
        errors = CHECK.validate_registration_rows(rows, self.manifests)
        self.assertTrue(
            any("facet ui_surface empty detail" in error for error in errors), errors
        )

    def test_optional_kind_mutation_fails(self) -> None:
        manifests = copy.deepcopy(self.manifests)
        manifests["media.audio"]["kind"] = "Shared"
        errors = CHECK.check_root(REPO_ROOT, manifests_override=manifests)
        self.assertTrue(
            any("kind is Shared, expected Optional" in error for error in errors), errors
        )


if __name__ == "__main__":
    unittest.main()
