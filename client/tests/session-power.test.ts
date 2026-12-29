import assert from "node:assert/strict";
import { test } from "node:test";
import { createSessionPower, type SessionPowerLease } from "../src/lib/session-power.ts";
import type { SessionPowerContext } from "../src/lib/session-power-policy.ts";

const allowed = {
  scope: { ownerId: "alice", sessionId: "session", connectionEpoch: 1, deviceId: "host" },
  access: "allowed",
  hostPower: { percent: 42, state: "battery" },
} satisfies SessionPowerContext;

test("defaults fail closed and expose only authorized host telemetry", async () => {
  const absent = createSessionPower();
  absent.update(allowed);
  await absent.request();
  assert.deepEqual(absent.getSnapshot(), { availability: "unsupported", phase: "idle", hostPower: undefined });

  const power = createSessionPower({ acquire: async () => assert.fail("blocked acquisition") });
  for (const access of ["excluded", "denied", "unsupported", "revoked"] as const) {
    power.update({ ...allowed, access });
    await power.request();
    assert.equal(power.getSnapshot().availability, access);
    assert.equal(power.getSnapshot().hostPower, undefined);
  }
  power.update({ ...allowed, hostPower: { ...allowed.hostPower, percent: 101 } });
  assert.equal(power.getSnapshot().hostPower, undefined);
  power.update(allowed);
  assert.deepEqual(power.getSnapshot().hostPower, allowed.hostPower);
});

for (const [name, invalidate] of [
  ["cancel", (power) => power.cancel()],
  ["end", (power) => power.end()],
  ["disconnect", (power) => power.update(null)],
  ["revoke", (power) => power.update({ ...allowed, access: "revoked" })],
  ["replace device", (power) => power.update({ ...allowed, scope: { ...allowed.scope, deviceId: "new" } })],
  ["reconnect", (power) => power.update({ ...allowed, scope: { ...allowed.scope, connectionEpoch: 2 } })],
] satisfies [string, (power: ReturnType<typeof createSessionPower>) => unknown][]) {
  test(`reclaims late grant after ${name}`, async () => {
    const grant = Promise.withResolvers<SessionPowerLease>();
    let requests = 0;
    let releases = 0;
    const power = createSessionPower({
      acquire(scope) {
        assert.deepEqual(scope, allowed.scope);
        requests++;
        return grant.promise;
      },
    });
    const phases: string[] = [];
    const unsubscribe = power.subscribe(() => phases.push(power.getSnapshot().phase));
    power.update(allowed);
    const pending = power.request();
    assert.equal(power.getSnapshot().phase, "requesting");
    await invalidate(power);
    assert.equal(power.getSnapshot().phase, "releasing");
    await power.request();
    assert.equal(requests, 1);
    grant.resolve({ release: async () => { releases++; } });
    await pending;
    assert.equal(releases, 1);
    assert.equal(power.getSnapshot().phase, "idle");
    assert.ok(!phases.includes("held"));
    unsubscribe();
    if (name === "end") {
      power.update(allowed);
      await power.request();
      assert.equal(power.getSnapshot().availability, "disconnected");
      assert.equal(requests, 1);
    }
  });
}

test("retries only the failed owner's lease after revoke and session end", async () => {
  const held = new Set(["existing"]);
  const releases: string[] = [];
  const retry = Promise.withResolvers<void>();
  const adapter = {
    async acquire({ ownerId }: SessionPowerContext["scope"]) {
      held.add(ownerId);
      return {
        async release() {
          releases.push(ownerId);
          if (ownerId === "alice") {
            if (releases.length === 1) throw new Error("Release failed");
            await retry.promise;
          }
          held.delete(ownerId);
        },
      };
    },
  };
  const alice = createSessionPower(adapter);
  const bob = createSessionPower(adapter);
  alice.update(allowed);
  bob.update({ ...allowed, scope: { ...allowed.scope, ownerId: "bob" } });
  await Promise.all([alice.request(), bob.request()]);
  await alice.update({ ...allowed, access: "revoked" });
  await alice.end();
  assert.equal(alice.getSnapshot().phase, "releaseFailed");
  assert.deepEqual([...held], ["existing", "alice", "bob"]);
  const releasing = alice.retryRelease();
  await alice.retryRelease();
  assert.equal(alice.getSnapshot().phase, "releasing");
  retry.resolve(undefined);
  await releasing;
  assert.deepEqual(releases, ["alice", "alice"]);
  assert.deepEqual([...held], ["existing", "bob"]);
  assert.equal(bob.getSnapshot().phase, "held");
  await bob.end();
  assert.deepEqual([...held], ["existing"]);
});

test("reports acquisition failure and retries only on request", async () => {
  let requests = 0;
  const power = createSessionPower({
    async acquire() {
      if (++requests === 1) throw new Error("Acquire failed");
      return { release: async () => {} };
    },
  });
  power.update(allowed);
  await power.request();
  assert.equal(power.getSnapshot().phase, "acquireFailed");
  await power.request();
  assert.equal(power.getSnapshot().phase, "held");
  await power.end();
});

test("failed late cleanup stays retryable after ending", async () => {
  const grant = Promise.withResolvers<SessionPowerLease>();
  const power = createSessionPower({ acquire: () => grant.promise });
  power.update(allowed);
  const pending = power.request();
  await power.end();
  let releases = 0;
  grant.resolve({
    async release() {
      if (++releases === 1) throw new Error("Release failed");
    },
  });
  await pending;
  assert.equal(power.getSnapshot().phase, "releaseFailed");
  await power.retryRelease();
  assert.equal(power.getSnapshot().phase, "idle");
  assert.equal(releases, 2);
});
