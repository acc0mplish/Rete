import assert from "node:assert/strict";
import { test } from "node:test";
import { createTerminalLifecycle, type TerminalWindow } from "../src/lib/terminal-lifecycle.ts";
import type { TerminalBinding } from "../src/lib/terminal-ownership.ts";

const base: TerminalBinding = {
  assigneeId: "assignee-a",
  organizationId: "org-a",
  targetId: "target-a",
  approvalGeneration: 1,
};
const binding = (patch: Partial<TerminalBinding> = {}): TerminalBinding => ({ ...base, ...patch });

function started(patch: Partial<TerminalBinding> = {}) {
  const controller = createTerminalLifecycle(binding(patch));
  const token = controller.start("window-1");
  assert.ok(token);
  if (!token) throw new Error("window did not start");
  return { controller, token };
}

function kinds(controller: ReturnType<typeof createTerminalLifecycle>) {
  return controller.getSnapshot().summaries.map((entry) => entry.kind);
}

function request(c: ReturnType<typeof createTerminalLifecycle>, windowId: string,
  patch: Partial<TerminalBinding> = {}): symbol {
  const result = c.requestResume(windowId, binding(patch));
  if (!result.ok) assert.fail(`resume request failed: ${result.reason}`);
  return result.attemptId;
}

function resumed(c: ReturnType<typeof createTerminalLifecycle>, attemptId: symbol): TerminalWindow {
  const result = c.receiveResume(attemptId, true);
  if (!result.accepted || !result.resumed) assert.fail("resume was not accepted");
  return result.window;
}

test("Disconnect stays resumable while termination ends the session and blocks stale input", () => {
  const { controller: c, token } = started();
  assert.equal(c.getSnapshot().phase, "active");
  assert.deepEqual(kinds(c), ["approved", "started"]);
  const firstStart = c.getSnapshot().summaries[1];
  assert.equal(firstStart.kind === "started" && firstStart.resumed, false);
  assert.equal(c.input(token, "echo alpha"), true);
  assert.equal(c.input({ id: "window-1", epoch: 99 }, "echo stale"), false);
  assert.equal(c.disconnect({ id: "window-1", epoch: 99 }), false);
  assert.equal(c.disconnect(token), true);
  assert.equal(c.getSnapshot().phase, "disconnected");
  assert.deepEqual(kinds(c), ["approved", "started"]);
  assert.equal(c.input(token, "after disconnect"), false);
  const attemptId = request(c, "window-2");
  assert.equal(c.getSnapshot().phase, "resuming");
  const resumedToken = resumed(c, attemptId);
  assert.notEqual(resumedToken.epoch, token.epoch);
  assert.equal(c.input(token, "old window input"), false);
  assert.equal(c.input(resumedToken, "new window input"), true);
  assert.equal(c.output(token, "old output"), false);
  assert.equal(c.output(resumedToken, "new output"), true);
  assert.deepEqual(kinds(c), ["approved", "started", "started"]);
  const resumedStart = c.getSnapshot().summaries[2];
  assert.equal(resumedStart.kind === "started" && resumedStart.resumed, true);
  assert.equal(c.terminate(token), false);
  assert.equal(c.terminate(resumedToken), true);
  assert.equal(c.getSnapshot().phase, "terminated");
  assert.equal(c.getSnapshot().endReason, "terminated");
  assert.equal(c.terminate(resumedToken), false);
  assert.equal(c.assign("assignee-z", 9), false);
  assert.equal(c.input(resumedToken, "late"), false);
  assert.deepEqual(kinds(c), ["approved", "started", "started", "ended"]);
  assert.deepEqual(c.requestResume("window-3", base), { ok: false, reason: "notDisconnected" });
});

test("Resume requires assignee, organization, target, and current approval generation", () => {
  const { controller: c, token } = started();
  assert.deepEqual(c.requestResume("window", base), { ok: false, reason: "notDisconnected" });
  assert.equal(c.disconnect(token), true);
  for (const [patch, reason] of [
    [{ assigneeId: "other" }, "assigneeMismatch"],
    [{ organizationId: "other" }, "organizationMismatch"],
    [{ targetId: "other" }, "targetMismatch"],
    [{ approvalGeneration: 2 }, "approvalGenerationMismatch"],
  ] as const) {
    assert.deepEqual(c.requestResume("window", binding(patch)), { ok: false, reason });
  }
  assert.deepEqual(c.requestResume("   ", base), { ok: false, reason: "invalidWindow" });
  assert.equal(c.getSnapshot().phase, "disconnected");
  assert.equal(c.getSnapshot().pendingResume, false);
  const attemptId = request(c, "window", {});
  assert.deepEqual(c.receiveResume(attemptId, false), { accepted: true, resumed: false });
  assert.equal(c.getSnapshot().phase, "disconnected");
  assert.equal(c.getSnapshot().pendingResume, false);
  assert.deepEqual(kinds(c), ["approved", "started"]);
});

