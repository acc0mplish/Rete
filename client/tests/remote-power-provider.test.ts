import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  createRemotePowerProvider, type RemotePowerConsent,
} from "../src/lib/remote-power-provider.ts";
import { selectSessionServices } from "../src/lib/session-services.ts";
import { remotePowerControlState } from "../src/lib/session-power-scope.ts";
import type { SessionPowerTransport } from "../src/lib/session-power-adapter.ts";
import type {
  SessionPowerAuthorityState, SessionPowerScope,
} from "../src/lib/session-power-policy.ts";
import type { SessionPowerController } from "../src/lib/session-power.ts";

const settle = () => new Promise<void>(resolve => setImmediate(resolve));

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

function fixture(options: { id?: string; epoch?: number; deferred?: boolean; failRelease?: boolean } = {}) {
  const session = makeSession(options.id, options.epoch ?? 1);
  const scope: SessionPowerScope = {
    ownerId: "owner", sessionId: session.id, deviceId: "host",
    connectionEpoch: session.transportEpoch,
  };
  const remote = makeRemote(scope);
  const consent = makeConsent(scope);
  const grant = Promise.withResolvers<{ leaseId: string }>();
  const acquisitions: SessionPowerScope[] = [];
  const releases: Parameters<SessionPowerTransport["release"]>[0][] = [];
  let failRelease = options.failRelease === true;
  const transport: SessionPowerTransport = {
    acquire(requested) {
      acquisitions.push(requested);
      return options.deferred ? grant.promise : Promise.resolve({ leaseId: `lease-${acquisitions.length}` });
    },
    async release(details) {
      releases.push(details);
      if (failRelease) throw new Error("synthetic release failure");
    },
  };
  const provider = createRemotePowerProvider({
    session,
    qualityConnection: session.qualityConnection,
    transportEpoch: session.transportEpoch,
    consent,
    remote,
    transport,
  });
  function selected() {
    return selectSessionServices(session, provider.getSnapshot());
  }
  function controller(): SessionPowerController | undefined {
    const services = selected();
    return services?.powerOwner?.getSnapshot()?.controllerFor(session);
  }
  return {
    session, scope, remote, consent, grant, acquisitions, releases, provider,
    selected, controller,
    allowRelease() { failRelease = false; },
    async hold(leaseId = "lease-1") {
      grant.resolve({ leaseId });
      await controller()!.request();
      assert.equal(controller()!.getSnapshot().phase, "held");
    },
  };
}

test("binds only explicit granted consent for the exact session connection via real services consumer", async () => {
  const f = fixture();
  const services = f.selected();
  assert.equal(services?.session, f.session);
  const controller = services?.powerOwner?.getSnapshot()?.controllerFor(f.session);
  assert.ok(controller);
  assert.deepEqual(controller.getSnapshot(), {
    availability: "allowed", phase: "idle",
    hostPower: { percent: 42, state: "charging" },
  });
  assert.equal(remotePowerControlState(controller.getSnapshot()).requestEnabled, true);
  await controller.request();
  assert.equal(controller.getSnapshot().phase, "held");
  assert.deepEqual(f.acquisitions, [f.scope]);
  assert.equal(remotePowerControlState(controller.getSnapshot()).cancelVisible, true);
  await controller.cancel();
  assert.deepEqual(f.releases, [{ scope: f.scope, leaseId: "lease-1" }]);
  assert.equal(controller.getSnapshot().phase, "idle");
  await f.provider.stop();
  assert.equal(f.selected(), null);
});

test("missing, ungranted and mismatched consent stays unbound and never dispatches", async () => {
  const candidates: unknown[] = [
    null,
    { granted: false },
    { granted: true, scope: { ownerId: "owner", sessionId: "other", deviceId: "host", connectionEpoch: 1 } },
    { granted: true, scope: { ownerId: "owner", sessionId: "session", deviceId: "host", connectionEpoch: 2 } },
    { granted: true, scope: { ownerId: " ", sessionId: "session", deviceId: "host", connectionEpoch: 1 } },
  ];
  for (const bad of candidates) {
    const session = makeSession();
    const scope = { ownerId: "owner", sessionId: "session", deviceId: "host", connectionEpoch: 1 };
    const remote = makeRemote(scope);
    const acquisitions: SessionPowerScope[] = [];
    const provider = createRemotePowerProvider({
      session, qualityConnection: session.qualityConnection, transportEpoch: session.transportEpoch,
      consent: bad as RemotePowerConsent | null, remote,
      transport: {
        async acquire(requested) { acquisitions.push(requested); return { leaseId: "unexpected" }; },
        async release() { assert.fail("unexpected release"); },
      },
    });
    const selected = selectSessionServices(session, provider.getSnapshot());
    assert.equal(selected?.powerOwner, undefined);
    await provider.stop();
    assert.deepEqual(acquisitions, []);
    assert.equal(remote.listeners.size, 0);
  }
});

