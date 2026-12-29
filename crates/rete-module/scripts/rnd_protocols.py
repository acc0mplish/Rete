"""PRD-410 protocol assignments for isolated RND candidates."""

from check_advertisement_budget import ADVERTISEMENT_BUDGET


def candidate_protocols(inventory):
    protocols = {}
    for module_id, extension_id, lanes, frame_bytes, queue_bytes in (
        ("session.chat", 1012, ["Control"], 16384, 65536),
        ("devices.printer", 1013, ["Control", "Bulk"], 65536, 262144),
        ("usb.passthrough", 1014, ["Control", "Bulk"], 65536, 262144),
    ):
        protocols[module_id] = {
            "extension_id": extension_id,
            "wire_min": 1,
            "wire_max": 1,
            "wire_security_floor": 1,
            "lanes": lanes,
            "max_frame_bytes": frame_bytes,
            "queue_bytes": queue_bytes,
            "drop_policy": "Never",
            "max_subsessions": 1,
        }

    advertised = {
        module["protocol"]["extension_id"] for module in inventory["modules"]
        if module["protocol"] is not None
    }
    occupied = advertised | {60000, 60001, 60002}
    occupied.update(
        module["tombstone_extension_id"] for module in inventory["modules"]
        if module["tombstone_extension_id"] is not None
    )
    for module_id, protocol in protocols.items():
        extension_id = protocol["extension_id"]
        if extension_id in occupied:
            raise ValueError(f"{module_id}: duplicate or reserved extension ID {extension_id}")
        occupied.add(extension_id)

    total = len(advertised) + len(protocols)
    if total > ADVERTISEMENT_BUDGET:
        raise ValueError(f"candidate advertisement budget exceeded ({total}/{ADVERTISEMENT_BUDGET})")
    return protocols
