import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createTransportSessionPower, type SessionPowerTransport,
} from "../src/lib/session-power-adapter.ts";
import {
  authorizedPowerContext, hostPowerReading, type HostPowerReading,
  type SessionPowerAuthorityState,
} from "../src/lib/session-power-policy.ts";

const allowed = {
  scope: { ownerId: "synthetic-owner", sessionId: "synthetic-session", deviceId: "synthetic-host", connectionEpoch: 1 },
  access: "allowed",
  hostPlatform: "Macos",
  negotiatedSleepHold: true,
  hostPower: { percent: 42, state: "charging" },
} satisfies SessionPowerAuthorityState;

function authority(initial: SessionPowerAuthorityState | null = allowed) {
  let state = initial;
  const listeners = new Set<() => void>();
  return {
    read: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    set(next: SessionPowerAuthorityState | null, notify = true) {
      state = next;
      if (notify) for (const listener of listeners) listener();
    },
    subscriptions: () => listeners.size,
  };
}

test("host power policy keeps legacy untimed readings and rejects invalid timed readings", () => {
  const now = 1_800_000_000_000;
  const base = { percent: 42.6, state: "charging" } as const;
  assert.deepEqual(hostPowerReading(base, now), { percent: 43, state: "charging" });
  assert.deepEqual(
    hostPowerReading({ ...base, observedAt: now - 5_000, expiresAt: now + 1_000 }, now),
    { percent: 43, state: "charging", observedAt: now - 5_000, expiresAt: now + 1_000 },
  );
  assert.ok(hostPowerReading({ ...base, observedAt: now - 59_000, expiresAt: now + 1_000 }, now));
  for (const reading of [
    { ...base, observedAt: now - 10_000, expiresAt: now },
    { ...base, observedAt: now - 20_000, expiresAt: now - 1 },
    { ...base, observedAt: now + 1, expiresAt: now + 1_000 },
    { ...base, observedAt: now - 1_000, expiresAt: now + 60_001 },
    { ...base, observedAt: now - 1_000, expiresAt: now - 1_000 },
    { ...base, observedAt: now - 1_000 },
    { ...base, expiresAt: now + 1_000 },
    { ...base, observedAt: NaN, expiresAt: now + 1_000 },
    { ...base, observedAt: now - 1_000, expiresAt: Infinity },
    { ...base, observedAt: now - 0.5, expiresAt: now + 1_000 },
  ] satisfies readonly HostPowerReading[]) {
    assert.equal(hostPowerReading(reading, now), undefined);
  }
});

test("policy expires timed host power and strips readings on denied or invalid scope", () => {
  const now = 1_800_000_000_000;
  const hostPower = { percent: 55, state: "battery", observedAt: now - 1_000, expiresAt: now + 1_000 } as const;
  const timed = { ...allowed, hostPower };
  assert.deepEqual(authorizedPowerContext(timed, now)?.hostPower, hostPower);
  const expired = authorizedPowerContext(timed, now + 1_000);
  assert.equal(expired?.access, "allowed");
  assert.equal(expired?.hostPower, undefined);

  const denied = authorizedPowerContext({ ...timed, access: "denied" }, now);
  assert.equal(denied?.access, "denied");
  assert.equal(denied?.hostPower, undefined);
  assert.deepEqual(denied?.scope, allowed.scope);

  assert.equal(authorizedPowerContext({ ...timed, scope: { ...allowed.scope, sessionId: " " } }, now), null);
  assert.equal(authorizedPowerContext({ ...timed, scope: { ...allowed.scope, connectionEpoch: -1 } }, now), null);
  assert.equal(authorizedPowerContext({ ...timed, scope: { ...allowed.scope, ownerId: "" } }, now), null);
});

test("fails closed without a transport, affirmative negotiation or supported host", async () => {
  const source = authority();
  const absent = createTransportSessionPower(source);
  await absent.request();
  assert.equal(absent.getSnapshot().availability, "unsupported");
  assert.equal(source.subscriptions(), 0);
  let calls = 0;
  const power = createTransportSessionPower(source, {
    async acquire() {
      calls++;
      throw new Error("Unexpected request");
    },
    release: async () => assert.fail("unexpected transport release"),
  });
  for (const [state, availability] of [
    [{ ...allowed, negotiatedSleepHold: undefined }, "excluded"],
    [{ ...allowed, negotiatedSleepHold: false }, "excluded"],
    ...["Linux", "Web", "Android", "Ios", ""].map(hostPlatform => [
      { ...allowed, hostPlatform }, "unsupported",
    ] as const),
    [{ ...allowed, access: "denied" }, "denied"],
    [{ ...allowed, scope: { ...allowed.scope, connectionEpoch: NaN } }, "disconnected"],
    [null, "disconnected"],
  ] satisfies readonly (readonly [SessionPowerAuthorityState | null, string])[]) {
    source.set(state);
    power.update(allowed);
    await power.request();
    assert.deepEqual(power.getSnapshot(), { availability, phase: "idle", hostPower: undefined });
  }
  assert.equal(calls, 0);
  power.end();
  assert.equal(source.subscriptions(), 0);
});

