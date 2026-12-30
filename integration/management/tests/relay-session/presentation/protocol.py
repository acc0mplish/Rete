"""Fixed presentation wire and report contracts for the synthetic lab."""

import hashlib
import json
import re
import struct


DIGEST = "f987f9424e793168ab51742934da9cb6f81068fa52c35d9f4935034000d003f2"
ORDER = tuple((g, side) for g in range(1, 5) for side in (64, 256))
MAX_FRAME = 30_000
PHASE_US = 12_000_000
HANDSHAKE_US = 10_000_000
TRIAL_US = 120_000_000
UDP = {"tls443": "blocked", "quic": "available"}
MARKER = b"RETE_SESSION_VIEW_REPORT"
OLD_MARKER = b"RETE_SESSION_LAB_REPORT"


def require(condition):
    if not condition:
        raise ValueError("invalid presentation evidence")


def exact(value, *keys):
    require(type(value) is dict and value.keys() == set(keys))


def integer(value, minimum, maximum):
    require(type(value) is int and minimum <= value <= maximum)


def strict_json(raw):
    def unique(pairs):
        result = dict(pairs)
        require(len(result) == len(pairs))
        return result

    return json.loads(raw.decode("utf-8"), object_pairs_hook=unique)


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def records(raw):
    require(digest(raw) == DIGEST)
    index = strict_json(raw)
    exact(index, "schemaVersion", "frames")
    integer(index["schemaVersion"], 1, 1)
    frames = index["frames"]
    require(type(frames) is list and len(frames) == len(ORDER))
    for (g, side), frame in zip(ORDER, frames, strict=True):
        exact(frame, "generation", "side", "bytes", "sha256")
        integer(frame["generation"], g, g)
        integer(frame["side"], side, side)
        integer(frame["bytes"], 1, MAX_FRAME)
        require(type(frame["sha256"]) is str and re.fullmatch("[0-9a-f]{64}", frame["sha256"]))
    return frames


def verify_payload(payload, frame):
    require(len(payload) == frame["bytes"] and digest(payload) == frame["sha256"])


def present_round(read, ack, view, g, side, frame):
    header = struct.pack(">cBH", b"D", g, side)
    require(read(4) == header)
    size, = struct.unpack(">I", read(4))
    integer(size, frame["bytes"], frame["bytes"])
    payload = read(size)
    verify_payload(payload, frame)
    ack(header, view.present, g, side, payload)

    header = struct.pack(">cBH", b"I", g, side)
    require(read(4) == header)
    x, y = struct.unpack(">HH", read(4))
    quadrant = g - 1
    require(x == side // 4 + (quadrant & 1) * side // 2)
    require(y == side // 4 + (quadrant >> 1) * side // 2)
    ack(header, view.point, g, side, x, y)


def report(stdout, stderr, carrier, frames):
    require(OLD_MARKER not in stdout and OLD_MARKER not in stderr)
    require(stdout.count(MARKER) == 1 and MARKER not in stderr)
    prefix = MARKER + b" "
    lines = stdout.split(b"\n")
    matches = [line[len(prefix):] for line in lines[:-1] if line.startswith(prefix)]
    require(len(matches) == 1)
    value = strict_json(matches[0])
    exact(value, "schemaVersion", "presentation", "carrier", "onlyLoopback", "udp",
          "corpusSha256", "generations")
    integer(value["schemaVersion"], 3, 3)
    require(value["presentation"] == "xvfb-quadrants-v1" and value["carrier"] == carrier)
    require(value["onlyLoopback"] is True and value["udp"] == UDP[carrier])
    require(value["corpusSha256"] == DIGEST)
    generations = value["generations"]
    require(type(generations) is list and len(generations) == 4)
    total_us = 0
    for g, generation in enumerate(generations, 1):
        exact(generation, "generation", "connectUs", "handshakeUs", "handshakeBytes", "rounds")
        integer(generation["generation"], g, g)
        # Rust rounds monotonic durations up to whole microseconds.
        integer(generation["connectUs"], 1, PHASE_US)
        integer(generation["handshakeUs"], 1, HANDSHAKE_US)
        total_us += generation["connectUs"] + generation["handshakeUs"]
        sizes = generation["handshakeBytes"]
        require(type(sizes) is list and len(sizes) == 3)
        for size in sizes:
            integer(size, 1, 32768)
        rounds = generation["rounds"]
        require(type(rounds) is list and len(rounds) == 2)
        for index, (side, row) in enumerate(zip((64, 256), rounds, strict=True)):
            exact(row, "side", "screenBytes", "inputBytes", "elapsedUs")
            integer(row["side"], side, side)
            integer(row["elapsedUs"], 1, PHASE_US)
            total_us += row["elapsedUs"]
            size = frames[(g - 1) * 2 + index]["bytes"] + 52
            integer(row["screenBytes"], size, size)
            integer(row["inputBytes"], 46, 46)
    require(total_us <= TRIAL_US)
    return value
