"""Offline regression tests for the frozen advertisement budget."""

import json
import unittest
from copy import deepcopy
from pathlib import Path

from check_advertisement_budget import validate_budget


MANIFESTS = Path(__file__).resolve().parents[1] / "seeds" / "manifests.json"
EMPTY_ACTIONS = {"host": [], "controller": []}


def module(inventory, module_id):
    return next(row for row in inventory["modules"] if row["id"] == module_id)


def promote(row, protocol, extension_id):
    row["protocol"] = dict(protocol, extension_id=extension_id)
    row["tombstone_extension_id"] = None
    row["advertise_priority"] = 1


class AdvertisementBudgetTest(unittest.TestCase):
    def setUp(self):
        self.inventory = json.loads(MANIFESTS.read_bytes())

    def test_accepts_frozen_inventory(self):
        self.assertIsNone(validate_budget(self.inventory))

    def test_rejects_swapped_frozen_numbers(self):
        for first, second, field in (
            ("media.audio", "media.mic", "extension_id"),
            ("session.view-only", "session.device-action", "tombstone_extension_id"),
        ):
            with self.subTest(first=first, second=second):
                inventory = deepcopy(self.inventory)
                left, right = module(inventory, first), module(inventory, second)
                if field == "extension_id":
                    left, right = left["protocol"], right["protocol"]
                left[field], right[field] = right[field], left[field]
                with self.assertRaises(ValueError):
                    validate_budget(inventory)

    def test_rejects_duplicate_numbers(self):
        for active, number in ((True, 2), (True, 13), (False, 1), (False, 14)):
            with self.subTest(active=active, number=number):
                inventory = deepcopy(self.inventory)
                if active:
                    module(inventory, "media.audio")["protocol"]["extension_id"] = number
                else:
                    module(inventory, "session.view-only")["tombstone_extension_id"] = number
                with self.assertRaises(ValueError):
                    validate_budget(inventory)

    def test_rejects_active_tombstone_transition_with_totals_preserved(self):
        active = module(self.inventory, "media.audio")
        tombstone = module(self.inventory, "session.view-only")
        promote(tombstone, active["protocol"], 13)
        active.update(
            protocol=None,
            tombstone_extension_id=1,
            advertise_priority=0,
            advertised_actions=deepcopy(EMPTY_ACTIONS),
        )
        with self.assertRaises(ValueError):
            validate_budget(self.inventory)

    def test_rejects_unapproved_advertisement_within_budget(self):
        protocol = module(self.inventory, "media.audio")["protocol"]
        promote(module(self.inventory, "ui.branding"), protocol, 21)
        with self.assertRaises(ValueError):
            validate_budget(self.inventory)

    def test_rejects_reserved_test_and_out_of_range_numbers(self):
        for number in (-1, 0, 21, 60000, 60001, 60002, 65536):
            with self.subTest(number=number):
                inventory = deepcopy(self.inventory)
                module(inventory, "media.audio")["protocol"]["extension_id"] = number
                with self.assertRaises(ValueError):
                    validate_budget(inventory)

    def test_rejects_numeric_type_coercion(self):
        for module_id, parent, field, value in (
            ("media.audio", "protocol", "extension_id", True),
            ("media.audio", "protocol", "extension_id", 1.0),
            ("media.audio", "protocol", "extension_id", "1"),
            ("session.view-only", None, "tombstone_extension_id", 13.0),
            ("media.audio", None, "advertise_priority", True),
            ("media.audio", None, "advertise_priority", 1.0),
            ("ui.branding", None, "advertise_priority", False),
            ("ui.branding", None, "advertise_priority", 0.0),
        ):
            with self.subTest(module=module_id, field=field, value=value):
                inventory = deepcopy(self.inventory)
                row = module(inventory, module_id)
                target = row[parent] if parent else row
                target[field] = value
                with self.assertRaises(ValueError):
                    validate_budget(inventory)

    def test_rejects_inconsistent_advertisement_fields(self):
        for module_id, field, value in (
            ("media.audio", "advertise_priority", 0),
            ("media.audio", "advertise_priority", 2),
            ("media.audio", "advertise_priority", 256),
            ("media.audio", "protocol", None),
            ("media.audio", "tombstone_extension_id", 1),
            ("session.view-only", "advertise_priority", 1),
            ("session.view-only", "tombstone_extension_id", None),
            ("ui.branding", "advertise_priority", 1),
            ("ui.branding", "tombstone_extension_id", 21),
        ):
            with self.subTest(module=module_id, field=field, value=value):
                inventory = deepcopy(self.inventory)
                module(inventory, module_id)[field] = value
                with self.assertRaises(ValueError):
                    validate_budget(inventory)

    def test_rejects_actions_on_nonadvertised_modules(self):
        for module_id in ("session.view-only", "ui.branding"):
            for role in ("host", "controller"):
                with self.subTest(module=module_id, role=role):
                    inventory = deepcopy(self.inventory)
                    module(inventory, module_id)["advertised_actions"][role] = ["play"]
                    with self.assertRaises(ValueError):
                        validate_budget(inventory)

    def test_rejects_missing_or_extra_inventory_rows(self):
        for change in ("remove", "append"):
            with self.subTest(change=change):
                inventory = deepcopy(self.inventory)
                rows = inventory["modules"]
                unassigned = module(inventory, "ui.branding")
                if change == "remove":
                    rows.remove(unassigned)
                else:
                    rows.append(dict(unassigned, id="ui.extra"))
                with self.assertRaises(ValueError):
                    validate_budget(inventory)

    def test_rejects_more_than_21_advertisements(self):
        protocol = module(self.inventory, "media.audio")["protocol"]
        unassigned = [
            row for row in self.inventory["modules"]
            if row["protocol"] is None and row["tombstone_extension_id"] is None
        ]
        self.assertGreaterEqual(len(unassigned), 4)
        for number, row in enumerate(unassigned[:4], start=21):
            promote(row, protocol, number)
        self.assertEqual(
            sum(row["protocol"] is not None for row in self.inventory["modules"]), 22
        )
        with self.assertRaises(ValueError):
            validate_budget(self.inventory)


if __name__ == "__main__":
    unittest.main()
