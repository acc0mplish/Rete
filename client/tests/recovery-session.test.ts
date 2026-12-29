import assert from "node:assert/strict";
import { test } from "node:test";
import { RecoverySession } from "../src/lib/recovery-session.ts";
import { RECOVERY_LIMIT_MS } from "../src/lib/recovery-window.ts";

const approved = {
  target: "device", session: "connection", approvalGeneration: 1,
  approved: true, enabled: true, visible: true,
};
const view = { monitor: "second", scale: 1.25, scrollX: 12, scrollY: 18 };

function interrupted(context = approved) {
  let time = 0;
  const recovery = new RecoverySession({}, context, () => time);
  recovery.disconnect(view);
  return { recovery, at: (next: number) => { time = next; } };
}

test("no initial approval cannot be upgraded by a later context update", () => {
  const { recovery } = interrupted({ ...approved, approved: false });
  recovery.update(approved);
  recovery.requestRestore();
  assert.deepEqual(recovery.getSnapshot(), { phase: "blocked", reason: "approval" });
  assert.equal(recovery.pendingAttempt, null);
});

test("consent belongs to a single attempt and succeeds just before 15 seconds", () => {
  const { recovery, at } = interrupted();
  assert.equal(recovery.complete(Symbol(), approved), null);
  recovery.requestRestore();
  const attempt = recovery.pendingAttempt;
  assert.ok(attempt);
  recovery.requestRestore();
  assert.equal(recovery.pendingAttempt, attempt);
  at(RECOVERY_LIMIT_MS - 1);
  assert.deepEqual(recovery.complete(attempt, approved), view);
  assert.equal(recovery.complete(attempt, approved), null);
});

test("each recovery owns its next disconnect despite stale completions", () => {
  const { recovery } = interrupted();
  recovery.requestRestore();
  const first = recovery.pendingAttempt;
  assert.ok(first);
  assert.deepEqual(recovery.complete(first, approved), view);
  assert.equal(recovery.complete(first, approved), null);

  const nextView = { ...view, scrollY: 42 };
  recovery.disconnect(nextView);
  assert.equal(recovery.getSnapshot().phase, "waiting");
  recovery.requestRestore();
  const second = recovery.pendingAttempt;
  assert.ok(second);
  assert.notEqual(second, first);
  assert.equal(recovery.complete(first, approved), null);
  assert.equal(recovery.pendingAttempt, second);
  assert.deepEqual(recovery.complete(second, approved), nextView);
  assert.equal(recovery.getSnapshot().phase, "connected");
  assert.equal(recovery.complete(first, approved), null);
  recovery.disconnect(view);
  assert.equal(recovery.getSnapshot().phase, "waiting");
});

test("expiry checks the clock even before an overlay refresh", () => {
  const { recovery, at } = interrupted();
  recovery.requestRestore();
  const attempt = recovery.pendingAttempt;
  assert.ok(attempt);
  at(RECOVERY_LIMIT_MS);
  assert.equal(recovery.complete(attempt, approved), null);
  assert.deepEqual(recovery.getSnapshot(), { phase: "blocked", reason: "expired" });
});

for (const [change, phase] of [
  [{ approved: false }, "revoked"],
  [{ approvalGeneration: 2 }, "revoked"],
  [{ target: "other-device" }, "blocked"],
  [{ session: "other-connection" }, "blocked"],
  [{ visible: false }, "blocked"],
] as const) {
  test(`an observed ${Object.keys(change)[0]} change invalidates pending consent`, () => {
    const { recovery } = interrupted();
    recovery.requestRestore();
    const attempt = recovery.pendingAttempt;
    assert.ok(attempt);
    recovery.update({ ...approved, ...change });
    recovery.update(approved);
    assert.equal(recovery.complete(attempt, approved), null);
    assert.equal(recovery.pendingAttempt, null);
    assert.equal(recovery.getSnapshot().phase, phase);
  });
}

test("a different reported target or a closed overlay cannot restore a view", () => {
  for (const closed of [false, true]) {
    const { recovery } = interrupted();
    recovery.requestRestore();
    const attempt = recovery.pendingAttempt;
    assert.ok(attempt);
    if (closed) recovery.cancel();
    assert.equal(recovery.complete(attempt, closed ? approved : { ...approved, target: "other" }), null);
    assert.deepEqual(recovery.getSnapshot(), { phase: "blocked", reason: closed ? "unavailable" : "target" });
  }
});
