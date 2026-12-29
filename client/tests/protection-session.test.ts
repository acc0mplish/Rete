import assert from "node:assert/strict";
import { test } from "node:test";
import { createLocalProtection } from "../src/lib/local-protection.ts";
import { createProtectionSession } from "../src/lib/protection-session.ts";

test("explicit approval starts a request, and both responses must confirm", () => {
  const session = createProtectionSession();
  assert.equal(session.request(false), undefined);
  assert.equal(session.getSnapshot().phase, "idle");
  const id = session.request(true)!;
  assert.equal(session.getSnapshot().phase, "pending");
  assert.equal(session.request(true), undefined);
  assert.equal(session.signal(id, "screen", "confirmed"), true);
  assert.equal(session.getSnapshot().canAct, false);
  assert.equal(session.runSensitiveAction(), false);
  assert.equal(session.signal(id, "input", "confirmed"), true);
  assert.equal(session.getSnapshot().phase, "confirmed");
  assert.equal(session.runSensitiveAction(), true);
});

for (const reason of ["unsupported", "denied"] as const) {
  test(`${reason} closes the gate and clears a partial acquisition`, () => {
    const adapter = createLocalProtection();
    const session = createProtectionSession(adapter);
    const id = session.request(true)!;
    session.signal(id, "input", "confirmed");
    session.signal(id, "screen", reason);
    assert.equal(session.getSnapshot().phase, reason);
    assert.equal(session.getSnapshot().cleanup, "pending");
    assert.equal(session.runSensitiveAction(), false);
    assert.equal(session.request(true), undefined);
    assert.equal(session.acknowledgeRelease(id, "occupied"), true);
    assert.equal(adapter.getResources().occupied, false);
    assert.equal(session.getSnapshot().cleanup, "pending");
    assert.equal(session.request(true), undefined);
    assert.equal(session.acknowledgeRelease(id, "pressed"), true);
    assert.equal(session.getSnapshot().cleanup, "confirmed");
    assert.notEqual(session.request(true), id);
  });
}

for (const [phase, invalidate] of [
  ["onsite", "releaseOnsite"], ["revoked", "revoke"], ["disconnected", "end"],
] as const) {
  test(`${phase} rejects sensitive action and tracks late acquisition until release`, () => {
    const adapter = createLocalProtection();
    const session = createProtectionSession(adapter);
    const id = session.request(true)!;
    session.signal(id, "screen", "confirmed");
    session[invalidate]();
    assert.equal(session.getSnapshot().phase, phase);
    assert.equal(session.getSnapshot().canRequest, false);
    assert.equal(session.acknowledgeRelease(id, "pressed"), true);
    assert.equal(session.getSnapshot().cleanup, "pending");
    assert.equal(session.signal(id, "input", "confirmed"), true);
    assert.equal(session.getSnapshot().lateSignal, true);
    assert.equal(session.getSnapshot().phase, phase);
    assert.equal(session.runSensitiveAction(), false);
    assert.equal(adapter.getResources().occupied, true);
    assert.equal(session.acknowledgeRelease(id + 1, "occupied"), false);
    assert.equal(session.acknowledgeRelease(id), false);
    assert.equal(session.getSnapshot().cleanup, "pending");
    assert.equal(session.acknowledgeRelease(id, "occupied"), true);
    assert.equal(session.getSnapshot().cleanup, "confirmed");
    assert.deepEqual(adapter.getResources(), { pressed: false, occupied: false });
    assert.equal(session.signal(id, "input", "confirmed"), false);
  });
}

test("exit lock requires explicit approval, policy, and onsite conditions", () => {
  for (const policy of [false, true]) {
    for (const onsite of [false, true]) {
      for (const approved of [false, true]) {
        const session = createProtectionSession();
        session.setExitLockConditions(policy, onsite);
        session.end(approved);
        assert.equal(session.getSnapshot().exitLock, policy && onsite && approved ? "allowed" : "blocked");
        assert.equal(session.getSnapshot().cleanup, "none");
      }
    }
  }
});

test("exit lock waits for cleanup and a later onsite release cancels permission", () => {
  const adapter = createLocalProtection();
  const session = createProtectionSession(adapter);
  const id = session.request(true)!;
  session.signal(id, "input", "confirmed");
  session.signal(id, "screen", "confirmed");
  assert.equal(session.runSensitiveAction(), true);
  session.setExitLockConditions(true, true);
  session.end(true);
  assert.equal(session.getSnapshot().exitLock, "awaitingRelease");
  assert.equal(session.runSensitiveAction(), false);
  assert.equal(session.acknowledgeRelease(id, "pressed"), true);
  assert.deepEqual(adapter.getResources(), { pressed: false, occupied: true });
  assert.equal(session.getSnapshot().exitLock, "awaitingRelease");
  assert.equal(session.acknowledgeRelease(id, "occupied"), true);
  assert.deepEqual(adapter.getResources(), { pressed: false, occupied: false });
  assert.equal(session.getSnapshot().exitLock, "allowed");
  session.releaseOnsite();
  assert.equal(session.getSnapshot().exitLock, "blocked");
});
