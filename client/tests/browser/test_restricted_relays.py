"""Pure contract and adversarial tests for restricted_relays.parse."""

import json
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import restricted_relays

CAUSES = ("dns", "udp", "trust", "version")
DNS_DETAIL = (
    "중계 DNS 조회 실패 (relay.rete-fixture.invalid:7383). "
    "중계 주소와 포트, 사내 DNS의 A/AAAA 레코드를 확인하세요."
)
UDP_DETAIL = (
    "중계 UDP/QUIC 연결 시간 초과 (127.0.0.1:41234). "
    "UDP 차단 여부는 확인되지 않았습니다. "
    "중계 서버 실행 상태와 해당 UDP 포트의 방화벽·NAT 규칙을 확인하세요."
)
def _json(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))
def _unreachable(detail):
    return _json({"kind": "serverUnreachable", "detail": detail})
def _line(label, payload):
    return f"RETE_DIAG {label} {payload}"
PAYLOADS = {
    "dns": _unreachable(DNS_DETAIL),
    "udp": _unreachable(UDP_DETAIL),
    "trust": '{"kind":"certMismatch"}',
    # Actual serde field order for Problem::Incompatible is server, then client.
    "version": '{"kind":"incompatible","server":11,"client":10}',
}
VALID_LINES = [_line(cause, PAYLOADS[cause]) for cause in CAUSES]
EXPECTED = {
    "dns": {"kind": "serverUnreachable", "detail": DNS_DETAIL},
    "udp": {"kind": "serverUnreachable", "detail": UDP_DETAIL},
    "trust": {"kind": "certMismatch"},
    "version": {"kind": "incompatible", "client": 10, "server": 11},
}

def replaced(cause, raw):
    return [raw if name == cause else _line(name, PAYLOADS[name]) for name in CAUSES]
def with_payload(cause, payload):
    return replaced(cause, _line(cause, payload))

