"""Strict recovery report contract for the synthetic lab."""

import re

from protocol import (
    DIGEST, HANDSHAKE_US, MARKER, OLD_MARKER, ORDER, PHASE_US, TRIAL_US, UDP,
    exact, integer, require, strict_json,
)


RECOVERY_MARKER = b"RETE_SESSION_RECOVERY_REPORT"
SUMMARY = re.compile(
    rb"test result: ok\. 1 passed; 0 failed; 0 ignored; 0 measured; "
    rb"[0-9]+ filtered out; finished in (?:[0-9]+\.[0-9]+|[0-9]+)s"
)


def handshake_bytes(value):
    require(type(value) is list and len(value) == 3)
    for size in value:
        integer(size, 1, 32768)


def require_passed(lines):
    summaries = [line for line in lines if line.startswith(b"test result:")]
    require(len(summaries) == 1)
    require(SUMMARY.fullmatch(summaries[0]) is not None)


def recovery_report(stdout, stderr, carrier, frames):
    require(type(carrier) is str and carrier in UDP)
    require(type(stdout) in (bytes, bytearray) and type(stderr) in (bytes, bytearray))
    stdout, stderr = bytes(stdout), bytes(stderr)
    require(type(frames) is list and len(frames) == len(ORDER))
    require(OLD_MARKER not in stdout and OLD_MARKER not in stderr)
    require(MARKER not in stdout and MARKER not in stderr)
    require(stdout.count(RECOVERY_MARKER) == 1 and RECOVERY_MARKER not in stderr)
    prefix = RECOVERY_MARKER + b" "
    lines = stdout.split(b"\n")
    matches = [line[len(prefix):] for line in lines[:-1] if line.startswith(prefix)]
    require(len(matches) == 1)
    require_passed(lines)
    value = strict_json(matches[0])

    exact(value, "carrier", "schemaVersion", "onlyLoopback", "udp", "corpusSha256",
          "loss", "reconnect", "staleRejected", "partialRejected", "presentation")
    integer(value["schemaVersion"], 1, 1)
    require(type(value["carrier"]) is str and value["carrier"] == carrier)
    require(value["onlyLoopback"] is True)
    require(type(value["udp"]) is str and value["udp"] == UDP[carrier])
    require(type(value["corpusSha256"]) is str and value["corpusSha256"] == DIGEST)
    require(type(value["presentation"]) is str
            and value["presentation"] == "xvfb-quadrants-v1")
    require(value["staleRejected"] is True and value["partialRejected"] is True)

    loss = value["loss"]
    exact(loss, "generation", "connectUs", "handshakeUs", "handshakeBytes",
          "side", "declaredBytes", "partialBytes", "completed")
    integer(loss["generation"], ORDER[0][0], ORDER[0][0])
    integer(loss["connectUs"], 1, PHASE_US)
    integer(loss["handshakeUs"], 1, HANDSHAKE_US)
    handshake_bytes(loss["handshakeBytes"])
    integer(loss["side"], ORDER[0][1], ORDER[0][1])
    actual = frames[0]["bytes"] + 52
    integer(loss["declaredBytes"], actual, actual)
    integer(loss["partialBytes"], actual // 2, actual // 2)
    require(loss["completed"] is False)

    reconnect = value["reconnect"]
    exact(reconnect, "generation", "connectUs", "handshakeUs", "handshakeBytes",
          "rounds")
    integer(reconnect["generation"], ORDER[2][0], ORDER[2][0])
    integer(reconnect["connectUs"], 1, PHASE_US)
    integer(reconnect["handshakeUs"], 1, HANDSHAKE_US)
    handshake_bytes(reconnect["handshakeBytes"])
    rounds = reconnect["rounds"]
    require(type(rounds) is list and len(rounds) == 2)
    total_us = (loss["connectUs"] + loss["handshakeUs"]
                + reconnect["connectUs"] + reconnect["handshakeUs"])
    for (_, side), frame, row in zip(ORDER[2:4], frames[2:4], rounds, strict=True):
        exact(row, "side", "screenBytes", "inputBytes", "elapsedUs")
        integer(row["side"], side, side)
        integer(row["elapsedUs"], 1, PHASE_US)
        total_us += row["elapsedUs"]
        size = frame["bytes"] + 52
        integer(row["screenBytes"], size, size)
        integer(row["inputBytes"], 46, 46)
    require(total_us <= TRIAL_US)
    return value
