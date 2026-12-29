import assert from "node:assert/strict";
import { test } from "node:test";
import { createAppLockController } from "../src/lib/appLockController.ts";
import { createOtpLockBridge } from "../src/lib/otpLockBridge.ts";
const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const dropArgs = { action: { cmd: "dropOtpAccess" } };

function setup() {
  const calls: {
    command: string;
    args: unknown;
    resolve: (value?: unknown) => void;
    reject: (reason: Error) => void;
  }[] = [];
  let now = 0;
  const bridge = createOtpLockBridge((command, args) => new Promise((resolve, reject) => {
    calls.push({ command, args, resolve, reject });
  }));
  const createController = () => {
    const controller = createAppLockController({
      moduleEnabled: true,
      userIdleMs: null,
      orgMaxIdleMs: 1_000,
      verifierReady: true,
      recoveryReady: true,
    }, (): Promise<boolean> => bridge.verify(controller), async () => {}, () => now);
    return controller;
  };
  async function call(index: number, command: string) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    const request = calls[index];
    assert.ok(request, `missing IPC call ${index}`);
    assert.equal(request.command, command);
    return request;
  }
  async function drop(index: number) {
    const request = await call(index, "app_action");
    assert.deepEqual(request.args, dropArgs);
    return request;
  }
  async function prepare(index: number) {
    const request = await call(index, "app_action");
    const { action: { requestId } } = request.args as { action: { requestId: string } };
    assert.match(requestId, uuidV4);
    assert.deepEqual(request.args, { action: { cmd: "prepareOtpAccess", requestId } });
    return { request, requestId };
  }
  async function verify(index: number) {
    const { request, requestId } = await prepare(index);
    request.resolve();
    const verification = await call(index + 1, "verify_app_owner");
    assert.deepEqual(verification.args, { requestId });
    return { requestId, verification };
  }
  return { bridge, calls, createController, drop, prepare, verify, setNow: (time: number) => { now = time; } };
}

test("mount and preflight drops precede preparation, and activity revokes only on lock", async () => {
  const f = setup();
  const controller = f.createController();
  f.bridge.mount(controller);
  const unlocking = controller.unlock();
  const mountDrop = await f.drop(0);
  assert.equal(f.calls.length, 1);
  assert.equal(controller.canRender(), false);
  mountDrop.resolve(null);
  (await f.drop(1)).resolve();
  const { verification } = await f.verify(2);
  controller.tick();
  verification.resolve(true);
  await unlocking;
  assert.equal(controller.canRender(), true);
  f.setNow(500);
  controller.activity();
  assert.equal(f.calls.length, 4);
  f.setNow(1500);
  controller.tick();
  assert.equal(controller.canRender(), false);
  (await f.drop(4)).resolve();
});

test("cancellation during preflight and preparation prevents the old verify dispatch", async () => {
  for (const stage of ["drop", "prepare"] as const) {
    const f = setup();
    const controller = f.createController();
    f.bridge.mount(controller);
    (await f.drop(0)).resolve();
    const stale = controller.unlock();
    const preflight = await f.drop(1);
    let inFlight = preflight;
    if (stage === "prepare") {
      preflight.resolve();
      inFlight = (await f.prepare(2)).request;
    }
    controller.hide();
    assert.equal(controller.getSnapshot().challenge, null);
    const retry = controller.unlock();
    inFlight.resolve();
    await stale;
    const revokeIndex = stage === "drop" ? 2 : 3;
    (await f.drop(revokeIndex)).resolve();
    (await f.drop(revokeIndex + 1)).resolve();
    (await f.verify(revokeIndex + 2)).verification.resolve(true);
    await retry;
    assert.equal(controller.canRender(), true);
  }
});

test("hide revokes during verification and late success leaves the new challenge alone", async () => {
  const f = setup();
  const controller = f.createController();
  f.bridge.mount(controller);
  (await f.drop(0)).resolve();
  const stale = controller.unlock();
  (await f.drop(1)).resolve();
  const old = await f.verify(2);
  controller.hide();
  (await f.drop(4)).resolve();
  const retry = controller.unlock();
  (await f.drop(5)).resolve();
  const fresh = await f.verify(6);
  assert.notEqual(old.requestId, fresh.requestId);
  const challenge = controller.getSnapshot().challenge;
  old.verification.resolve(true);
  await stale;
  assert.equal(controller.canRender(), false);
  assert.equal(controller.getSnapshot().challenge, challenge);
  fresh.verification.resolve(true);
  await retry;
  assert.equal(controller.canRender(), true);
});

test("Strict Mode remount and controller replacement share the revocation barrier", async () => {
  const f = setup();
  const old = f.createController();
  const firstCleanup = f.bridge.mount(old);
  (await f.drop(0)).resolve();
  const stale = old.unlock();
  (await f.drop(1)).resolve();
  const { verification } = await f.verify(2);
  firstCleanup();
  const replayCleanup = f.bridge.mount(old);
  const replacement = f.createController();
  f.bridge.mount(replacement);
  replayCleanup();
  const retry = replacement.unlock();
  for (let index = 4; index <= 8; index++) (await f.drop(index)).resolve();
  (await f.verify(9)).verification.resolve(true);
  await retry;
  verification.resolve(true);
  await stale;
  assert.equal(old.canRender(), false);
  assert.equal(replacement.canRender(), true);
});

test("hung drop and rejected cancellation require a new acknowledged preflight", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = setup();
  const controller = f.createController();
  f.bridge.mount(controller);
  (await f.drop(0)).resolve();
  const first = controller.unlock();
  const lateDrop = await f.drop(1);
  t.mock.timers.tick(3_000);
  await first;
  assert.equal(controller.getSnapshot().challenge, null);
  (await f.drop(2)).reject(new Error("drop rejected"));
  const retry = controller.unlock();
  (await f.drop(3)).resolve();
  const fresh = await f.verify(4);
  lateDrop.resolve();
  fresh.verification.resolve(true);
  await retry;
  assert.equal(controller.canRender(), true);
});

test("prepare and verify deadlines keep the controller locked and ignore late results", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = setup();
  const controller = f.createController();
  f.bridge.mount(controller);
  (await f.drop(0)).resolve();
  const first = controller.unlock();
  (await f.drop(1)).resolve();
  const latePrepare = await f.prepare(2);
  t.mock.timers.tick(3_000);
  await first;
  latePrepare.request.resolve();
  (await f.drop(3)).resolve();
  const retry = controller.unlock();
  (await f.drop(4)).resolve();
  const lateVerify = await f.verify(5);
  t.mock.timers.tick(90_000);
  await retry;
  lateVerify.verification.resolve(true);
  (await f.drop(7)).resolve();
  assert.equal(f.calls.length, 8);
  assert.equal(controller.getSnapshot().challenge, null);
  assert.equal(controller.canRender(), false);
});
