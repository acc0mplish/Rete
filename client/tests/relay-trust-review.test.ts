import assert from "node:assert/strict";
import { test } from "node:test";
import { relayReview } from "../src/lib/relay-trust-review.ts";

const original = "relay.example.ts.net:443";
const changed = "relay.example.ts.net:8443";
const pin = "ab".repeat(32);
const otherPin = "cd".repeat(32);

test("새 서버, 기존 신뢰 없음, 잘못된 지문은 검토가 필요 없다", () => {
  const pinned = { fingerprint: pin };
  assert.equal(relayReview("", undefined, original, pin), null);
  assert.equal(relayReview(original, undefined, changed, pin), null);
  for (const remembered of [undefined, null, ""]) {
    assert.equal(relayReview(original, { fingerprint: "", remembered }, changed, pin), null);
  }
  assert.equal(relayReview(original, pinned, changed, null), null);
});

test("기존 신뢰가 있으면 호스트 대소문자, 포트, IPv4와 IPv6 변경을 검토한다", () => {
  for (const server of ["Relay.example.ts.net:443", changed, "100.64.0.1:443", "[fd7a:115c:a1e0::1]:443"]) {
    assert.equal(relayReview(original, { fingerprint: pin }, server, pin), "address");
    assert.equal(relayReview(original, { fingerprint: "", remembered: pin }, server, ""), "address");
  }
});

test("고정 해제와 교체는 주소 변경보다 우선하며 고정값은 기억값보다 우선한다", () => {
  const previous = { fingerprint: pin, remembered: otherPin };
  assert.equal(relayReview(original, previous, original, pin), null);
  assert.equal(relayReview(original, previous, changed, pin), "address");
  for (const server of [original, changed]) {
    assert.equal(relayReview(original, previous, server, ""), "unpin");
    assert.equal(relayReview(original, previous, server, otherPin), "replace");
  }
});

test("고정값이 없으면 새 고정을 기억값과 비교한다", () => {
  const previous = { fingerprint: "", remembered: pin };
  assert.equal(relayReview(original, previous, original, ""), null);
  assert.equal(relayReview(original, previous, original, pin), null);
  assert.equal(relayReview(original, previous, changed, pin), "address");
  assert.equal(relayReview(original, previous, original, otherPin), "replace");
  assert.equal(relayReview(original, previous, changed, otherPin), "replace");
});