for (const change of [
  { ownerId: "other-owner" }, { sessionId: "other-session" }, { deviceId: "other-host" }, { connectionEpoch: 2 },
]) {
  test(`refreshes changed ${Object.keys(change)[0]} before dispatch`, async () => {
    const source = authority();
    let calls = 0;
    const power = createTransportSessionPower(source, {
      async acquire() {
        calls++;
        throw new Error("Unexpected request");
      },
      release: async () => assert.fail("unexpected transport release"),
    });
    source.set({ ...allowed, scope: { ...allowed.scope, ...change } }, false);
    await power.request();
    assert.equal(calls, 0);
    assert.equal(power.getSnapshot().phase, "idle");
    power.end();
  });
}

test("nested revocation wins over a captured allowed refresh and releases only the prior grant", async () => {
  const source = authority();
  let revoke = false;
  let acquisitions = 0;
  const releases: Parameters<SessionPowerTransport["release"]>[0][] = [];
  const power = createTransportSessionPower({
    subscribe: source.subscribe,
    read() {
      const captured = source.read();
      if (revoke) {
        revoke = false;
        source.set({ ...allowed, access: "revoked" });
      }
      return captured;
    },
  }, {
    async acquire() { return { leaseId: String(++acquisitions) }; },
    async release(details) { releases.push(details); },
  });
  await power.request();
  assert.equal(power.getSnapshot().phase, "held");
  revoke = true;
  source.set(allowed);
  const revoked = { availability: "revoked", hostPower: undefined };
  assert.deepEqual(power.getSnapshot(), { ...revoked, phase: "releasing" });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(power.getSnapshot(), { ...revoked, phase: "idle" });
  await power.request();
  assert.deepEqual(power.getSnapshot(), { ...revoked, phase: "idle" });
  await power.end();
  assert.equal(acquisitions, 1);
  assert.deepEqual(releases, [{ scope: allowed.scope, leaseId: "1" }]);
});

test("end during the adapter authority read prevents transport dispatch", async () => {
  const source = authority();
  let reads = 0;
  const calls: string[] = [];
  const power = createTransportSessionPower({
    subscribe: source.subscribe,
    read(): SessionPowerAuthorityState | null {
      const state = source.read();
      if (++reads === 3) power.end();
      return state;
    },
  }, {
    async acquire() {
      calls.push("acquire");
      return { leaseId: "unexpected" };
    },
    async release() { calls.push("release"); },
  });
  await power.request();
  assert.equal(reads, 3);
  assert.equal(source.subscriptions(), 0);
  assert.deepEqual(calls, []);
  assert.deepEqual(power.getSnapshot(), { availability: "disconnected", phase: "idle", hostPower: undefined });
});

test("late grant after silent scope change never appears held and retries original receipt", async () => {
  const source = authority();
  const grant = Promise.withResolvers<{ leaseId: string }>();
  const releases: Parameters<SessionPowerTransport["release"]>[0][] = [];
  const scopes: Parameters<SessionPowerTransport["acquire"]>[0][] = [];
  const power = createTransportSessionPower(source, {
    acquire(scope) {
      scopes.push(scope);
      return grant.promise;
    },
    async release(details) {
      releases.push(details);
      if (releases.length === 1) throw new Error("private transport detail");
    },
  });
  const phases: string[] = [];
  power.subscribe(() => phases.push(power.getSnapshot().phase));
  const pending = power.request();
  assert.equal(power.getSnapshot().phase, "requesting");
  source.set({ ...allowed, scope: { ...allowed.scope, connectionEpoch: 2 } }, false);
  grant.resolve({ leaseId: "synthetic-lease" });
  await pending;
  assert.equal(power.getSnapshot().phase, "releaseFailed");
  assert.deepEqual(scopes, [allowed.scope]);
  assert.ok(!phases.includes("held"));
  assert.ok(!JSON.stringify(power.getSnapshot()).includes("synthetic"));
  await power.end();
  await power.retryRelease();
  assert.deepEqual(releases, Array(2).fill({ scope: allowed.scope, leaseId: "synthetic-lease" }));
  assert.deepEqual(power.getSnapshot(), { availability: "disconnected", phase: "idle", hostPower: undefined });
});
