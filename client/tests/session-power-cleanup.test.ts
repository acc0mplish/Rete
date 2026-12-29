import assert from "node:assert/strict";
import { test } from "node:test";
import { createTransportSessionPower, type SessionPowerTransport } from "../src/lib/session-power-adapter.ts";
import { createSessionPower, type SessionPowerController } from "../src/lib/session-power.ts";
import type { SessionPowerAuthorityState } from "../src/lib/session-power-policy.ts";

const allowed = {
  scope: { ownerId: "owner", sessionId: "session", deviceId: "host", connectionEpoch: 1 },
  access: "allowed",
  hostPlatform: "Macos",
  negotiatedSleepHold: true,
  hostPower: { percent: 42, state: "charging" },
} satisfies SessionPowerAuthorityState;

const ended = { availability: "disconnected", phase: "idle", hostPower: undefined };
const receipt = { scope: allowed.scope, leaseId: "grant" };

function setup(pending: boolean, failRelease = false) {
  const grant = Promise.withResolvers<{ leaseId: string }>();
  const releases: Parameters<SessionPowerTransport["release"]>[0][] = [];
  const duringUnsubscribe: unknown[] = [];
  let acquisitions = 0;
  const power: SessionPowerController = createTransportSessionPower({
    read: () => allowed,
    subscribe(listener) {
      return () => {
        duringUnsubscribe.push(power.getSnapshot());
        power.end();
        listener();
        throw new Error("unsubscribe failed");
      };
    },
  }, {
    async acquire() {
      acquisitions++;
      return pending ? grant.promise : { leaseId: receipt.leaseId };
    },
    async release(details) {
      releases.push(details);
      if (failRelease && releases.length === 1) throw new Error("release failed");
    },
  });
  const phases: string[] = [];
  power.subscribe(() => { throw new Error("observer failed"); });
  power.subscribe(() => phases.push(power.getSnapshot().phase));
  return { power, grant, releases, duringUnsubscribe, phases, acquisitions: () => acquisitions };
}

test("throwing unsubscribe can re-enter end without retaining or releasing a hold twice", async () => {
  const { power, releases, duringUnsubscribe, acquisitions } = setup(false);
  await power.request();
  assert.equal(power.getSnapshot().phase, "held");
  await power.end();
  await power.end();
  await power.request();
  assert.deepEqual(duringUnsubscribe, [{ ...ended, phase: "releasing" }]);
  assert.deepEqual(releases, [receipt]);
  assert.equal(acquisitions(), 1);
  assert.deepEqual(power.getSnapshot(), ended);
});

test("throwing unsubscribe while pending releases the late grant exactly once", async () => {
  const { power, grant, releases, phases } = setup(true);
  const request = power.request();
  await power.end();
  assert.deepEqual(power.getSnapshot(), { ...ended, phase: "releasing" });
  assert.deepEqual(releases, []);
  grant.resolve({ leaseId: receipt.leaseId });
  await request;
  await power.end();
  assert.ok(!phases.includes("held"));
  assert.deepEqual(releases, [receipt]);
  assert.deepEqual(power.getSnapshot(), ended);
});

test("throwing unsubscribe leaves a real release failure retryable", async () => {
  const { power, releases } = setup(false, true);
  await power.request();
  await power.end();
  await power.end();
  assert.deepEqual(power.getSnapshot(), { ...ended, phase: "releaseFailed" });
  assert.deepEqual(releases, [receipt]);
  await power.retryRelease();
  assert.deepEqual(releases, [receipt, receipt]);
  assert.deepEqual(power.getSnapshot(), ended);
});

test("end during authority preflight prevents dispatch even if read returns allowed", async () => {
  let acquisitions = 0;
  let onRead = () => {};
  const power = createSessionPower({
    authority: {
      read() { onRead(); return allowed; },
      subscribe: () => () => { throw new Error("unsubscribe failed"); },
    },
    async acquire() {
      acquisitions++;
      return { release: async () => {} };
    },
  });
  onRead = () => { power.end(); };
  await power.request();
  assert.equal(acquisitions, 0);
  assert.deepEqual(power.getSnapshot(), ended);
});

for (const [stage, target] of [["preflight", 2], ["adapter recheck", 3]] as const) {
  test(`nested same-scope refresh supersedes the ${stage} read before dispatch`, async () => {
    let state: SessionPowerAuthorityState = allowed;
    let refresh = () => {};
    let reads = 0;
    let acquisitions = 0;
    const hostPower = { percent: 17, state: "battery" } as const;
    const power = createTransportSessionPower({
      subscribe(listener) {
        refresh = listener;
        return () => {};
      },
      read() {
        const captured = state;
        if (++reads === target) {
          state = { ...allowed, hostPower };
          refresh();
        }
        return captured;
      },
    }, {
      async acquire() {
        acquisitions++;
        return { leaseId: "unexpected" };
      },
      async release() {},
    });
    await power.request();
    assert.equal(acquisitions, 0);
    assert.deepEqual(power.getSnapshot().hostPower, hostPower);
    await power.end();
  });
}

test("a failed authority refresh after acquisition cannot strand the grant", async () => {
  let granted = false;
  let releases = 0;
  const power = createSessionPower({
    authority: {
      read() {
        if (granted) throw new Error("authority unavailable");
        return allowed;
      },
      subscribe: () => () => {},
    },
    async acquire() {
      granted = true;
      return { release: async () => { releases++; } };
    },
  });
  await power.request();
  assert.deepEqual(power.getSnapshot(), ended);
  await power.end();
  assert.equal(releases, 1);
});