class RestrictedRelaysParseTests(unittest.TestCase):
    def assert_rejected(self, lines, marker=None):
        with self.assertRaises(ValueError) as caught:
            restricted_relays.parse(lines)
        message = str(caught.exception)
        for line in lines:
            if line:
                self.assertNotIn(line.rstrip("\n"), message)
        if marker is not None:
            self.assertNotIn(marker, message)
        return message
    def test_module_contract_and_four_serde_lines(self):
        self.assertEqual(restricted_relays.__name__, "restricted_relays")
        self.assertTrue(callable(restricted_relays.parse))
        for newline in ("", "\n"):
            result = restricted_relays.parse([line + newline for line in VALID_LINES])
            self.assertIsInstance(result, dict)
            self.assertEqual(set(result), set(CAUSES))
            self.assertEqual(result, EXPECTED)
            self.assertTrue(all(isinstance(value, dict) for value in result.values()))
            self.assertIs(type(result["version"]["client"]), int)
            self.assertIs(type(result["version"]["server"]), int)
        detail = DNS_DETAIL + ": failed to look up host"
        result = restricted_relays.parse(with_payload("dns", _unreachable(detail)))
        self.assertEqual(result["dns"], {"kind": "serverUnreachable", "detail": detail})
    def test_rejects_missing_duplicate_and_unknown_causes(self):
        self.assert_rejected([])
        for index, cause in enumerate(CAUSES):
            with self.subTest(missing=cause):
                self.assert_rejected(VALID_LINES[:index] + VALID_LINES[index + 1:])
        for cause in CAUSES:
            with self.subTest(duplicate=cause):
                self.assert_rejected(VALID_LINES + [VALID_LINES[CAUSES.index(cause)]])
        self.assert_rejected(VALID_LINES + [_line("response", PAYLOADS["trust"])])
        self.assert_rejected(replaced("version", _line("response", PAYLOADS["version"])))
        self.assert_rejected(replaced("trust", _line("TRUST", PAYLOADS["trust"])))
    def test_rejects_unrelated_lines_and_malformed_records(self):
        malformed = [
            "RETE_DIAG trust", "RETE_DIAG trust {not json}",
            'RETE_DIAG trust {"kind":"certMismatch"} trailing',
            'RETE_DIAG  trust {"kind":"certMismatch"}',
            ' RETE_DIAG trust {"kind":"certMismatch"}',
            'rete_diag trust {"kind":"certMismatch"}',
            'RETE_DIAG trust {"kind":"certMismatch",}',
            'RETE_DIAG trust ["certMismatch"]', "RETE_DIAG trust null",
            'RETE_DIAG {"kind":"certMismatch"}',
        ]
        for raw in malformed:
            with self.subTest(raw=raw):
                self.assert_rejected(replaced("trust", raw))
        for noise in ("", "   ", "test result: ok. 1 passed; 0 failed", "warning: synthetic"):
            with self.subTest(noise=noise):
                self.assert_rejected(VALID_LINES + [noise])
    def test_rejects_duplicate_json_keys(self):
        detail_json = _json(DNS_DETAIL)
        cases = [
            ("trust", '{"kind":"certMismatch","kind":"certMismatch"}'),
            ("trust", '{"kind":"certMismatch","kind":"incompatible"}'),
            ("version", '{"kind":"incompatible","server":11,"server":11,"client":10}'),
            ("version", '{"kind":"incompatible","server":11,"client":10,"client":10}'),
            ("dns", '{"kind":"serverUnreachable","detail":' + detail_json
             + ',"detail":' + detail_json + "}"),
            ("udp", '{"kind":"serverUnreachable","kind":"serverUnreachable","detail":'
             + _json(UDP_DETAIL) + "}"),
        ]
        for cause, payload in cases:
            with self.subTest(cause=cause, payload=payload):
                self.assert_rejected(with_payload(cause, payload))
    def test_rejects_unknown_fields_wrong_types_and_non_objects(self):
        cases = [
            ("trust", '{"kind":"certMismatch","detail":"x"}'), ("trust", "{}"),
            ("trust", '{"kind":"incompatible"}'), ("version", '{"kind":"incompatible","server":11}'),
            ("version", '{"kind":"incompatible","server":11,"client":10,"detail":"x"}'),
            ("version", '{"kind":"incompatible","server":"11","client":10}'),
            ("version", '{"kind":"incompatible","server":11,"client":"10"}'),
            ("version", '{"kind":"incompatible","server":11.0,"client":10}'),
            ("version", '{"kind":"incompatible","server":11,"client":1e1}'),
            ("dns", '{"kind":"serverUnreachable","detail":351}'),
            ("dns", '{"kind":"serverUnreachable","detail":null}'),
            ("dns", '{"kind":"serverUnreachable"}'),
            ("dns", _json({"kind": 351, "detail": DNS_DETAIL})),
            ("udp", '{"kind":"serverUnreachable","detail":["x"]}'),
            ("udp", _json({"kind": "serverUnreachable", "detail": UDP_DETAIL, "extra": True})),
        ]
        for cause, payload in cases:
            with self.subTest(cause=cause, payload=payload):
                self.assert_rejected(with_payload(cause, payload))
    def test_rejects_swapped_samples_wrong_causes_and_details(self):
        swaps = [
            ("dns", PAYLOADS["udp"]), ("udp", PAYLOADS["dns"]),
            ("trust", PAYLOADS["version"]), ("version", PAYLOADS["trust"]),
            ("dns", PAYLOADS["trust"]), ("udp", PAYLOADS["version"]),
            ("trust", PAYLOADS["dns"]), ("version", PAYLOADS["dns"]),
            ("udp", _json({"kind": "serverLost", "detail": UDP_DETAIL})),
            ("dns", _json({"kind": "serverLost", "detail": DNS_DETAIL})),
            ("trust", _unreachable(DNS_DETAIL)),
            ("version", _json({"kind": "peerIncompatible", "peer": 10, "ours": 11})),
        ]
        for cause, payload in swaps:
            with self.subTest(cause=cause, payload=payload):
                self.assert_rejected(with_payload(cause, payload))
        dns_bad = [
            DNS_DETAIL.replace("relay.rete-fixture.invalid:7383", "relay.example:7383"),
            DNS_DETAIL.replace("relay.rete-fixture.invalid:7383",
                               "relay.rete-fixture.invalid:7384"),
            "outer: " + DNS_DETAIL, "중계 DNS 조회 실패",
        ]
        udp_bad = [
            UDP_DETAIL.replace("127.0.0.1:41234", "127.0.0.2:41234"),
            UDP_DETAIL.replace("127.0.0.1:41234", "localhost:41234"),
            UDP_DETAIL.replace("127.0.0.1:41234", "127.0.0.1:port"),
            UDP_DETAIL.replace("127.0.0.1:41234", "127.0.0.1:"),
            UDP_DETAIL.replace("UDP 차단 여부는 확인되지 않았습니다.", "UDP가 차단되었습니다."),
            UDP_DETAIL.replace(" UDP 차단 여부는 확인되지 않았습니다.", ""),
            "outer: " + UDP_DETAIL,
        ]
        for cause, details in (("dns", dns_bad), ("udp", udp_bad)):
            for detail in details:
                with self.subTest(cause=cause, detail=detail):
                    self.assert_rejected(with_payload(cause, _unreachable(detail)))
        for payload in [
            '{"kind":"incompatible","server":10,"client":11}',
            '{"kind":"incompatible","server":11,"client":11}',
            '{"kind":"incompatible","server":10,"client":10}',
            '{"kind":"incompatible","server":12,"client":10}',
            '{"kind":"incompatible","server":11,"client":9}',
        ]:
            with self.subTest(version=payload):
                self.assert_rejected(with_payload("version", payload))
    def test_rejects_abnormal_numbers(self):
        for number in ("NaN", "Infinity", "-Infinity", "1e400"):
            raw = '{"kind":"incompatible","server":%s,"client":10}' % number
            self.assert_rejected(with_payload("version", raw))
            raw = '{"kind":"incompatible","server":11,"client":%s}' % number
            self.assert_rejected(with_payload("version", raw))
    def test_rejects_overlong_lines_without_leaking_raw_text(self):
        marker = "RETE_RAW_351_MARKER"
        long_line = _line("dns", _unreachable(DNS_DETAIL + marker + "x" * 5000))
        self.assertGreater(len(long_line.encode("utf-8")), 4096)
        self.assert_rejected(replaced("dns", long_line), marker=marker)
        bad_field = _line("trust", '{"kind":"certMismatch","' + marker + '":1}')
        self.assert_rejected(replaced("trust", bad_field), marker=marker)

if __name__ == "__main__":
    unittest.main()
