import assert from "node:assert/strict";
import test from "node:test";
import { readGuestReceipt } from "../src/lib/guest-actions.ts";

test("only a coherent basic indicator receipt renders as allowed", () => {
  const approved = { action: "basic-indicator", decision: "allow", reason: "approved" };
  assert.deepEqual(readGuestReceipt(approved), approved);
  for (const action of ["device", "file", "shell", "unknown"]) {
    assert.equal(readGuestReceipt({ ...approved, action }), undefined);
  }
  assert.equal(readGuestReceipt({ ...approved, reason: "approval-required" }), undefined);
  assert.equal(readGuestReceipt({ ...approved, decision: "deny" }), undefined);
});

test("deny receipts retain only the supported fields and action-specific reason", () => {
  const denied = { action: "shell", decision: "deny", reason: "outside-web-grade" };
  assert.deepEqual(readGuestReceipt({ ...denied, extra: true }), denied);
  assert.equal(readGuestReceipt({ ...denied, action: "basic-indicator" }), undefined);
  assert.equal(readGuestReceipt({ ...denied, reason: "approval-required" }), undefined);
  assert.equal(readGuestReceipt({ ...denied, reason: "unknown-action" }), undefined);
  assert.deepEqual(readGuestReceipt({ ...denied, reason: "binding-stale" }),
    { ...denied, reason: "binding-stale" });
});
