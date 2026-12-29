import assert from "node:assert/strict";
import { test } from "node:test";
import { enrollmentFingerprint } from "../../src/components/management/enrollmentFingerprint.ts";

const fingerprint = "0123456789abcdef".repeat(4);
const malformedFingerprints = [
  ["uppercase", fingerprint.toUpperCase()],
  ["leading space", " " + fingerprint],
  ["trailing space", fingerprint + " "],
  ["trailing newline", fingerprint + "\n"],
  ["internal space at valid length", fingerprint.slice(0, 31) + " " + fingerprint.slice(32)],
  ["too short", fingerprint.slice(0, -1)],
  ["too long", fingerprint + "0"],
  ["non-hex character", fingerprint.slice(0, -1) + "g"],
] as const;

test("reports an empty fingerprint input", () => {
  assert.equal(enrollmentFingerprint("", fingerprint), "empty");
});

test("rejects malformed fingerprint input", () => {
  for (const [description, input] of malformedFingerprints) {
    assert.equal(enrollmentFingerprint(input, fingerprint), "invalid", description);
  }
});

test("rejects malformed expected fingerprints", () => {
  assert.equal(enrollmentFingerprint(fingerprint, ""), "invalid");
  for (const [description, expected] of malformedFingerprints) {
    assert.equal(enrollmentFingerprint(fingerprint, expected), "invalid", description);
  }
});

test("reports different valid fingerprints", () => {
  assert.equal(enrollmentFingerprint(fingerprint.slice(0, -1) + "0", fingerprint), "different");
});

test("reports matching valid fingerprints", () => {
  assert.equal(enrollmentFingerprint(fingerprint, fingerprint), "match");
});
