import assert from "node:assert/strict";
import { test } from "node:test";
import {
  overlayPathFrom, overlayPaths, relayPort, symptomFrom, symptoms, type OverlayPath, type Symptom,
} from "../src/lib/private-relay.ts";
import { validServer } from "../src/lib/server-config.ts";

test("증상 허용목록은 정확한 키만 그대로 반환한다", () => {
  const expected = ["unknown", "offline", "signedOut", "dns", "timeout", "trust", "direct", "udpBlocked"] as const satisfies readonly Symptom[];
  assert.deepEqual(symptoms, expected);
  for (const symptom of expected) {
    assert.equal(symptomFrom(symptom), symptom);
  }
  for (const value of ["", "Offline", " offline ", "signedout", "signed-out", "udpblocked", " udpBlocked ", "peerRelay", "derp", "constructor", "__proto__"]) {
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

test("자가 점검은 DNS, 정규 IPv4, 대괄호 IPv6에서 포트 번호만 반환한다", () => {
  const cases: ReadonlyArray<readonly [string, number]> = [
    [" \tRelay-01.example.:443\n", 443],
    ["relay:00001", 1],
    [`${"a".repeat(63)}.example:7383`, 7383],
    ["192.0.2.255:65535", 65535],
    ["[2001:db8::1]:7383", 7383],
    ["[::ffff:192.0.2.1]:443", 443],
  ];
  for (const [address, port] of cases) {
    assert.equal(relayPort(address), port, JSON.stringify(address));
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
  }
});
