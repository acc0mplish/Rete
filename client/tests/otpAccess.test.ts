import assert from "node:assert/strict";
import { test } from "node:test";
import { createAppLockController } from "../src/lib/appLockController.ts";
import { otpAccess } from "../src/lib/otpAccess.ts";

const inputs = {
  moduleEnabled: true,
  userIdleMs: 5000,
  orgMaxIdleMs: null,
  verifierReady: true,
  recoveryReady: true,
};

test("OTP requires an explicitly open lock through authentication and hide", async () => {
  const off = createAppLockController(
    { ...inputs, moduleEnabled: false }, async () => true, async () => {}, () => 100,
  );
  assert.equal(off.canRender(), true);
  assert.equal(otpAccess("display", "allow", off, true), "locked");

  let complete!: (verified: boolean) => void;
  const lock = createAppLockController(inputs, () => new Promise<boolean>((resolve) => {
    complete = resolve;
  }), async () => {}, () => 100);
  assert.equal(otpAccess("display", "allow", lock, true), "locked");
  const failed = lock.unlock();
  assert.ok(lock.getSnapshot().challenge);
  assert.equal(otpAccess("register", "deny", lock, true), "locked");
  complete(false);
  await failed;
  assert.equal(otpAccess("display", "allow", lock, true), "locked");

  const unlocking = lock.unlock();
  complete(true);
  await unlocking;
  assert.equal(otpAccess("display", "allow", lock, true), "ready");
  lock.hide();
  assert.equal(otpAccess("display", "allow", lock, true), "locked");
});

test("OTP closes at expiry, on a regressing clock, and when policy tightens", async () => {
  let now = 100;
  const lock = createAppLockController(inputs, async () => true, async () => {}, () => now);
  await lock.unlock();
  now = 5099;
  assert.equal(otpAccess("display", "allow", lock, true), "ready");
  now = 5100;
  assert.equal(otpAccess("display", "allow", lock, true), "locked");
  lock.tick();
  await lock.unlock();
  now = 5099;
  assert.equal(otpAccess("display", "allow", lock, true), "locked");

  now = 5100;
  assert.equal(otpAccess("register", "allow", lock, true), "ready");
  lock.tightenIdleLimit(1000);
  assert.equal(otpAccess("register", "allow", lock, true), "locked");
});

test("OTP distinguishes registration policy from readiness and rejects invalid values", async () => {
  const lock = createAppLockController(inputs, async () => true, async () => {}, () => 100);
  await lock.unlock();
  assert.equal(otpAccess("register", "deny", lock, true), "denied");
  assert.equal(otpAccess("register", "deny", lock, false), "denied");
  assert.equal(otpAccess("display", "deny", lock, true), "ready");
  assert.equal(otpAccess("display", "deny", lock, false), "unavailable");
  assert.equal(otpAccess("register", "allow", lock, true), "ready");
  assert.equal(otpAccess("register", "allow", lock, false), "unavailable");
  assert.equal(otpAccess("register", "allow", lock, 1 as unknown as boolean), "unavailable");
  assert.equal(otpAccess("display", null, null, true), "disabled");
  assert.equal(otpAccess("display", "invalid" as "allow", lock, true), "disabled");
  assert.equal(otpAccess("invalid" as "display", "allow", lock, true), "disabled");
  assert.equal(otpAccess("display", "allow", null, true), "locked");
});

test("OTP fails closed on a reentrant snapshot change, malformed render result, or exception", async () => {
  let now = 100;
  const lock = createAppLockController(inputs, async () => true, async () => {}, () => now);
  await lock.unlock();

  const reentrant = {
    getSnapshot: lock.getSnapshot,
    canRender() {
      now++;
      lock.activity();
      return lock.canRender();
    },
  };
  assert.equal(otpAccess("display", "allow", reentrant, true), "locked");
  assert.equal(lock.canRender(), true);

  const fail = () => { throw new Error("synthetic lock failure"); };
  for (const invalidLock of [
    { getSnapshot: fail, canRender: lock.canRender },
    { getSnapshot: lock.getSnapshot, canRender: fail },
    { getSnapshot: lock.getSnapshot, canRender: () => 1 as unknown as boolean },
  ]) {
    assert.equal(otpAccess("display", "allow", invalidLock, true), "locked");
  }
});
