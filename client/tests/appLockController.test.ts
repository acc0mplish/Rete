import assert from "node:assert/strict";
import { test } from "node:test";
import { createAppLockController } from "../src/lib/appLockController.ts";
import type { LockInputs } from "../src/lib/appLockPolicy.ts";
import { canReveal } from "../src/lib/appLockState.ts";

const personal: LockInputs = {
  moduleEnabled: true,
  userIdleMs: 5000,
  orgMaxIdleMs: null,
  verifierReady: true,
  recoveryReady: true,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

test("verification stays concealed and ignores a duplicate unlock", async () => {
  const verification = deferred<boolean>();
  let calls = 0;
  const controller = createAppLockController(personal, () => {
    calls++;
    return verification.promise;
  }, async () => {}, () => 0);

  assert.equal(controller.getSnapshot().phase, "locked");
  const unlocking = controller.unlock();
  const duplicate = controller.unlock();
  assert.ok(controller.getSnapshot().challenge);
  assert.equal(canReveal(controller.getSnapshot()), false);
  verification.resolve(true);
  await Promise.all([unlocking, duplicate]);
  assert.equal(calls, 1);
  assert.equal(controller.getSnapshot().phase, "open");
});

test("failed and rejected verification clear the challenge and allow retry", async () => {
  let calls = 0;
  const controller = createAppLockController(personal, async () => {
    calls++;
    if (calls === 2) throw new Error("verifier rejected");
    return calls === 3;
  }, async () => {}, () => 0);

  for (const expectedCalls of [1, 2]) {
    await controller.unlock();
    const state = controller.getSnapshot();
    assert.equal(calls, expectedCalls);
    assert.equal(state.phase, "locked");
    assert.equal(state.challenge, null);
    assert.equal(canReveal(state), false);
  }
  await controller.unlock();
  assert.equal(controller.getSnapshot().phase, "open");
});

test("hide invalidates a pending success without invalidating the next unlock", async () => {
  const previous = deferred<boolean>();
  const next = deferred<boolean>();
  let calls = 0;
  const controller = createAppLockController(personal, () => {
    calls++;
    return calls === 1 ? previous.promise : next.promise;
  }, async () => {}, () => 0);

  const staleUnlock = controller.unlock();
  controller.hide();
  assert.equal(controller.getSnapshot().challenge, null);
  const freshUnlock = controller.unlock();
  const challenge = controller.getSnapshot().challenge;
  assert.ok(challenge);

  previous.resolve(true);
  await staleUnlock;
  assert.equal(canReveal(controller.getSnapshot()), false);
  assert.equal(controller.getSnapshot().challenge, challenge);
  next.resolve(true);
  await freshUnlock;
  assert.equal(controller.getSnapshot().phase, "open");

  controller.hide();
  assert.equal(controller.getSnapshot().phase, "locked");
});

test("recovery invalidates verification, ignores overlapping requests and stays locked", async () => {
  const verification = deferred<boolean>();
  const recovery = deferred<void>();
  let verificationCalls = 0;
  let recoveryCalls = 0;
  const controller = createAppLockController(personal, () => {
    verificationCalls++;
    return verification.promise;
  }, () => {
    recoveryCalls++;
    return recovery.promise;
  }, () => 0);

  const staleUnlock = controller.unlock();
  const recovering = controller.recover();
  const duplicateRecovery = controller.recover();
  const overlappingUnlock = controller.unlock();
  assert.equal(controller.getSnapshot().phase, "locked");
  assert.equal(controller.getSnapshot().challenge, null);

  verification.resolve(true);
  await staleUnlock;
  assert.equal(canReveal(controller.getSnapshot()), false);
  recovery.resolve(undefined);
  await Promise.all([recovering, duplicateRecovery, overlappingUnlock]);
  assert.equal(recoveryCalls, 1);
  assert.equal(verificationCalls, 1);
  assert.equal(controller.getSnapshot().phase, "locked");

  await controller.unlock();
  assert.equal(controller.getSnapshot().phase, "open");
});

test("recovery conceals an open controller and contains a rejected request", async () => {
  const controller = createAppLockController(personal, async () => true, async () => {
    throw new Error("recovery rejected");
  }, () => 0);

  await controller.unlock();
  const recovering = controller.recover();
  assert.equal(canReveal(controller.getSnapshot()), false);
  await recovering;
  assert.equal(controller.getSnapshot().phase, "locked");

  await controller.unlock();
  assert.equal(controller.getSnapshot().phase, "open");
});

test("independent clocks enforce the organization deadline and expire at the boundary", async () => {
  let firstNow = 100;
  let secondNow = 20_000;
  const first = createAppLockController(
    { ...personal, orgMaxIdleMs: 1000 }, async () => true, async () => {}, () => firstNow,
  );
  const second = createAppLockController(
    personal, async () => true, async () => {}, () => secondNow,
  );
  await first.unlock();
  assert.equal(second.getSnapshot().phase, "locked");
  await second.unlock();

  firstNow = 1099;
  first.activity();
  firstNow = 2098;
  first.tick();
  assert.equal(first.getSnapshot().phase, "open");
  firstNow = 2099;
  first.activity();
  assert.equal(first.getSnapshot().phase, "locked");
  assert.equal(second.getSnapshot().phase, "open");
  secondNow = 25_000;
  second.tick();
  assert.equal(second.getSnapshot().phase, "locked");
});

test("an invalid or regressing clock at verification completion blocks reveal", async () => {
  for (const invalidNow of [NaN, 99]) {
    const verification = deferred<boolean>();
    let now = 100;
    const controller = createAppLockController(
      personal, () => verification.promise, async () => {}, () => now,
    );
    const unlocking = controller.unlock();
    now = invalidNow;
    verification.resolve(true);
    await unlocking;
    assert.equal(controller.getSnapshot().phase, "blocked");
    assert.equal(canReveal(controller.getSnapshot()), false);
  }
});

test("off and blocked policies never invoke verification or recovery", async () => {
  let verificationCalls = 0;
  let recoveryCalls = 0;
  const cases = [
    { overrides: { userIdleMs: null }, phase: "off" },
    { overrides: { moduleEnabled: false, orgMaxIdleMs: 1000 }, phase: "blocked" },
    { overrides: { verifierReady: false }, phase: "blocked" },
    { overrides: { userIdleMs: NaN }, phase: "blocked" },
  ] as const;

  for (const { overrides, phase } of cases) {
    const controller = createAppLockController({ ...personal, ...overrides }, async () => {
      verificationCalls++;
      return true;
    }, async () => {
      recoveryCalls++;
    }, () => 0);
    assert.equal(controller.getSnapshot().phase, phase);
    await controller.unlock();
    await controller.recover();
    controller.activity();
    controller.tick();
    controller.hide();
    assert.equal(controller.getSnapshot().phase, phase);
    assert.equal(canReveal(controller.getSnapshot()), phase === "off");
  }
  assert.equal(verificationCalls, 0);
  assert.equal(recoveryCalls, 0);
});

test("snapshots are stable between updates and unsubscribe stops notifications", async () => {
  const controller = createAppLockController(personal, async () => true, async () => {}, () => 0);
  const initial = controller.getSnapshot();
  assert.equal(controller.getSnapshot(), initial);

  const observed: string[] = [];
  const unsubscribe = controller.subscribe(() => {
    observed.push(controller.getSnapshot().phase);
  });
  await controller.unlock();
  assert.ok(observed.includes("open"));
  const open = controller.getSnapshot();
  assert.notEqual(open, initial);
  assert.equal(controller.getSnapshot(), open);

  unsubscribe();
  const notifications = observed.length;
  controller.hide();
  assert.equal(controller.getSnapshot().phase, "locked");
  assert.equal(observed.length, notifications);
});
