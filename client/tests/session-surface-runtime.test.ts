import assert from "node:assert/strict";
import test from "node:test";
import { attachSessionPower } from "../src/lib/session-surface-runtime.ts";
import { selectSessionServices } from "../src/lib/session-services.ts";
import type {
  RemotePowerConsent,
  RemotePowerProviderOptions,
} from "../src/lib/remote-power-provider.ts";
import type { SessionPowerTransport } from "../src/lib/session-power-adapter.ts";
import type {
  SessionPowerAuthorityState,
  SessionPowerScope,
} from "../src/lib/session-power-policy.ts";
import type { SessionPowerController } from "../src/lib/session-power.ts";

async function settle() {
  for (let i = 0; i < 3; i += 1) {
    await new Promise<void>(resolve => setImmediate(resolve));
  }
}

function makeSession(id = "session", epoch = 1) {
  const listeners = new Set<() => void>();
  return {
    id, kind: "desktop", state: "live", mode: "desktop",
    viewOnly: false, viewOnlyPending: false, viewOnlyLocked: false,
    qualityConnection: "conn-1", transportEpoch: epoch,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    notify() { for (const listener of [...listeners]) listener(); },
    listeners,
  };
}

function makeRemote(scope: SessionPowerScope) {
  let state: SessionPowerAuthorityState | null = {
    scope, access: "allowed", hostPlatform: "Macos", negotiatedSleepHold: true,
    hostPower: { percent: 42, state: "charging" },
  };
  const listeners = new Set<() => void>();
  return {
    read: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    set(next: SessionPowerAuthorityState | null) {
      state = next;
      for (const listener of [...listeners]) listener();
    },
    listeners,
  };
}

function makeConsent(scope: SessionPowerScope) {
  let state: RemotePowerConsent | null = { granted: true, scope };
  const listeners = new Set<() => void>();
  return {
    read: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    set(next: RemotePowerConsent | null) {
      state = next;
      for (const listener of [...listeners]) listener();
    },
    listeners,
  };
}

type Register = Parameters<typeof attachSessionPower>[2];
type RegisterEntry = Parameters<Register>[1];

function fixture(options: {
  releaseFailures?: number;
  onReleaseFailure?: NonNullable<RemotePowerProviderOptions["onReleaseFailure"]>;
} = {}) {
  const session = makeSession();
  const scope: SessionPowerScope = {
    ownerId: "owner", sessionId: session.id, deviceId: "host",
    connectionEpoch: session.transportEpoch,
  };
  const remote = makeRemote(scope);
  const consent = makeConsent(scope);
  const acquisitions: SessionPowerScope[] = [];
  const releases: Parameters<SessionPowerTransport["release"]>[0][] = [];
  const transport: SessionPowerTransport = {
    async acquire(requested) {
      acquisitions.push(requested);
      return { leaseId: `lease-${acquisitions.length}` };
    },
    async release(details) {
      releases.push(details);
      if (releases.length <= (options.releaseFailures ?? 0)) throw new Error("release failed");
    },
  };
  const dependencies: Pick<RemotePowerProviderOptions, "consent" | "remote" | "transport" | "onReleaseFailure"> = {
    consent, remote, transport,
    ...(options.onReleaseFailure ? { onReleaseFailure: options.onReleaseFailure } : {}),
  };
  const registrations: {
    session: Parameters<Register>[0];
    entry: RegisterEntry;
    unregisterCalls: number;
  }[] = [];
  let disposePromise: Promise<unknown> | null = null;
  const register: Register = (registeredSession, entry) => {
    const record = { session: registeredSession, entry, unregisterCalls: 0 };
    registrations.push(record);
    return () => {
      record.unregisterCalls += 1;
      const result: unknown = entry.dispose();
      if (result && typeof (result as PromiseLike<unknown>).then === "function") {
        disposePromise = Promise.resolve(result);
      }
    };
  };
  const unregister = attachSessionPower(
    session as unknown as Parameters<typeof attachSessionPower>[0],
    dependencies,
    register,
  );
  function selected() {
    const snapshot = registrations[0]?.entry.services.getSnapshot() ?? null;
    return selectSessionServices(session, snapshot);
  }
  function controller(): SessionPowerController | undefined {
    return selected()?.powerOwner?.getSnapshot()?.controllerFor(session);
  }
  async function settled() {
    if (disposePromise) await disposePromise;
    await settle();
  }
  return {
    session, scope, remote, consent, transport, acquisitions, releases,
    registrations, unregister, selected, controller, settled,
  };
}

