import assert from "node:assert/strict";
import { test } from "node:test";
import {
  overlayPathFrom, overlayPaths, relayAddressKind, relayPort, symptomFrom, symptoms, type OverlayPath, type Symptom,
} from "../src/lib/private-relay.ts";
import { validServer } from "../src/lib/server-config.ts";

test("증상 허용목록은 정확한 키만 그대로 반환한다", () => {
  const expected = [
    "unknown", "offline", "signedOut", "dns", "timeout", "trust", "direct", "udpBlocked",
    "management", "relayAuth", "version", "policy",
  ] as const satisfies readonly Symptom[];
  assert.deepEqual(symptoms, expected);
  for (const symptom of expected) {
    assert.equal(symptomFrom(symptom), symptom);
  }
  for (const value of ["", "Offline", " offline ", "signedout", "signed-out", "udpblocked", " udpBlocked ", "peerRelay", "derp", "constructor", "__proto__"]) {
    assert.equal(symptomFrom(value), "unknown", JSON.stringify(value));
  }
  for (const value of ["Management", " management ", "relayauth", "relay-auth", "Version", " policy "]) {
    assert.equal(symptomFrom(value), "unknown", JSON.stringify(value));
  }
});

test("Tailscale 경로 허용목록은 정확한 키만 그대로 반환한다", () => {
  const expected = ["unknown", "direct", "peerRelay", "derp"] as const satisfies readonly OverlayPath[];
  assert.deepEqual(overlayPaths, expected);
  for (const path of expected) {
    assert.equal(overlayPathFrom(path), path);
  }
  for (const value of ["", "Direct", " peerRelay ", "peer-relay", "DERP", "timeout", "udpBlocked", "constructor", "__proto__"]) {
    assert.equal(overlayPathFrom(value), "unknown", JSON.stringify(value));
  }
});

test("자가 점검은 DNS, 정규 IPv4, 대괄호 IPv6의 포트와 주소 유형을 구분한다", () => {
  const cases = [
    [" \tRelay-01.example.:443\n", 443, "name"],
    ["relay:00001", 1, "name"],
    [`${"a".repeat(63)}.example:7383`, 7383, "name"],
    [" 192.0.2.255:65535 ", 65535, "ipv4"],
    ["\t[2001:DB8::1]:7383\n", 7383, "ipv6"],
    ["[::ffff:192.0.2.1]:443", 443, "ipv6"],
  ] as const;
  for (const [address, port, kind] of cases) {
    assert.equal(relayPort(address), port, JSON.stringify(address));
    assert.equal(relayAddressKind(address), kind, JSON.stringify(address));
  }
});

test("자가 점검은 저장 주소의 포트와 기본 형식 경계를 지킨다", () => {
  for (const address of [
    "",
    "relay.example",
    ":443",
    "relay.example:",
    "relay.example:0",
    "relay.example:65536",
    "relay.example:+443",
    "relay.example:443.0",
    "relay.example:４４３",
    "relay example:443",
    "https://relay.example:443",
    "2001:db8::1:443",
  ]) {
    assert.equal(relayPort(address), null, JSON.stringify(address));
    assert.equal(relayAddressKind(address), null, JSON.stringify(address));
  }
});

test("자가 점검은 저장 검증이 허용하는 주소에도 별도 호스트 제한을 적용한다", () => {
  for (const address of [
    "user@relay.example:443",
    "relay.example/path:443",
    "relay.example\\path:443",
    "relay.example?mode=test:443",
    "relay.example#fragment:443",
    "%72elay.example:443",
    "중계.example:443",
    "-relay.example:443",
    "relay-.example:443",
    "relay_name.example:443",
    "relay..example:443",
    "relay.example..:443",
    `${"a".repeat(64)}.example:443`,
    "192.0.2.256:443",
    "192.0.02.1:443",
    "192.0.2:443",
    "[]:443",
    "[relay.example]:443",
    "[2001:db8:::1]:443",
    "[::ffff:192.0.2.256]:443",
    "[fe80::1%25test]:443",
    "[::1]/path]:443",
  ]) {
    assert.equal(validServer(address), true, address);
    assert.equal(relayPort(address), null, address);
    assert.equal(relayAddressKind(address), null, address);
  }
});
