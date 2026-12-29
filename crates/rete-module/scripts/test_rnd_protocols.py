"""Check projected RND advertisement limits and frozen ID collisions."""

import unittest

from generate_ux_candidates import SEEDS, read_inventory
from rnd_protocols import candidate_protocols


class RndProtocolsTest(unittest.TestCase):
    def setUp(self):
        self.inventory = read_inventory(SEEDS / "manifests.json")

    def test_accepts_exactly_three_assignments_at_frozen_count(self):
        protocols = candidate_protocols(self.inventory)
        self.assertEqual(
            {module_id: protocol["extension_id"] for module_id, protocol in protocols.items()},
            {"session.chat": 1012, "devices.printer": 1013, "usb.passthrough": 1014},
        )

    def test_rejects_collision_with_frozen_advertisement_or_tombstone(self):
        for protocol, tombstone in (({"extension_id": 1012}, None), (None, 1012)):
            with self.subTest(protocol=protocol, tombstone=tombstone):
                self.inventory["modules"].append({
                    "protocol": protocol, "tombstone_extension_id": tombstone,
                })
                try:
                    with self.assertRaisesRegex(ValueError, "duplicate or reserved extension ID 1012"):
                        candidate_protocols(self.inventory)
                finally:
                    self.inventory["modules"].pop()

    def test_rejects_projected_advertisement_over_budget(self):
        self.inventory["modules"].append({
            "protocol": {"extension_id": 1015}, "tombstone_extension_id": None,
        })
        with self.assertRaisesRegex(ValueError, "budget exceeded"):
            candidate_protocols(self.inventory)


if __name__ == "__main__":
    unittest.main()