test("connection or epoch replacement releases the grant and invalidates the old provider", async () => {
  const f = fixture();
  const controller = f.controller()!;
  await controller.request();
  assert.equal(controller.getSnapshot().phase, "held");
  f.session.transportEpoch = 2;
  f.session.notify();
  await settle();
  assert.deepEqual(f.releases, [{ scope: f.scope, leaseId: "lease-1" }]);
  assert.equal(f.selected(), null);
  assert.equal(f.provider.getSnapshot(), null);
  assert.equal(controller.getSnapshot().availability, "disconnected");
  await f.provider.stop();
  assert.equal(f.remote.listeners.size, 0);
  assert.equal(f.consent.listeners.size, 0);
  assert.equal(f.session.listeners.size, 0);

  const replacement = fixture({ epoch: 2 });
  assert.equal(replacement.controller()?.getSnapshot().availability, "allowed");
  await replacement.provider.stop();
});

test("consent loss and remote revocation clean up held leases without local battery fallback", async () => {
  const f = fixture();
  const controller = f.controller()!;
  await controller.request();
  assert.equal(controller.getSnapshot().phase, "held");
  f.consent.set({ granted: false, scope: f.scope });
  await settle();
  assert.deepEqual(f.releases, [{ scope: f.scope, leaseId: "lease-1" }]);
  assert.equal(f.selected()?.powerOwner, undefined);
  assert.equal(f.remote.listeners.size, 1);

  const again = fixture();
  const second = again.controller()!;
  await second.request();
  again.remote.set({
    scope: again.scope, access: "revoked", hostPlatform: "Macos", negotiatedSleepHold: true,
    hostPower: { percent: 91, state: "battery" },
  });
  await settle();
  assert.deepEqual(again.releases, [{ scope: again.scope, leaseId: "lease-1" }]);
  assert.deepEqual(second.getSnapshot(), { availability: "revoked", phase: "idle", hostPower: undefined });
  assert.equal(again.selected()?.powerOwner !== undefined, true);
  assert.equal(remotePowerControlState(second.getSnapshot()).hostPowerVisible, false);
  await f.provider.stop();
  await again.provider.stop();
});

test("remaining on one live connection after non-live detach rebinds fresh without stale grants", async () => {
  const f = fixture();
  const first = f.controller()!;
  await first.request();
  f.session.state = "connecting";
  f.session.notify();
  await settle();
  assert.deepEqual(f.releases, [{ scope: f.scope, leaseId: "lease-1" }]);
  assert.equal(f.selected(), null);
  f.session.state = "live";
  f.session.notify();
  const second = f.controller()!;
  assert.ok(second && second !== first);
  assert.equal(second.getSnapshot().availability, "allowed");
  assert.equal(second.getSnapshot().phase, "idle");
  await f.provider.stop();
});

test("stop ends the live binding, waits for a late grant and retains failed releases for retry", async () => {
  const pending = fixture({ deferred: true });
  const pendingController = pending.controller()!;
  const request = pendingController.request();
  const stopping = pending.provider.stop();
  const repeated = pending.provider.stop();
  assert.equal(repeated, stopping);
  assert.equal(pending.provider.getSnapshot(), null);
  assert.equal(pending.session.listeners.size, 0);
  assert.equal(pending.remote.listeners.size, 0);
  assert.equal(pending.consent.listeners.size, 0);
  pending.grant.resolve({ leaseId: "late" });
  assert.equal(await stopping, true);
  await request;
  assert.deepEqual(pending.releases, [{ scope: pending.scope, leaseId: "late" }]);
  assert.equal(pendingController.getSnapshot().availability, "disconnected");
  await pendingController.request();
  assert.deepEqual(pending.acquisitions, [pending.scope]);

  const failing = fixture({ failRelease: true });
  const failedController = failing.controller()!;
  await failedController.request();
  assert.equal(await failing.provider.stop(), false);
  assert.equal(failing.provider.getSnapshot(), null);
  failing.allowRelease();
  assert.equal(await failing.provider.retryRelease(), true);
  assert.deepEqual(failing.releases.map(receipt => receipt.leaseId), ["lease-1", "lease-1"]);
});

test("provider reads only remote host power and never local battery APIs", async () => {
  const source = readFileSync(new URL("../src/lib/remote-power-provider.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /navigator|getBattery|local-power|localPower/);
  const f = fixture();
  assert.equal(f.controller()?.getSnapshot().hostPower?.percent, 42);
  f.remote.set({
    scope: f.scope, access: "allowed", hostPlatform: "Windows", negotiatedSleepHold: true,
    hostPower: { percent: 13, state: "pluggedIn" },
  });
  assert.deepEqual(f.controller()?.getSnapshot().hostPower, { percent: 13, state: "pluggedIn" });
  await f.provider.stop();
});
