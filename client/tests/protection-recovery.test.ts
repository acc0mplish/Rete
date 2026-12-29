import assert from "node:assert/strict";
import { test } from "node:test";
import { createLocalProtection } from "../src/lib/local-protection.ts";
import { createProtectionSession } from "../src/lib/protection-session.ts";

for (const first of ["pressed", "occupied"] as const) {
  test(`exit decision requires independent cleanup acknowledgements (${first} first)`, () => {
    const adapter = createLocalProtection();
    const session = createProtectionSession(adapter);
    const id = session.request(true)!;
    session.signal(id, "screen", "confirmed");
    session.signal(id, "input", "confirmed");
    assert.equal(session.runSensitiveAction(), true);
    assert.equal(session.acknowledgeRelease(id, first), false);
    session.setExitLockConditions(true, true);
    session.end(true);
    assert.equal(session.acknowledgeRelease(id), false);
    assert.equal(session.acknowledgeRelease(id + 1, first), false);
    assert.equal(session.acknowledgeRelease(id, first), true);
    assert.equal(session.acknowledgeRelease(id, first), false);
    assert.deepEqual(adapter.getResources(), { pressed: first !== "pressed", occupied: first !== "occupied" });
    assert.deepEqual(session.getSnapshot().releaseAcknowledgements, [first]);
    assert.equal(session.getSnapshot().exitLock, "awaitingRelease");
    assert.equal(session.acknowledgeRelease(id, first === "pressed" ? "occupied" : "pressed"), true);
    assert.equal(session.getSnapshot().exitLock, "allowed");
    assert.equal(session.getSnapshot().cleanup, "confirmed");
    assert.deepEqual(adapter.getResources(), { pressed: false, occupied: false });
    session.releaseOnsite();
    assert.equal(session.getSnapshot().exitLock, "blocked");
  });
}

test("expiry retires a partial binding; old responses cannot revive it or unblock a retry", () => {
  const adapter = createLocalProtection();
  const session = createProtectionSession(adapter);
  const old = session.request(true)!;
  session.signal(old, "screen", "confirmed");
  const ticket = session.enqueueSensitiveAction(old)!;
  assert.equal(session.expire(old + 1), false);
  assert.equal(session.expire(old), true);
  assert.equal(session.expire(old), false);
  assert.equal(session.getSnapshot().queuedActions, 0);
  assert.equal(session.request(true), undefined);
  assert.equal(session.acknowledgeRelease(old, "occupied"), true);
  assert.equal(session.signal(old, "input", "confirmed"), false);
  assert.equal(session.acknowledgeRelease(old, "pressed"), true);
  const id = session.request(true)!;
  assert.notEqual(id, old);
  assert.equal(session.expire(old), false);
  assert.equal(session.signal(old, "input", "confirmed"), false);
  assert.equal(session.acknowledgeRelease(old, "occupied"), false);
  session.signal(id, "screen", "confirmed");
  assert.equal(session.runSensitiveAction(), false);
  session.signal(id, "input", "confirmed");
  assert.equal(session.expire(id), false);
  assert.equal(session.deliverSensitiveAction(id, ticket), false);
  assert.equal(session.runSensitiveAction(), true);
});

test("late acquisition after onsite release never reopens the gate and still needs cleanup", () => {
  const adapter = createLocalProtection();
  const session = createProtectionSession(adapter);
  const id = session.request(true)!;
  session.releaseOnsite();
  assert.equal(session.acknowledgeRelease(id, "pressed"), true);
  assert.equal(session.signal(id, "input", "confirmed"), true);
  assert.equal(session.getSnapshot().lateSignal, true);
  assert.equal(session.getSnapshot().canAct, false);
  assert.deepEqual(adapter.getResources(), { pressed: false, occupied: true });
  assert.equal(session.acknowledgeRelease(id, "occupied"), true);
  assert.deepEqual(adapter.getResources(), { pressed: false, occupied: false });
  assert.equal(session.signal(id, "screen", "confirmed"), false);
  assert.equal(session.request(true), undefined);
});