test("Late, duplicate, and superseded resume responses are ignored", () => {
  const { controller: c, token } = started();
  assert.equal(c.disconnect(token), true);
  const first = request(c, "window-a");
  const second = request(c, "window-b");
  assert.deepEqual(c.receiveResume(first, true), { accepted: false, reason: "stale" });
  assert.equal(c.getSnapshot().phase, "resuming");
  const window = resumed(c, second);
  const accepted = c.getSnapshot();
  assert.deepEqual(kinds(c), ["approved", "started", "started"]);
  assert.deepEqual(c.receiveResume(second, true), { accepted: false, reason: "stale" });
  assert.equal(c.getSnapshot(), accepted);
  assert.equal(c.disconnect(window), true);
  assert.deepEqual(c.receiveResume(second, false), { accepted: false, reason: "stale" });
});

test("Assignee change blocks old windows, pending responses, and mismatched resumes", () => {
  const { controller: c, token } = started();
  assert.equal(c.disconnect(token), true);
  const pending = request(c, "window-old");
  assert.equal(c.assign("assignee-b", 2), true);
  const changed = c.getSnapshot();
  assert.equal(changed.phase, "disconnected");
  assert.equal(changed.pendingResume, false);
  assert.equal(changed.ownership.binding.assigneeId, "assignee-b");
  assert.equal(changed.ownership.binding.approvalGeneration, 2);
  assert.deepEqual(c.receiveResume(pending, true), { accepted: false, reason: "stale" });
  assert.equal(c.getSnapshot(), changed);
  assert.equal(c.input(token, "old window"), false);
  assert.deepEqual(c.requestResume("window-new", base), { ok: false, reason: "assigneeMismatch" });
  const next = { assigneeId: "assignee-b", approvalGeneration: 2 };
  const attemptId = request(c, "window-new", next);
  const window = resumed(c, attemptId);
  assert.equal(c.input(window, "new owner"), true);
  assert.equal(c.getSnapshot().phase, "active");
  assert.deepEqual(kinds(c), ["approved", "started", "approved", "started"]);
  assert.equal(c.assign("assignee-b", 2), false);
  assert.equal(c.assign("assignee-c", 3), true);
  assert.equal(c.getSnapshot().phase, "disconnected");
  assert.equal(c.input(window, "previous window"), false);
  assert.equal(c.disconnect(window), false);
  assert.equal(c.terminate(window), false);
  assert.deepEqual(kinds(c), ["approved", "started", "approved", "started", "approved"]);
  assert.throws(() => c.assign("assignee-d", 2), RangeError);
});

test("Expiry, revocation, and host termination end the session and block late responses", () => {
  for (const [method, reason] of [["expire", "expired"], ["revoke", "revoked"], ["hostEnd", "hostEnded"]] as const) {
    const { controller: c, token } = started();
    assert.equal(c.disconnect(token), true);
    const pending = request(c, "window");
    assert.equal(c[method](), true);
    const ended = c.getSnapshot();
    assert.equal(ended.phase, "terminated");
    assert.equal(ended.endReason, reason);
    assert.equal(ended.pendingResume, false);
    assert.equal(ended.ownership.status, reason);
    assert.deepEqual(c.receiveResume(pending, true), { accepted: false, reason: "stale" });
    assert.equal(c.getSnapshot(), ended);
    assert.equal(c.input(token, "late input"), false);
    assert.equal(c.output(token, "late output"), false);
    assert.deepEqual(c.requestResume("window", base), { ok: false, reason });
    assert.equal(c[method](), false);
    assert.equal(c.terminate(), false);
    assert.deepEqual(kinds(c), ["approved", "started", "ended"]);
  }
});

test("Only approval, start, and end summaries remain; command and output data are not processed", () => {
  const { controller: c, token } = started();
  const before = c.getSnapshot();
  const payload = "rm -rf / && output secret";
  assert.equal(c.input(token, payload), true);
  assert.equal(c.output(token, payload), true);
  assert.equal(c.getSnapshot(), before);
  assert.equal(JSON.stringify(c.getSnapshot().summaries).includes("secret"), false);
  assert.ok(Object.isFrozen(c.getSnapshot().summaries));
  assert.ok(Object.isFrozen(c.getSnapshot().summaries[0]));
  assert.equal(c.disconnect(token), true);
  const window = resumed(c, request(c, "window"));
  assert.equal(c.terminate(window), true);
  assert.deepEqual(kinds(c), ["approved", "started", "started", "ended"]);
  for (const entry of c.getSnapshot().summaries) assert.ok(["approved", "started", "ended"].includes(entry.kind), entry.kind);
});

test("Snapshots are stable between changes and subscriber failures are isolated", () => {
  const c = createTerminalLifecycle(base);
  const first = c.getSnapshot();
  assert.equal(c.getSnapshot(), first);
  let calls = 0;
  const unsubscribe = c.subscribe(() => {
    calls++;
    throw new Error("listener failure");
  });
  const token = c.start("window");
  if (!token) throw new Error("window did not start");
  assert.equal(calls, 1);
  assert.notEqual(c.getSnapshot(), first);
  assert.equal(c.disconnect(token), true);
  assert.equal(calls, 2);
  unsubscribe();
  assert.equal(c.requestResume("window", base).ok, true);
  assert.equal(calls, 2);
});
