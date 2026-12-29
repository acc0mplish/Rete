import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeFingerprint, validServer } from "../src/lib/server-config.ts";

test("전송 방식이 포함된 주소는 거부하고 UDP 포트 443은 허용한다", () => {
  assert.ok(validServer("relay.example.com:443"));
  assert.ok(!validServer("tcp://relay.example.com:443"));
  assert.ok(!validServer("TCP://relay.example.com:443"));
  assert.ok(!validServer("https://relay.example.com:443"));
});

test("服务器地址：和 Rust 的 config::check_server 相同的规则", () => {
  // 与 client/src-tauri/src/config.rs 的 server_address_rules 相同
  assert.ok(validServer("relay.example.com:7383"));
  for (const ok of ["relay.example.com:4433", "127.0.0.1:1", "[2001:db8::1]:65535", "中转.example:4433", " relay:4433 "]) {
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

test("证书指纹：整理成 64 位小写十六进制，空的是不固定", () => {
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
