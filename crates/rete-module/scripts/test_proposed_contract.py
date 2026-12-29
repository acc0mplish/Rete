"""Offline regression tests for the PRD-251 proposed seed contract."""

import unittest
from copy import deepcopy

from check_proposed_candidates import validate_proposed
from generate_ux_candidates import SEEDS, read_inventory


DESKTOP = ("Windows", "Macos", "Linux")
TARGETS = {
    "Host": "core.host",
    "Controller": "core.controller",
    "Local": "core.ui-shell",
    "Agent": "core.host",
    "Server": "core.proto",
}
ROWS = (
    (102, "codec.color", ("Host", "Controller")),
    (104, "input.pen", ("Host", "Controller")),
    (105, "session.collab", ("Host", "Controller", "Server")),
    (108, "devices.printer", ("Host", "Controller")),
    (109, "usb.passthrough", ("Host", "Controller")),
    (110, "ui.ocr", ("Local",)),
    (112, "session.chat", ("Host", "Controller")),
    (113, "console.terminal", ("Controller",)),
    (116, "ops.inventory", ("Agent", "Server")),
    (117, "ops.patch", ("Agent", "Server")),
    (118, "session.watermark", ("Host",)),
)


def proposed_fixture(ux):
    # Reuse the checked-in UX manifest's common fields without calling either generator.
    extensions = {108: 1013, 109: 1014, 112: 1012}
    candidates = []
    for issue, module_id, roles in ROWS:
        module = deepcopy(ux["candidates"][0]["module"])
        platforms = dict.fromkeys(module["platforms"], ())
        for role in roles:
            platforms[role.lower()] = ("Server",) if role == "Server" else DESKTOP
        if issue == 104:
            platforms["host"] = ("Windows", "Linux")
        module.update(
            id=module_id,
            roles=list(roles),
            platforms={role: list(values) for role, values in platforms.items()},
            depends_on=[
                {
                    "module": TARGETS[role],
                    "for_role": role,
                    "target_role": role,
                    "build_when": {
                        "platforms": list(platforms[role.lower()]),
                        "roles": [],
                        "for_role": role,
                    },
                    "runtime_when": None,
                }
                for role in roles
            ],
        )
        if issue in extensions:
            module["protocol"] = {
                "extension_id": extensions[issue],
                "wire_min": 1,
                "wire_max": 1,
                "wire_security_floor": 1,
                "lanes": ["Control"] if issue == 112 else ["Control", "Bulk"],
                "max_frame_bytes": 16384 if issue == 112 else 65536,
                "queue_bytes": 65536 if issue == 112 else 262144,
                "drop_policy": "Never",
                "max_subsessions": 1,
            }
        candidates.append({
            "status": "candidate",
            "tier": "free",
            "github": issue,
            "module": module,
        })
    return {
        "schema_version": 1,
        "generated_by": "crates/rete-module/scripts/generate_proposed_candidates.py",
        "source": "docs/prd/PRD-251-proposed-seeds.md",
        "candidates": candidates,
    }


class ProposedContractTest(unittest.TestCase):
    def setUp(self):
        self.inventory = read_inventory(SEEDS / "manifests.json")
        self.ux = read_inventory(SEEDS / "ux-candidates.json")
        self.catalog = read_inventory(SEEDS / "rnd-catalog.json")
        self.proposed = proposed_fixture(self.ux)

    def validate(self, proposed):
        return validate_proposed(self.inventory, self.ux, self.catalog, proposed)

    def test_accepts_contract_fixture(self):
        self.assertIsNone(self.validate(self.proposed))

    def test_rejects_candidate_value_drift(self):
        for path, value in (
            ((0, "status"), "active"),
            ((0, "tier"), "paid"),
            ((5, "tier"), "unassigned"),
            ((0, "github"), 103),
            ((0, "github"), 102.0),
            ((0, "module", "roles"), ["Controller", "Host"]),
            ((1, "module", "platforms", "host"), list(DESKTOP)),
            ((2, "module", "platforms", "server"), ["Linux"]),
            ((0, "module", "depends_on", 0, "module"), "core.controller"),
            ((0, "module", "depends_on", 0, "target_role"), "Controller"),
            ((0, "module", "depends_on", 0, "build_when", "roles"), ["Host"]),
            ((0, "module", "depends_on", 0, "runtime_when"), {}),
            ((0, "module", "entitlement"), "license.required"),
            ((0, "module", "permissions"), ["session.control"]),
            ((0, "module", "advertised_actions", "host"), ["enable"]),
            ((0, "module", "advertise_priority"), 1),
            ((0, "module", "advertise_priority"), False),
            ((0, "module", "protocol"), {}),
            ((3, "module", "protocol"), None),
            ((3, "module", "protocol", "extension_id"), 1014),
            ((3, "module", "protocol", "extension_id"), 1009),
            ((3, "module", "protocol", "extension_id"), 1011),
            ((3, "module", "protocol", "extension_id"), 60000),
            ((3, "module", "protocol", "extension_id"), 1013.0),
            ((3, "module", "protocol", "wire_min"), True),
            ((3, "module", "protocol", "wire_max"), 2),
            ((3, "module", "protocol", "wire_security_floor"), 0),
            ((3, "module", "protocol", "lanes"), ["Control"]),
            ((3, "module", "protocol", "max_frame_bytes"), 16384),
            ((3, "module", "protocol", "queue_bytes"), 65536),
            ((3, "module", "protocol", "drop_policy"), "LatestWins"),
            ((3, "module", "protocol", "max_subsessions"), 2),
            ((0, "module", "tombstone_extension_id"), 1),
            ((0, "module", "role_code_paths", "host"), ["src/codec.rs"]),
            ((0, "module", "default_enabled"), True),
            ((0, "module", "default_enabled"), 0),
            ((0, "module", "schema_version"), True),
            ((0, "module", "settings_version"), 0.0),
        ):
            with self.subTest(path=path, value=value):
                proposed = deepcopy(self.proposed)
                target = proposed["candidates"]
                for key in path[:-1]:
                    target = target[key]
                target[path[-1]] = value
                with self.assertRaises(ValueError):
                    self.validate(proposed)

    def test_rejects_missing_contract_fields(self):
        for path in (
            ("source",),
            ("candidates", 0, "tier"),
            ("candidates", 0, "module", "protocol"),
            ("candidates", 3, "module", "protocol", "wire_security_floor"),
            ("candidates", 0, "module", "platforms", "relay"),
            ("candidates", 0, "module", "depends_on", 0, "build_when", "for_role"),
        ):
            with self.subTest(path=path):
                proposed = deepcopy(self.proposed)
                target = proposed
                for key in path[:-1]:
                    target = target[key]
                del target[path[-1]]
                with self.assertRaises(ValueError):
                    self.validate(proposed)

    def test_rejects_candidate_order_drift(self):
        self.proposed["candidates"].reverse()
        with self.assertRaises(ValueError):
            self.validate(self.proposed)

    def test_rejects_missing_or_duplicate_rows(self):
        candidates = self.proposed["candidates"]
        removed = candidates.pop()
        with self.assertRaises(ValueError):
            self.validate(self.proposed)
        candidates.append(deepcopy(candidates[0]))
        with self.assertRaises(ValueError):
            self.validate(self.proposed)

    def test_rejects_unsupported_frozen_dependency(self):
        target = next(module for module in self.inventory["modules"] if module["id"] == "core.proto")
        target["platforms"]["server"] = []
        with self.assertRaises(ValueError):
            self.validate(self.proposed)


if __name__ == "__main__":
    unittest.main()
