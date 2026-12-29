import assert from "node:assert/strict";
import { test } from "node:test";
import { createAppLockController } from "../src/lib/appLockController.ts";
import { requestOtpPanel } from "../src/lib/otpPanel.ts";

type Request = Parameters<typeof requestOtpPanel>[0];

const inputs = {
  moduleEnabled: true,
  userIdleMs: 5000,
  orgMaxIdleMs: null,
  verifierReady: true,
  recoveryReady: true,
};

async function fixture() {
  let now = 100;
  const lock = createAppLockController(inputs, async () => true, async () => {}, () => now);
  await lock.unlock();
  assert.equal(lock.getSnapshot().phase, "open");
  return { lock, setTime: (time: number) => { now = time; } };
}

function captureInvoke(response: unknown) {
  const calls: unknown[][] = [];
  const invoke = async (command: string, args?: Record<string, unknown>) => {
    calls.push([command, args]);
    return response;
  };
  return { calls, invoke };
}

test("OTP panel sends only the native action with explicit registration and language flags", async () => {
  const { lock } = await fixture();
  const cases = [
    { operation: "register", policy: "allow", lang: "ko", register: true, korean: true, response: null },
    { operation: "display", policy: "deny", lang: "en", register: false, korean: false, response: undefined },
    { operation: "display", policy: "allow", lang: "ko", register: false, korean: true, response: null },
    { operation: "register", policy: "allow", lang: "en", register: true, korean: false, response: undefined },
  ] as const;

  for (const { operation, policy, lang, register, korean, response } of cases) {
    const { calls, invoke } = captureInvoke(response);
    assert.equal(await requestOtpPanel({ operation, policy, lock, lang, invoke }), true);
    assert.deepEqual(calls, [["app_action", { action: { cmd: "openOtpPanel", register, korean } }]]);
  }
});

test("OTP panel rejects invalid inputs and denied registration before invoking", async () => {
  const { lock } = await fixture();
  const { calls, invoke } = captureInvoke(null);
  const valid: Request = { operation: "display", policy: "allow", lock, lang: "en", invoke };
  const cases: [string, Partial<Request>][] = [
    ["denied registration", { operation: "register", policy: "deny" }],
    ["disabled policy", { policy: null }],
    ["invalid policy", { policy: "invalid" as Request["policy"] }],
    ["invalid operation", { operation: "invalid" as Request["operation"] }],
    ["invalid language", { lang: "invalid" as Request["lang"] }],
    ["missing lock", { lock: null }],
    ["non-callable invoke", { invoke: {} as Request["invoke"] }],
  ];

  for (const [label, overrides] of cases) {
    assert.equal(await requestOtpPanel({ ...valid, ...overrides }), false, label);
    assert.deepEqual(calls, [], label);
  }
});

test("OTP panel requires live, explicitly open lock access before invoking", async () => {
  const { lock, setTime } = await fixture();
  const { lock: open } = await fixture();
  const locked = createAppLockController(inputs, async () => true, async () => {}, () => 100);
  const off = createAppLockController(
    { ...inputs, moduleEnabled: false }, async () => true, async () => {}, () => 100,
  );
  const { calls, invoke } = captureInvoke(null);
  const fail = () => { throw new Error("synthetic lock failure"); };

  setTime(5100);
  const cases = [
    ["locked", locked],
    ["lock disabled", off],
    ["expired open snapshot", lock],
    ["snapshot failure", { ...open, getSnapshot: fail }],
    ["render check failure", { ...open, canRender: fail }],
    ["malformed render result", { ...open, canRender: () => 1 as unknown as boolean }],
  ] as const;

  for (const [label, candidate] of cases) {
    assert.equal(await requestOtpPanel({
      operation: "display", policy: "allow", lock: candidate, lang: "en", invoke,
    }), false, label);
    assert.deepEqual(calls, [], label);
  }
});

test("OTP panel rejects every non-nullish IPC result without retrying", async () => {
  const { lock } = await fixture();

  for (const response of [true, false, 0, "", {}, []]) {
    const { calls, invoke } = captureInvoke(response);
    assert.equal(await requestOtpPanel({
      operation: "display", policy: "allow", lock, lang: "en", invoke,
    }), false);
    assert.equal(calls.length, 1);
  }
});

test("OTP panel resolves false on synchronous and asynchronous invoke failures", async () => {
  const { lock } = await fixture();
  const fail = () => { throw new Error("synthetic IPC failure"); };

  for (const reject of [fail, async () => fail()]) {
    let calls = 0;
    assert.equal(await requestOtpPanel({
      operation: "display", policy: "allow", lock, lang: "en",
      invoke() {
        calls++;
        return reject();
      },
    }), false);
    assert.equal(calls, 1);
  }
});

test("OTP panel discards successful IPC responses after lock loss, replacement, or expiry", async () => {
  for (const change of ["hide", "reopen", "expire"] as const) {
    const { lock, setTime } = await fixture();
    const snapshot = lock.getSnapshot();
    let complete!: (value: null) => void;
    const response = new Promise<null>((resolve) => { complete = resolve; });
    let started!: () => void;
    const invoked = new Promise<void>((resolve) => { started = resolve; });
    let calls = 0;
    const request = requestOtpPanel({
      operation: "display", policy: "allow", lock, lang: "en",
      invoke() {
        calls++;
        started();
        return response;
      },
    });

    const first = await Promise.race([invoked.then(() => "invoked"), request.then(() => "finished")]);
    assert.equal(first, "invoked", change);

    if (change === "expire") {
      setTime(5100);
      assert.equal(lock.getSnapshot(), snapshot);
      assert.equal(lock.canRender(), false);
    } else {
      lock.hide();
      if (change === "reopen") {
        await lock.unlock();
        assert.equal(lock.canRender(), true);
        assert.notEqual(lock.getSnapshot(), snapshot);
      }
    }

    complete(null);
    assert.equal(await request, false, change);
    assert.equal(calls, 1, change);
  }
});
