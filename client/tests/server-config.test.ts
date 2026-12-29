import assert from "node:assert/strict";
import { test } from "node:test";
import { hasRelayUrlParts, normalizeFingerprint, validServer } from "../src/lib/server-config.ts";

test("전송 방식이 포함된 주소는 거부하고 UDP 포트 443은 허용한다", () => {
  assert.ok(validServer("relay.example.com:443"));
  assert.ok(!validServer("tcp://relay.example.com:443"));
  assert.ok(!validServer("TCP://relay.example.com:443"));
  assert.ok(!validServer("https://relay.example.com:443"));
});

test("relay addresses accept hostnames and bracketed IPv6 with a valid port", () => {
  assert.ok(validServer("relay.example.com:7383"));
  for (const ok of ["relay.example.com:4433", "127.0.0.1:1", "[2001:db8::1]:65535", "중계.example:4433", " relay:4433 "]) {
    assert.ok(validServer(ok), ok);
  }
  for (const bad of [
    "",
    "relay.example.com",
    ":4433",
    "relay:",
    "relay:0",
    "relay:65536",
    "relay:+443",
    "relay:44a",
    "re lay:4433",
    "2001:db8::1:4433",
    "[2001:db8::1:4433",
  ]) {
    assert.ok(!validServer(bad), bad);
  }
});

test("relay URL component detection does not require a port", () => {
  for (const part of ["/path", "\\path", "@relay", "?query", "#fragment"]) {
    assert.equal(hasRelayUrlParts(`relay${part}`), true, part);
    assert.equal(validServer(`relay${part}:7383`), false, part);
    assert.equal(validServer(`[fe80::1%zone${part}]:7383`), false, part);
  }
  for (const address of ["relay", "중계.example:7383", "127.0.0.1:443", "[fe80::1%en0]:4433"]) {
    assert.equal(hasRelayUrlParts(address), false, address);
  }
});

test("relay brackets enclose a valid IPv6 literal with an optional scope", () => {
  for (const host of ["[::]", "[::ffff:192.0.2.1]", "[fe80::1%en0]"]) {
    assert.ok(validServer(`${host}:7383`), host);
  }
  for (const host of ["[]", "[relay]", "[127.0.0.1]", "[not:ipv6]", "[fe80::1%]", "relay[extra]", "[[::1]]", "[::1]extra", "relay]"]) {
    assert.equal(validServer(`${host}:7383`), false, host);
  }
});

test("fingerprint normalizes to 64 lowercase hex digits and allows blank input", () => {
  const hex = "ab".repeat(32);
  assert.equal(normalizeFingerprint(hex), hex);
  assert.equal(normalizeFingerprint(Array(32).fill("AB").join(":")), hex);
  assert.equal(normalizeFingerprint(` ${hex.slice(0, 32)}\n${hex.slice(32)} `), hex);
  assert.equal(normalizeFingerprint(""), "");
  assert.equal(normalizeFingerprint("  "), "");
  assert.equal(normalizeFingerprint("ab".repeat(31)), null);
  assert.equal(normalizeFingerprint(`sha256: ${hex}`), null);
  assert.equal(normalizeFingerprint("é"), null);
});

test("fingerprint rejects colon-only pins and preserves ASCII whitespace omission", () => {
  for (const input of ["::", ":", ": \t:"]) {
    assert.equal(normalizeFingerprint(input), null, JSON.stringify(input));
  }
  assert.equal(normalizeFingerprint(" \t\r\n"), "");
});
