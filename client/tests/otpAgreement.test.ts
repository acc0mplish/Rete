import assert from "node:assert/strict";
import { test } from "node:test";
import { otpAgreement } from "../src/lib/otpAgreement.ts";

test("matching OTP policies require a valid app-lock limit", () => {
  for (const policy of ["deny", "allow"]) {
    for (const idleMs of [1_000, 300_000, 86_400_000]) {
      assert.equal(otpAgreement(policy, policy, idleMs), true);
    }
  }
});

test("OTP is off when the frontend policy is null and the native policy is absent", () => {
  assert.equal(otpAgreement(null, undefined, null), true);
  assert.equal(otpAgreement(null, undefined, 300_000), true);
  assert.equal(otpAgreement(undefined, undefined, null), false);
  assert.equal(otpAgreement(null, null, null), false);
});

test("different or one-sided OTP policies disagree even with a valid app-lock limit", () => {
  for (const policy of ["deny", "allow"]) {
    assert.equal(otpAgreement(null, policy, 300_000), false);
    assert.equal(otpAgreement(policy, undefined, 300_000), false);
  }
  assert.equal(otpAgreement("deny", "allow", 300_000), false);
  assert.equal(otpAgreement("allow", "deny", 300_000), false);
});

test("malformed OTP policies are rejected without coercion", () => {
  for (const malformed of ["", "DENY", " deny", "allow ", false, 1, ["deny"], { policy: "deny" }]) {
    assert.equal(otpAgreement(malformed, malformed, 300_000), false);
    assert.equal(otpAgreement(malformed, "deny", 300_000), false);
    assert.equal(otpAgreement("deny", malformed, 300_000), false);
    assert.equal(otpAgreement(null, malformed, null), false);
  }
});

test("active OTP rejects absent, out-of-range, and non-whole-second lock limits", () => {
  for (const idleMs of [null, 0, -1_000, 999, 1_001, 1_000.5, 86_400_001, NaN, Infinity]) {
    assert.equal(otpAgreement("deny", "deny", idleMs), false, String(idleMs));
  }
});
