import assert from "node:assert/strict";
import test from "node:test";
import { bindSessionPower } from "../src/lib/session-power-binding.ts";
import type { SessionPowerTransport } from "../src/lib/session-power-adapter.ts";
import type { SessionPowerAuthorityState } from "../src/lib/session-power-policy.ts";

function fixture() {
  const session = { id: "session" };
  const scope = { sessionId: session.id, ownerId: "owner", connectionEpoch: 1, deviceId: "host" };
  let state: SessionPowerAuthorityState = {
    scope, access: "allowed", hostPlatform: "Windows", negotiatedSleepHold: true,
    hostPower: { state: "charging", percent: 42 },
  };
  const listeners = new Set<() => void>();
  const authority = {
    read: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
  const grant = Promise.withResolvers<{ leaseId: string }>();
  const acquisitions: SessionPowerAuthorityState["scope"][] = [];
  const releases: Parameters<SessionPowerTransport["release"]>[0][] = [];
  const transport: SessionPowerTransport = {
    acquire(scope) {
      acquisitions.push(scope);
      return grant.promise;
    },
    async release(receipt) { releases.push(receipt); },
  };
  return {
    session, scope, authority, listeners, transport, grant, acquisitions, releases,
    update(patch: Partial<SessionPowerAuthorityState>) {
      state = { ...state, ...patch };
      listeners.forEach(listener => listener());
    },
  };
}

test("requires a transport and matches the exact session object", async () => {
  const f = fixture();
  assert.equal(bindSessionPower(f.session, f.scope, f.authority), null);
  assert.equal(f.listeners.size, 0);
  const binding = bindSessionPower(f.session, f.scope, f.authority, f.transport)!;
  assert.equal(binding.controllerFor({ ...f.session }), undefined);
  assert.equal(binding.controllerFor(f.session)?.getSnapshot().hostPower?.percent, 42);
  assert.deepEqual(f.acquisitions, []);
  await binding.end();
  assert.equal(f.listeners.size, 0);
});

test("denial and owner or epoch changes hide power and prevent stale request dispatch", async () => {
  const f = fixture();
  const binding = bindSessionPower(f.session, f.scope, f.authority, f.transport)!;
  const controller = binding.controllerFor(f.session)!;
  for (const patch of [
    { access: "denied" as const },
    { scope: { ...f.scope, ownerId: "different" }, access: "allowed" as const },
    { scope: f.scope },
  ]) {
    f.update(patch);
    assert.equal(controller.getSnapshot().hostPower, undefined);
    await controller.request();
    assert.deepEqual(f.acquisitions, []);
  }
  await binding.end();
});

test("end waits for a late grant and releases only its original receipt", async () => {
  const f = fixture();
  const binding = bindSessionPower(f.session, f.scope, f.authority, f.transport)!;
  const controller = binding.controllerFor(f.session)!;
  const request = controller.request();
  const shutdown = binding.end();
  assert.equal(controller.getSnapshot().phase, "releasing");
  assert.equal(controller.getSnapshot().hostPower, undefined);
  const pending = Symbol("pending");
  assert.equal(await Promise.race([shutdown, Promise.resolve(pending)]), pending);
  f.grant.resolve({ leaseId: "late" });
  await shutdown;
  assert.deepEqual(f.releases, [{ scope: f.scope, leaseId: "late" }]);
  await request;
  await controller.request();
  assert.deepEqual(f.acquisitions, [f.scope]);
  assert.equal(f.listeners.size, 0);
});

test("a connection replacement releases the held grant and requires a new binding", async () => {
  const f = fixture();
  const binding = bindSessionPower(f.session, f.scope, f.authority, f.transport)!;
  const controller = binding.controllerFor(f.session)!;
  f.grant.resolve({ leaseId: "held" });
  await controller.request();
  assert.equal(controller.getSnapshot().phase, "held");
  const next = { ...f.scope, connectionEpoch: 2 };
  f.update({ scope: next });
  await binding.end();
  assert.deepEqual(f.releases, [{ scope: f.scope, leaseId: "held" }]);
  assert.equal(controller.getSnapshot().hostPower, undefined);
  const replacement = bindSessionPower(f.session, next, f.authority, f.transport)!;
  assert.equal(replacement.controllerFor(f.session)?.getSnapshot().availability, "allowed");
  await replacement.end();
});
