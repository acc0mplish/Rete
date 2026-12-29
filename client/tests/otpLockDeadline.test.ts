import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createAppLockController } from "../src/lib/appLockController.ts";
import { createOtpLockBridge } from "../src/lib/otpLockBridge.ts";

const deadlines = {
  dropOtpAccess: 3_000,
  prepareOtpAccess: 3_000,
  verify_app_owner: 90_000,
} as const;
type Stage = keyof typeof deadlines;

async function attempt(t: TestContext, target: Stage, elapsed: number, shouldOpen: boolean) {
  // Only the IPC clock advances. Leave timer callbacks queued throughout unlock.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 100;
  t.mock.method(performance, "now", () => now);
  const calls: string[] = [];
  const sequence = ["dropOtpAccess", "dropOtpAccess", "prepareOtpAccess", "verify_app_owner"];
  // Skip the mount drop when locating the unlock preflight.
  const targetIndex = sequence.indexOf(target, 1);
  const bridge = createOtpLockBridge(async (command, args) => {
    const action = args?.action as { cmd: string } | undefined;
    const stage = command === "app_action" ? action!.cmd : command;
    calls.push(stage);
    if (calls.length === targetIndex + 1 && stage === target) {
      await Promise.resolve();
      now += elapsed;
    }
    return command === "verify_app_owner" ? true : null;
  });
  const controller = createAppLockController({
    moduleEnabled: true,
    userIdleMs: null,
    orgMaxIdleMs: 1_000,
    verifierReady: true,
    recoveryReady: true,
  }, (): Promise<boolean> => bridge.verify(controller), async () => {}, () => 0);
  bridge.mount(controller);
  const phases: string[] = [];
  controller.subscribe(() => phases.push(controller.getSnapshot().phase));
  await controller.unlock();

  const count = shouldOpen ? sequence.length : targetIndex + 1;
  assert.deepEqual(calls.slice(0, count), sequence.slice(0, count));
  assert.equal(controller.getSnapshot().phase, shouldOpen ? "open" : "locked");
  assert.equal(controller.getSnapshot().challenge, null);
  assert.equal(controller.canRender(), shouldOpen);
  assert.equal(phases.includes("open"), shouldOpen);
  // A failed challenge may enqueue a cleanup drop, but must never advance.
  assert.ok(calls.slice(count).every((stage) => stage === "dropOtpAccess"));
}

for (const target of Object.keys(deadlines) as Stage[]) {
  const limit = deadlines[target];
  for (const elapsed of [limit, limit + 1, NaN, Infinity, -Infinity, -1]) {
    test(`${target} success after ${elapsed} ms stays locked before timer dispatch`, async (t) => {
      await attempt(t, target, elapsed, false);
    });
  }

  test(`${target} success 1 ms before deadline permits unlock`, async (t) => {
    await attempt(t, target, limit - 1, true);
  });
}
