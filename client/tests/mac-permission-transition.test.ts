import assert from "node:assert/strict";
import { test } from "node:test";
import { checkMacPermissions } from "../src/lib/mac-permission-check.ts";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const allowed = { screen: true, input: true };
const denied = { screen: false, input: false, screenDenied: true } as const;

test("a superseded check resolves unknown before the newer denial and ignores its late allowed reply", async () => {
  const initialReply = deferred<unknown>();
  const refocusReply = deferred<unknown>();
  let calls = 0;
  const invoke = async (command: string, args: Record<string, unknown>) => {
    assert.deepEqual([command, args], ["host_state", { permissionCheck: true }]);
    calls += 1;
    return calls === 1 ? initialReply.promise : refocusReply.promise;
  };

  const initial = checkMacPermissions(invoke);
  const refocus = checkMacPermissions(invoke);
  let refocusSettled = false;
  void refocus.then(() => {
    refocusSettled = true;
  });

  assert.equal(await initial, null);
  await Promise.resolve();
  assert.equal(refocusSettled, false);

  refocusReply.resolve(denied);
  assert.deepEqual(await refocus, denied);

  initialReply.resolve(allowed);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(await initial, null);
  assert.equal(calls, 2);
});

test("a newer failed check leaves no earlier allowed reply publishable", async () => {
  const oldReply = deferred<unknown>();
  const failingReply = deferred<unknown>();
  let calls = 0;
  const invoke = () => {
    calls += 1;
    return calls === 1 ? oldReply.promise : failingReply.promise;
  };

  const earlier = checkMacPermissions(invoke);
  const later = checkMacPermissions(invoke);
  assert.equal(await earlier, null);

  failingReply.reject(new Error("Synthetic native check failure"));
  assert.equal(await later, null);

  oldReply.resolve(allowed);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(await earlier, null);
});

test("aborting a pending check resolves unknown immediately and ignores its late allowed reply", async () => {
  const reply = deferred<unknown>();
  const controller = new AbortController();
  let calls = 0;
  const pending = checkMacPermissions(() => {
    calls += 1;
    return reply.promise;
  }, { signal: controller.signal });

  controller.abort();
  assert.equal(await pending, null);

  reply.resolve(allowed);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(await pending, null);
  assert.equal(calls, 1);

  assert.deepEqual(await checkMacPermissions(async () => denied), denied);
});

test("a pre-aborted check supersedes an older check without invoking native consent", async () => {
  const oldReply = deferred<unknown>();
  const controller = new AbortController();
  controller.abort();
  let calls = 0;

  const earlier = checkMacPermissions(() => oldReply.promise);
  const cancelled = checkMacPermissions(async () => {
    calls += 1;
    return allowed;
  }, { signal: controller.signal });

  assert.equal(await earlier, null);
  assert.equal(await cancelled, null);
  assert.equal(calls, 0);

  oldReply.resolve(allowed);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(await earlier, null);
});

test("aborting a superseded check cannot cancel the newer result", async () => {
  const oldReply = deferred<unknown>();
  const freshReply = deferred<unknown>();
  const controller = new AbortController();
  let calls = 0;
  const invoke = () => {
    calls += 1;
    return calls === 1 ? oldReply.promise : freshReply.promise;
  };

  const oldCheck = checkMacPermissions(invoke, { signal: controller.signal });
  const freshCheck = checkMacPermissions(invoke);

  controller.abort();
  assert.equal(await oldCheck, null);
  freshReply.resolve(denied);
  assert.deepEqual(await freshCheck, denied);

  oldReply.resolve(allowed);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(await oldCheck, null);
});
