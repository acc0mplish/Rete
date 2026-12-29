import assert from "node:assert/strict";
import { test } from "node:test";
import {
  overlayPathFrom, overlayPaths, relayAddressKind, relayPort, symptomFrom, symptoms, type OverlayPath, type Symptom,
} from "../src/lib/private-relay.ts";
import * as privateRelay from "../src/lib/private-relay.ts";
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

test("저장 검증과 자가 점검은 URL 구성 요소와 잘못된 대괄호 호스트를 거부한다", () => {
  for (const address of [
    "user@relay.example:443",
    "relay.example/path:443",
    "relay.example\\path:443",
    "relay.example?mode=test:443",
    "relay.example#fragment:443",
    "[]:443",
    "[relay.example]:443",
    "[2001:db8:::1]:443",
    "[::ffff:192.0.2.256]:443",
    "[::1]/path]:443",
  ]) {
    assert.equal(validServer(address), false, address);
    assert.equal(relayPort(address), null, address);
    assert.equal(relayAddressKind(address), null, address);
  }
});

test("자가 점검은 저장 검증이 허용하는 주소에도 별도 호스트 제한을 적용한다", () => {
  for (const address of [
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
    "[fe80::1%25test]:443",
  ]) {
    assert.equal(validServer(address), true, address);
    assert.equal(relayPort(address), null, address);
    assert.equal(relayAddressKind(address), null, address);
  }
});

test("수동 중계 주소 대조는 주소 원문 없이 호스트와 UDP 포트 차이만 반환한다", () => {
  const compareRelayAddress: unknown = Reflect.get(privateRelay, "compareRelayAddress");
  assert.ok(typeof compareRelayAddress === "function", "compareRelayAddress 내보내기");

  const cases = [
    ["동일 IPv4", "192.0.2.1:7383", "192.0.2.1:7383", "same"],
    ["다른 IPv4", "192.0.2.1:7383", "192.0.2.2:7383", "host"],
    ["IPv6 축약과 대소문자", "[2001:0DB8:0:0:0:0:0:1]:7383", "[2001:db8::1]:7383", "same"],
    ["IPv4 매핑 IPv6", "[::ffff:192.0.2.1]:7383", "[::ffff:c000:201]:7383", "same"],
    ["DNS 대소문자", "Relay.Example.:7383", "relay.example.:7383", "same"],
    ["DNS 끝점 보존", "relay.example.:7383", "relay.example:7383", "host"],
    ["사용자 지정 포트의 선행 0", "relay.example:00443", "relay.example:443", "same"],
    ["UDP 포트 경계값 차이", "[::1]:1", "[::1]:65535", "port"],
    ["호스트와 포트 모두 다름", "relay.example:443", "other.example:7383", "both"],
  ] as const;
  for (const [label, saved, entered, expected] of cases) {
    assert.equal(compareRelayAddress(saved, entered), expected, label);
  }

  const valid = "relay.example:7383";
  const invalidCases = [
    ["빈 값", ""],
    ["공백만", " \t"],
    ["앞뒤 공백", " relay.example:7383 "],
    ["포트 앞 공백", "relay.example: 7383"],
    ["양수 부호", "relay.example:+7383"],
    ["음수 부호", "relay.example:-7383"],
    ["포트 0", "relay.example:0"],
    ["포트 범위 초과", "relay.example:65536"],
    ["포트 누락", "relay.example"],
    ["IPv4 옥텟 선행 0", "192.0.02.1:7383"],
    ["IPv4 축약", "192.0.2:7383"],
    ["IPv6 대괄호 누락", "2001:db8::1:7383"],
    ["잘못된 IPv6", "[2001:db8:::1]:7383"],
    ["URL 입력", "https://relay.example:7383"],
  ] as const;
  for (const [label, invalid] of invalidCases) {
    assert.equal(compareRelayAddress(valid, invalid), "invalid", `입력 주소 · ${label}`);
    assert.equal(compareRelayAddress(invalid, valid), "invalid", `저장 주소 · ${label}`);
  }
  assert.equal(compareRelayAddress("", ""), "invalid", "두 주소 모두 빈 값");
});

test("Tailscale 주소 초안은 호스트와 UDP 포트를 검증해 조합한다", () => {
  const tailDraftAddress: unknown = Reflect.get(privateRelay, "tailDraftAddress");
  assert.ok(typeof tailDraftAddress === "function", "tailDraftAddress 내보내기");

  const validCases = [
    ["device-01", "7383", "device-01:7383"],
    ["device-01.example.ts.net", "443", "device-01.example.ts.net:443"],
    ["device-01.example.ts.net.", "443", "device-01.example.ts.net.:443"],
    ["192.0.2.1", "1", "192.0.2.1:1"],
    ["2001:db8::1", "65535", "[2001:db8::1]:65535"],
    ["[2001:db8::1]", "7383", "[2001:db8::1]:7383"],
  ] as const;
  for (const [host, port, expected] of validCases) {
    assert.equal(tailDraftAddress(host, port), expected, JSON.stringify([host, port]));
  }

  const invalidCases = [
    ["", "7383"],
    [" relay.example", "7383"],
    ["relay.example\t", "7383"],
    ["relay example", "7383"],
    ["relay.example", " 7383"],
    ["relay.example", "7383\n"],
    ["https://relay.example", "7383"],
    ["relay.example/path", "7383"],
    ["user@relay.example", "7383"],
    ["192.0.2", "7383"],
    ["192.0.02.1", "7383"],
    ["relay.example:443", "7383"],
    ["192.0.2.1:443", "7383"],
    ["[2001:db8::1]:443", "7383"],
    ["2001:db8:::1", "7383"],
    ["relay.example", ""],
    ["relay.example", "0"],
    ["relay.example", "65536"],
    ["relay.example", "07383"],
    ["relay.example", "+7383"],
    ["relay.example", "7383.0"],
    ["relay.example", "443:7383"],
  ] as const;
  for (const [host, port] of invalidCases) {
    assert.equal(tailDraftAddress(host, port), null, JSON.stringify([host, port]));
  }
});
