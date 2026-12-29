import assert from "node:assert/strict";
import { test } from "node:test";
import { RecoveryWindow, RECOVERY_LIMIT_MS } from "../src/lib/recovery-window.ts";

const context = {
  target: "synthetic-device",
  session: "synthetic-session",
  approvalGeneration: 7,
  approved: true,
  enabled: true,
  visible: true,
};
const view = { monitor: "secondary", scale: 1.5, scrollX: 40, scrollY: 80 };

function setup() {
  let now = 0;
  const recovery = new RecoveryWindow(() => now);
  const ticket = recovery.arm(context);
  assert.ok(ticket);
  return { recovery, ticket, at: (time: number) => { now = time; } };
}

test("one explicit attempt restores only detached view settings before the cap", () => {
  const { recovery, ticket, at } = setup();
  const supplied = {
    ...view,
    get pendingInput(): never { throw new Error("read pending input"); },
    get frame(): never { throw new Error("read frame"); },
  };
  recovery.disconnect(ticket, context, supplied);
  supplied.scale = 2;
  at(500);
  recovery.disconnect(ticket, context, supplied);
  assert.deepEqual(recovery.observe(context), { phase: "waiting", elapsedMs: 500 });
  assert.equal(recovery.complete(Symbol(), context, context), null);

  const attempt = recovery.begin(context);
  assert.ok(attempt);
  assert.equal(recovery.begin(context), null);
  at(RECOVERY_LIMIT_MS - 1);
  const result = recovery.complete(attempt, context, context);
  assert.deepEqual(result?.view, view);
  assert.ok(result?.ticket && result.ticket !== ticket);
  assert.equal(recovery.complete(attempt, context, context), null);
  recovery.fail(attempt, context);
  recovery.disconnect(ticket, context, view);
  assert.deepEqual(recovery.observe(context), { phase: "connected" });
});

test("expiry at the exact cap clears the snapshot even with a pending attempt", () => {
  const { recovery, ticket, at } = setup();
  recovery.disconnect(ticket, context, view);
  const attempt = recovery.begin(context);
  assert.ok(attempt);
  at(RECOVERY_LIMIT_MS);
  assert.equal(recovery.complete(attempt, context, context), null);
  assert.deepEqual(recovery.observe(context), { phase: "blocked", reason: "expired" });
  assert.equal(recovery.begin(context), null);
});

for (const [change, reason] of [
  [{ visible: false }, "hidden"],
  [{ approved: false }, "approval"],
  [{ approvalGeneration: 8 }, "approval"],
  [{ target: "another-device" }, "target"],
  [{ session: "another-session" }, "session"],
  [{ enabled: false }, "disabled"],
] as const) {
  test(`observed ${Object.keys(change)[0]} change remains blocked after reversal`, () => {
    const { recovery, ticket } = setup();
    recovery.disconnect(ticket, context, view);
    const attempt = recovery.begin(context);
    assert.ok(attempt);
    assert.deepEqual(recovery.observe({ ...context, ...change }), { phase: "blocked", reason });
    assert.equal(recovery.complete(attempt, context, context), null);
    assert.deepEqual(recovery.observe(context), { phase: "blocked", reason });
  });

  test(`rejects a mismatched reconnect result for ${Object.keys(change)[0]}`, () => {
    const { recovery, ticket } = setup();
    recovery.disconnect(ticket, context, view);
    const attempt = recovery.begin(context);
    assert.ok(attempt);
    assert.equal(recovery.complete(attempt, { ...context, ...change }, context), null);
    assert.deepEqual(recovery.observe(context), { phase: "blocked", reason });
  });
}

test("rejects hidden viewers before disconnect and prior callbacks after new approval", () => {
  const { recovery, ticket } = setup();
  recovery.observe({ ...context, visible: false });
  recovery.disconnect(ticket, context, view);
  assert.equal(recovery.begin(context), null);

  const next = { ...context, approvalGeneration: 8 };
  const renewed = recovery.arm(next);
  assert.ok(renewed);
  recovery.disconnect(renewed, next, view);
  const attempt = recovery.begin(next);
  assert.ok(attempt);
  assert.equal(recovery.complete(attempt, next, { ...next, approved: false }), null);
  assert.deepEqual(recovery.observe(next), { phase: "blocked", reason: "approval" });
});

test("rejects invalid snapshots, backward time and unsuccessful reconnects", () => {
  const { recovery, ticket, at } = setup();
  recovery.disconnect(ticket, context, { ...view, scale: NaN });
  assert.deepEqual(recovery.observe(context), { phase: "blocked", reason: "unavailable" });
  const renewed = recovery.arm(context);
  assert.ok(renewed);
  at(50);
  recovery.disconnect(renewed, context, view);
  at(49);
  assert.deepEqual(recovery.observe(context), { phase: "blocked", reason: "expired" });
  const next = recovery.arm(context);
  assert.ok(next);
  recovery.disconnect(next, context, view);
  const attempt = recovery.begin(context);
  assert.ok(attempt);
  recovery.fail(attempt, context);
  assert.deepEqual(recovery.observe(context), { phase: "blocked", reason: "unavailable" });
  assert.equal(recovery.complete(attempt, context, context), null);
});