test("attachSessionPower registers a live power binding and revocation removes it", async () => {
  const f = fixture();
  assert.equal(f.registrations.length, 1);
  assert.equal(f.registrations[0]?.unregisterCalls, 0);
  const services = f.selected();
  assert.ok(services);
  assert.equal(services.session, f.session);
  assert.ok(services.powerOwner);
  const controller = f.controller();
  assert.ok(controller);
  assert.equal(controller.getSnapshot().availability, "allowed");
  assert.equal(controller.getSnapshot().phase, "idle");
  assert.deepEqual(controller.getSnapshot().hostPower, { percent: 42, state: "charging" });

  await controller.request();
  assert.equal(controller.getSnapshot().phase, "held");
  assert.deepEqual(f.acquisitions, [f.scope]);

  f.remote.set({
    scope: f.scope, access: "revoked", hostPlatform: "Macos", negotiatedSleepHold: true,
    hostPower: { percent: 91, state: "battery" },
  });
  await settle();
  assert.equal(f.controller(), controller);
  assert.deepEqual(controller.getSnapshot(), {
    availability: "revoked", phase: "idle", hostPower: undefined,
  });
  assert.deepEqual(f.releases, [{ scope: f.scope, leaseId: "lease-1" }]);

  f.consent.set({ granted: false, scope: f.scope });
  await settle();
  assert.equal(f.selected()?.powerOwner, undefined);
  assert.equal(f.controller(), undefined);
  assert.deepEqual(f.releases, [{ scope: f.scope, leaseId: "lease-1" }]);

  f.unregister();
  await f.settled();
  assert.equal(f.registrations[0]?.unregisterCalls, 1);
});

test("unregister releases a held lease exactly once through dispose", async () => {
  const f = fixture();
  const controller = f.controller();
  assert.ok(controller);
  await controller.request();
  assert.equal(controller.getSnapshot().phase, "held");
  assert.deepEqual(f.acquisitions, [f.scope]);
  assert.deepEqual(f.releases, []);

  f.unregister();
  await f.settled();
  assert.equal(f.registrations.length, 1);
  assert.equal(f.registrations[0]?.unregisterCalls, 1);
  assert.deepEqual(f.releases, [{ scope: f.scope, leaseId: "lease-1" }]);

  await settle();
  assert.deepEqual(f.releases, [{ scope: f.scope, leaseId: "lease-1" }]);
  assert.equal(f.registrations[0]?.unregisterCalls, 1);
  assert.equal(f.selected(), null);
});

test("unregister retries the same lease once and stays inert on a second call", async () => {
  const f = fixture({ releaseFailures: 1 });
  const controller = f.controller();
  assert.ok(controller);
  await controller.request();
  assert.equal(controller.getSnapshot().phase, "held");
  f.unregister();
  await f.settled();
  const lease = { scope: f.scope, leaseId: "lease-1" };
  assert.deepEqual(f.releases, [lease, lease]);
  assert.deepEqual(f.acquisitions, [f.scope]);
  assert.equal(f.registrations[0]?.unregisterCalls, 1);
  f.unregister();
  await f.settled();
  assert.deepEqual(f.releases, [lease, lease]);
  assert.deepEqual(f.acquisitions, [f.scope]);
  assert.equal(f.registrations[0]?.unregisterCalls, 1);
});

test("persistent release failure reports once after the retry", async () => {
  let failures = 0;
  const f = fixture({ releaseFailures: Number.POSITIVE_INFINITY, onReleaseFailure: () => { failures += 1; } });
  const controller = f.controller();
  assert.ok(controller);
  await controller.request();
  f.unregister();
  await f.settled();
  const lease = { scope: f.scope, leaseId: "lease-1" };
  assert.deepEqual(f.releases, [lease, lease]);
  assert.equal(failures, 1);
  f.unregister();
  await f.settled();
  assert.deepEqual(f.releases, [lease, lease]);
  assert.equal(failures, 1);
});
