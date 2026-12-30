import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createTerminalAssignment,
  type TerminalAssignment,
  type TerminalAssignmentScope,
} from "../src/lib/terminal-assignment.ts";
import { createTerminalLifecycle } from "../src/lib/terminal-lifecycle.ts";

const binding = { assigneeId: "owner-a", organizationId: "org-a", targetId: "target-a", approvalGeneration: 1 };

function fixture(override: (decision: TerminalAssignment) => TerminalAssignment | null = (decision) => decision) {
  const controller = createTerminalLifecycle(binding);
  const window = controller.start("window-a");
  assert.ok(window);
  let now = 10;
  return {
    controller, window, setTime: (time: number) => { now = time; },
    gate: createTerminalAssignment("session-a", {
      controller, window, binding, terminalToken: "token-a", now: () => now,
      current: (scope: TerminalAssignmentScope) => override({
        scope, binding, ownerId: "owner-a", policyAllows: true, grantAllows: true, expiresAt: 20,
      }),
    }),
  };
}

test("requires the registered scope, current owner, policy and grant", () => {
  const changes: Array<(decision: TerminalAssignment) => TerminalAssignment | null> = [
    () => null,
    () => { throw new Error("provider unavailable"); },
    (d) => ({ ...d, scope: { ...d.scope, sessionId: "session-b" } }),
    (d) => ({ ...d, scope: { ...d.scope, window: { ...d.scope.window } } }),
    (d) => ({ ...d, scope: { ...d.scope, controller: createTerminalLifecycle(binding) } }),
    (d) => ({ ...d, ownerId: "owner-b" }),
    (d) => ({ ...d, policyAllows: false }),
    (d) => ({ ...d, grantAllows: false }),
    (d) => ({ ...d, expiresAt: Infinity }),
    (d) => ({ ...d, binding: { ...binding, approvalGeneration: 2 } }),
    (d) => ({ ...d, binding: { ...binding, organizationId: "org-b" } }),
    (d) => ({ ...d, binding: { ...binding, targetId: "target-b" } }),
  ];
  for (const change of changes) assert.equal(fixture(change).gate.begin(1, 1, 1), false);
});

test("expiry is exclusive and clock rollback stays denied", () => {
  const expired = fixture();
  assert.equal(expired.gate.begin(1, 1, 1), true);
  assert.equal(expired.gate.accept(1, 1, 1, true, "token-a"), true);
  expired.setTime(20);
  assert.equal(expired.gate.active(1, 1, 1), false);
  assert.equal(expired.controller.getSnapshot().endReason, "expired");
  const rollback = fixture();
  assert.equal(rollback.gate.permits(), true);
  rollback.setTime(9);
  assert.equal(rollback.gate.permits(), false);
  rollback.setTime(11);
  assert.equal(rollback.gate.permits(), false);
});

test("old replies, wrong transport and fresh shell replies cannot activate the window", () => {
  const { gate } = fixture();
  assert.equal(gate.matchesToken("token-b"), false);
  assert.equal(gate.begin(1, 1, 1), true);
  gate.reset();
  assert.equal(gate.begin(2, 1, 2), true);
  assert.equal(gate.accept(1, 1, 1, true, "token-a"), false);
  assert.equal(gate.accept(2, 2, 2, true, "token-a"), false);
  assert.equal(gate.accept(2, 1, 1, true, "token-a"), false);
  assert.equal(gate.accept(2, 1, 2, false, "token-a"), false);
  assert.equal(gate.accept(2, 1, 2, true, "token-a"), false);
});

test("a delayed response rechecks the current grant and registered controller revision", () => {
  let grantAllows = true;
  const revoked = fixture((d) => ({ ...d, grantAllows }));
  assert.equal(revoked.gate.begin(1, 1, 1), true);
  grantAllows = false;
  assert.equal(revoked.gate.accept(1, 1, 1, true, "token-a"), false);
  grantAllows = true;
  assert.equal(revoked.gate.accept(1, 1, 1, true, "token-a"), false);
  const changed = fixture();
  assert.equal(changed.gate.begin(1, 1, 1), true);
  assert.equal(changed.controller.assign("owner-b", 2), true);
  assert.equal(changed.gate.accept(1, 1, 1, true, "token-a"), false);
});

test("renewed evidence cannot extend an already checked managed opening", () => {
  let expiresAt = 20;
  const { gate } = fixture((d) => ({ ...d, expiresAt }));
  assert.equal(gate.permits(), true);
  expiresAt = 30;
  assert.equal(gate.begin(1, 1, 1), false);
  expiresAt = 20;
  assert.equal(gate.begin(1, 1, 1), false);
});
