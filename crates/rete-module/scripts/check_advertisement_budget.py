"""Validate frozen seed advertisement assignments from PRD-2 Appendix C."""

ADVERTISED_IDS = {
    "media.audio": 1,
    "media.mic": 2,
    "media.camera": 3,
    "input.gamepad": 4,
    "display.virtual": 5,
    "display.privacy": 6,
    "display.extension": 7,
    "app.remote": 8,
    "session.annotation": 9,
    "clipboard.text-image": 10,
    "clipboard.files": 11,
    "terminal": 12,
    "session.direct": 16,
    "files.manager": 1003,
    "net.port-forward": 1006,
    "session.recording": 1007,
    "ops.wall": 1008,
    "ops.power": 1009,
}

TOMBSTONE_IDS = {
    "session.view-only": 13,
    "session.device-action": 14,
    "session.host-mute": 15,
    "console.web": 17,
    "console.tv": 18,
    "devices.address-book": 19,
    "system.update": 20,
    "account.fleet": 1000,
    "policy.org": 1001,
    "audit.collect": 1002,
    "automation.cli": 1004,
    "automation.mcp": 1005,
    "relay.managed": 1010,
    "agent.headless": 1011,
}

ADVERTISEMENT_BUDGET = 21
FROZEN_MODULE_COUNT = 61


def validate_budget(inventory: object) -> None:
    """Raise ValueError for drift in the frozen advertisement inventory."""
    if not isinstance(inventory, dict) or not isinstance(inventory.get("modules"), list):
        raise ValueError("inventory.modules must be a list")
    modules = inventory["modules"]
    if len(modules) != FROZEN_MODULE_COUNT:
        raise ValueError(f"inventory must contain {FROZEN_MODULE_COUNT} modules")

    module_ids = set()
    extension_ids = set()
    advertised = {}
    tombstones = {}
    for index, module in enumerate(modules):
        if not isinstance(module, dict):
            raise ValueError(f"modules[{index}] must be an object")
        module_id = module.get("id")
        if not isinstance(module_id, str) or not module_id:
            raise ValueError(f"modules[{index}].id must be a nonempty string")
        if module_id in module_ids:
            raise ValueError(f"duplicate module id {module_id}")
        module_ids.add(module_id)

        if "protocol" not in module or "tombstone_extension_id" not in module:
            raise ValueError(f"{module_id}: protocol and tombstone_extension_id are required")
        protocol = module["protocol"]
        tombstone = module["tombstone_extension_id"]
        if protocol is not None and not isinstance(protocol, dict):
            raise ValueError(f"{module_id}: protocol must be an object or null")
        if protocol is not None and tombstone is not None:
            raise ValueError(f"{module_id}: protocol and tombstone cannot both be assigned")

        priority = module.get("advertise_priority")
        expected_priority = 1 if protocol is not None else 0
        if type(priority) is not int or priority != expected_priority:
            raise ValueError(f"{module_id}: advertise_priority must be integer {expected_priority}")

        actions = module.get("advertised_actions")
        if not isinstance(actions, dict) or actions.keys() != {"host", "controller"}:
            raise ValueError(f"{module_id}: advertised_actions must contain host and controller")
        for role, role_actions in actions.items():
            if not isinstance(role_actions, list) or any(
                not isinstance(action, str) for action in role_actions
            ):
                raise ValueError(f"{module_id}: advertised_actions.{role} must be a list of strings")
            if protocol is None and role_actions:
                raise ValueError(f"{module_id}: advertised_actions.{role} must be empty")

        if protocol is None and tombstone is None:
            continue
        extension_id = protocol.get("extension_id") if protocol is not None else tombstone
        if type(extension_id) is not int or not 1 <= extension_id <= 65535:
            raise ValueError(f"{module_id}: extension ID must be a positive u16 integer")
        if extension_id in {60000, 60001, 60002}:
            raise ValueError(f"{module_id}: test extension ID {extension_id} is reserved")
        if extension_id in extension_ids:
            raise ValueError(f"{module_id}: duplicate extension ID {extension_id}")
        extension_ids.add(extension_id)
        assignments = advertised if protocol is not None else tombstones
        assignments[module_id] = extension_id

    if len(advertised) > ADVERTISEMENT_BUDGET:
        raise ValueError(f"advertisement budget exceeded ({len(advertised)}/{ADVERTISEMENT_BUDGET})")
    for label, actual, expected in (
        ("advertised", advertised, ADVERTISED_IDS),
        ("tombstone", tombstones, TOMBSTONE_IDS),
    ):
        for module_id in sorted(actual.keys() | expected.keys()):
            if actual.get(module_id) != expected.get(module_id):
                raise ValueError(
                    f"{module_id}: {label} extension ID {actual.get(module_id)!r}, "
                    f"expected {expected.get(module_id)!r}"
                )
