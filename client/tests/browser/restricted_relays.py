"""Parse the four diagnostic lines emitted by restricted_relay.rs."""

import json
import re


_CAUSES = ("dns", "udp", "trust", "version")
_LINE_PREFIX = "RETE_DIAG "
_DNS_PREFIX = "중계 DNS 조회 실패 (relay.rete-fixture.invalid:7383)"
_UDP_PREFIX = re.compile(
    r"^중계 UDP/QUIC 연결 시간 초과 \(127\.0\.0\.1:([1-9][0-9]{0,4})\)"
)
_UDP_NOTE = "UDP 차단 여부는 확인되지 않았습니다"
_MAX_LINE_BYTES = 4096
_ERROR = "invalid restricted relay diagnostic"


def _fail():
    raise ValueError(_ERROR)


def _decode_line(line):
    if isinstance(line, bytes):
        if line.endswith(b"\n"):
            line = line[:-1]
            if line.endswith(b"\r"):
                line = line[:-1]
        if len(line) > _MAX_LINE_BYTES:
            _fail()
        try:
            text = line.decode("utf-8")
        except UnicodeDecodeError:
            _fail()
    elif isinstance(line, str):
        if line.endswith("\n"):
            line = line[:-1]
            if line.endswith("\r"):
                line = line[:-1]
        try:
            size = len(line.encode("utf-8"))
        except UnicodeEncodeError:
            _fail()
        if size > _MAX_LINE_BYTES:
            _fail()
        text = line
    else:
        _fail()
    if "\n" in text or "\r" in text:
        _fail()
    return text


def _split_line(text):
    if not text.startswith(_LINE_PREFIX):
        _fail()
    cause, separator, payload = text[len(_LINE_PREFIX):].partition(" ")
    if not separator or cause not in _CAUSES or not payload:
        _fail()
    return cause, payload


def _check_compact(payload):
    in_string = False
    escaped = False
    for char in payload:
        if in_string:
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == '"':
                in_string = False
        elif char == '"':
            in_string = True
        elif char in " \t\r\n":
            _fail()
    if in_string:
        _fail()


def _unique_object(pairs):
    obj = {}
    for key, value in pairs:
        if key in obj:
            _fail()
        obj[key] = value
    return obj


def _no_constant(_value):
    _fail()


def _decode_json(payload):
    _check_compact(payload)
    try:
        return json.loads(
            payload,
            object_pairs_hook=_unique_object,
            parse_constant=_no_constant,
        )
    except (ValueError, RecursionError):
        _fail()


def _validate(cause, problem):
    if type(problem) is not dict:
        _fail()
    keys = {
        "dns": ("kind", "detail"),
        "udp": ("kind", "detail"),
        "trust": ("kind",),
        "version": ("kind", "server", "client"),
    }[cause]
    if tuple(problem) != keys:
        _fail()
    kind = problem["kind"]
    if type(kind) is not str:
        _fail()
    if cause in ("dns", "udp"):
        detail = problem["detail"]
        if kind != "serverUnreachable" or type(detail) is not str:
            _fail()
        if cause == "dns":
            if not detail.startswith(_DNS_PREFIX):
                _fail()
        else:
            match = _UDP_PREFIX.match(detail)
            if (
                match is None
                or int(match.group(1)) > 65535
                or _UDP_NOTE not in detail
            ):
                _fail()
    elif cause == "trust":
        if kind != "certMismatch":
            _fail()
    else:
        server = problem["server"]
        client = problem["client"]
        if (
            kind != "incompatible"
            or type(server) is not int
            or server != 11
            or type(client) is not int
            or client != 10
        ):
            _fail()


def parse(lines):
    """Return the four validated Problem mappings keyed by diagnostic name."""
    if isinstance(lines, (str, bytes)):
        _fail()
    found = {}
    try:
        for line in lines:
            cause, payload = _split_line(_decode_line(line))
            if cause in found:
                _fail()
            problem = _decode_json(payload)
            _validate(cause, problem)
            found[cause] = problem
    except (ValueError, TypeError, UnicodeError, RecursionError):
        raise ValueError(_ERROR) from None
    if set(found) != set(_CAUSES):
        _fail()
    return found
