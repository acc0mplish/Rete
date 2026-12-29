import assert from "node:assert/strict";
import { test } from "node:test";
import { unattendedBlockers, type UnattendedEvidence } from "../src/lib/unattended-readiness.ts";

const verified: UnattendedEvidence = {
  permission: "allowed", report: "fresh", platform: "supported", installation: "supported",
  session: "active", lock: "unlocked", policy: "allow", approval: "approved",
};

test("requires affirmative evidence for every unattended support check", () => {
  assert.deepEqual(unattendedBlockers(verified), []);
  assert.deepEqual(unattendedBlockers({ ...verified, approval: "not-required" }), []);
  for (const field of Object.keys(verified) as (keyof UnattendedEvidence)[]) {
    assert.deepEqual(unattendedBlockers({ ...verified, [field]: "unknown" }), [field], field);
  }
});

test("reports each unresolved condition together", () => {
  assert.deepEqual(unattendedBlockers({
    ...verified, permission: "denied", report: "stale", session: "signed-out",
    lock: "locked", policy: "deny", approval: "required",
  }), ["permission", "report", "session", "lock", "policy", "approval"]);
});

test("missing evidence is unresolved", () => {
  assert.deepEqual(unattendedBlockers(undefined), Object.keys(verified));
  const { lock: _lock, ...withoutLock } = verified;
  assert.deepEqual(unattendedBlockers(withoutLock), ["lock"]);
});
