import assert from "node:assert/strict";
import { test } from "node:test";
import { createTerminalLifecycle } from "../src/lib/terminal-lifecycle.ts";
import {
  changeAssignee, checkResume, createOwnership, expireOwnership, freezeBinding, hostEndOwnership,
  revokeOwnership, sameBinding, type TerminalBinding,
} from "../src/lib/terminal-ownership.ts";

const base: TerminalBinding = {
  assigneeId: "assignee-a",
  organizationId: "org-a",
  targetId: "target-a",
  approvalGeneration: 1,
};

const binding = (patch: Partial<TerminalBinding> = {}): TerminalBinding => ({ ...base, ...patch });

test("Ownership bindings require non-empty IDs and a positive safe approval generation", () => {
  const ownership = createOwnership(base);
  assert.equal(ownership.status, "active");
  assert.equal(ownership.revision, 1);
  assert.ok(Object.isFrozen(ownership));
  assert.ok(Object.isFrozen(ownership.binding));
  assert.deepEqual(freezeBinding(base), base);
  assert.equal(sameBinding(base, binding()), true);
  assert.equal(sameBinding(base, binding({ targetId: "other" })), false);

  const invalid: TerminalBinding[] = [
    binding({ assigneeId: "" }),
    binding({ assigneeId: "   " }),
    binding({ organizationId: "" }),
    binding({ targetId: "" }),
    binding({ approvalGeneration: 0 }),
    binding({ approvalGeneration: -1 }),
    binding({ approvalGeneration: 1.5 }),
    binding({ approvalGeneration: Number.NaN }),
    binding({ approvalGeneration: Number.POSITIVE_INFINITY }),
  ];
  for (const input of invalid) {
    assert.throws(() => createOwnership(input), RangeError);
  }
});

test("Resume allows only an exact assignee, organization, target, and current generation match", () => {
  const ownership = createOwnership(base);
  assert.deepEqual(checkResume(ownership, binding()), { allowed: true });
  assert.deepEqual(checkResume(ownership, binding({ assigneeId: "other" })), {
    allowed: false, reason: "assigneeMismatch",
  });
  assert.deepEqual(checkResume(ownership, binding({ organizationId: "other" })), {
    allowed: false, reason: "organizationMismatch",
  });
  assert.deepEqual(checkResume(ownership, binding({ targetId: "other" })), {
    allowed: false, reason: "targetMismatch",
  });
  assert.deepEqual(checkResume(ownership, binding({ approvalGeneration: 2 })), {
    allowed: false, reason: "approvalGenerationMismatch",
  });
  assert.deepEqual(checkResume(ownership, binding({ approvalGeneration: 0 })), {
    allowed: false, reason: "approvalGenerationMismatch",
  });
});

test("Assignee change advances the binding and rejects the previous owner or generation", () => {
  const initial = createOwnership(base);
  const changed = changeAssignee(initial, "assignee-b", 2);
  assert.notEqual(changed, initial);
  assert.equal(changed.status, "active");
  assert.equal(changed.revision, 2);
  assert.equal(changed.binding.assigneeId, "assignee-b");
  assert.equal(changed.binding.organizationId, "org-a");
  assert.equal(changed.binding.targetId, "target-a");
  assert.equal(changed.binding.approvalGeneration, 2);
  assert.ok(Object.isFrozen(changed.binding));

  const next = binding({ assigneeId: "assignee-b", approvalGeneration: 2 });
  assert.deepEqual(checkResume(changed, next), { allowed: true });
  assert.deepEqual(checkResume(changed, binding()), { allowed: false, reason: "assigneeMismatch" });
  assert.deepEqual(checkResume(changed, binding({ assigneeId: "assignee-b" })), {
    allowed: false, reason: "approvalGenerationMismatch",
  });
  assert.equal(changeAssignee(changed, "assignee-b", 2), changed);
  assert.throws(() => changeAssignee(changed, "assignee-c", 1), RangeError);
  assert.throws(() => changeAssignee(changed, "", 3), RangeError);
  assert.throws(() => changeAssignee(changed, "assignee-c", 0), RangeError);
});

test("Expiry, revocation, and host termination are terminal and keep the first reason", () => {
  for (const [transition, status] of [
    [expireOwnership, "expired"],
    [revokeOwnership, "revoked"],
    [hostEndOwnership, "hostEnded"],
  ] as const) {
    const active = createOwnership(base);
    const ended = transition(active);
    assert.equal(ended.status, status);
    assert.equal(ended.revision, 2);
    assert.equal(transition(ended), ended);
    assert.deepEqual(checkResume(ended, binding()), { allowed: false, reason: status });
    assert.deepEqual(checkResume(ended, binding({ assigneeId: "other" })), {
      allowed: false, reason: status,
    });
    assert.equal(changeAssignee(ended, "assignee-b", 2), ended);
  }
});

test("Independent lifecycles reject matching window metadata and foreign resume replies", () => {
  const other = binding({ organizationId: "org-b", assigneeId: "assignee-b" });
  const a = createTerminalLifecycle(base);
  const b = createTerminalLifecycle(other);
  const first = a.start("shared");
  const second = b.start("shared");
  if (!first || !second) assert.fail("both windows must start");
  assert.deepEqual(first, second);
  for (const foreign of [first, { ...second }]) {
    assert.equal(b.input(foreign), false);
    assert.equal(b.output(foreign), false);
    assert.equal(b.disconnect(foreign), false);
    assert.equal(b.terminate(foreign), false);
  }
  assert.equal(a.disconnect(first), true);
  assert.equal(b.disconnect(second), true);
  const left = a.requestResume("shared", base);
  const right = b.requestResume("shared", other);
  if (!left.ok || !right.ok) assert.fail("both resumes must be pending");
  const pending = b.getSnapshot();
  const reply = a.receiveResume(left.attemptId, true);
  if (!reply.accepted || !reply.resumed) assert.fail("first resume failed");
  for (const granted of [true, false]) {
    assert.deepEqual(b.receiveResume(left.attemptId, granted), { accepted: false, reason: "stale" });
    assert.equal(b.getSnapshot(), pending);
  }
  const own = b.receiveResume(right.attemptId, true);
  if (!own.accepted || !own.resumed) assert.fail("second resume failed");
  assert.deepEqual(reply.window, own.window);
  assert.equal(b.input(reply.window), false);
  assert.equal(b.output(reply.window), false);
  assert.equal(b.input(second), false);
  assert.equal(b.input(own.window), true);
});
