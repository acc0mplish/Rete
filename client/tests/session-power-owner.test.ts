import assert from "node:assert/strict";
import test from "node:test";
import { bindSessionPower } from "../src/lib/session-power-binding.ts";
import { createSessionPowerOwner } from "../src/lib/session-power-owner.ts";
import type { SessionPowerAuthorityState } from "../src/lib/session-power-policy.ts";

function fixture(epoch: number, session = { id: "same" }) {
  const scope = { ownerId: "owner", sessionId: session.id, deviceId: "host", connectionEpoch: epoch };
  const state: SessionPowerAuthorityState = {
    scope, access: "allowed", hostPlatform: "Macos", negotiatedSleepHold: true,
  };
  const observers = new Set<() => void>();
  const grant = Promise.withResolvers<{ leaseId: string }>();
  const releases: string[] = [];
  let failRelease = false;
  const binding = bindSessionPower(session, scope, {
    read: () => state,
    subscribe(listener) {
      observers.add(listener);
      return () => observers.delete(listener);
    },
  }, {
    acquire: () => grant.promise,
    async release({ scope: releasedScope, leaseId }) {
      assert.deepEqual(releasedScope, scope);
      releases.push(leaseId);
      if (failRelease) throw new Error("Synthetic ambiguous release");
    },
  })!;
  return {
    session, binding, observers, grant, releases,
    controller: binding.controllerFor(session)!,
    failRelease(value: boolean) { failRelease = value; },
  };
}

test("view subscriptions do not own the grant and replacement drains a late reply", async () => {
  const first = fixture(1);
  const second = fixture(2);
  const owner = createSessionPowerOwner();
  assert.equal(owner.getSnapshot(), null);
  assert.equal(bindSessionPower(first.session, {
    ownerId: "owner", sessionId: "same", deviceId: "host", connectionEpoch: 1,
  }), null);
  const snapshots: unknown[] = [];
  const unsubscribe = owner.subscribe(() => snapshots.push(owner.getSnapshot()));
  await owner.replace(first.binding);
  assert.equal(owner.getSnapshot()?.controllerFor(second.session), undefined);
  const request = first.controller.request();
  unsubscribe();
  assert.equal(first.controller.getSnapshot().phase, "requesting");
  const replacement = owner.replace(second.binding);
  assert.equal(first.observers.size, 0);
  assert.equal(first.controller.getSnapshot().phase, "releasing");
  assert.equal(owner.getSnapshot(), second.binding);
  const waiting = Symbol("waiting");
  assert.equal(await Promise.race([replacement, Promise.resolve(waiting)]), waiting);
  first.grant.resolve({ leaseId: "first" });
  assert.equal(await replacement, true);
  await request;
  assert.deepEqual(first.releases, ["first"]);
  assert.deepEqual(second.releases, []);
  assert.deepEqual(snapshots, [first.binding]);
  assert.equal(await owner.end(), true);
  assert.equal(second.observers.size, 0);
  assert.equal(owner.getSnapshot(), null);
});

test("teardown without a toolbar retains an ambiguous release for retry", async () => {
  const peer = fixture(1);
  const owner = createSessionPowerOwner();
  await owner.replace(peer.binding);
  peer.grant.resolve({ leaseId: "held" });
  await peer.controller.request();
  peer.failRelease(true);
  assert.equal(await owner.end(), false);
  assert.equal(owner.getSnapshot(), null);
  assert.equal(peer.observers.size, 0);
  assert.equal(peer.controller.getSnapshot().phase, "releaseFailed");
  await assert.rejects(owner.replace(peer.binding), /fresh session power binding/);
  peer.failRelease(false);
  assert.equal(await owner.retryRelease(), true);
  assert.deepEqual(peer.releases, ["held", "held"]);
  assert.equal(await owner.end(), true);
});

test("terminal state owns cleanup after the last view unsubscribes", async () => {
  const owner = createSessionPowerOwner();
  const first = fixture(1);
  const second = fixture(2);
  function terminal(peer: ReturnType<typeof fixture>) {
    const listeners = new Set<() => void>();
    return Object.assign(peer.session, {
      state: "live",
      listeners,
      subscribe(listener: () => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      disconnect(state: string) {
        this.state = state;
        for (const notify of [...listeners]) notify();
      },
    });
  }
  const one = terminal(first);
  const two = terminal(second);
  await owner.replace(first.binding);
  owner.watch(one);
  owner.watch(one);
  assert.equal(one.listeners.size, 1);
  await owner.replace(second.binding);
  owner.watch(two);
  assert.equal(one.listeners.size, 0);
  assert.equal(first.observers.size, 0);
  one.disconnect("closed");
  assert.equal(owner.getSnapshot(), second.binding);
  second.grant.resolve({ leaseId: "terminal" });
  await second.controller.request();
  const hide = owner.subscribe(() => {});
  hide();
  assert.deepEqual(second.releases, []);
  two.disconnect("closed");
  assert.equal(owner.getSnapshot(), null);
  assert.equal(two.listeners.size, 0);
  assert.equal(second.observers.size, 0);
  assert.equal(await owner.retryRelease(), true);
  assert.deepEqual(second.releases, ["terminal"]);
  await assert.rejects(owner.replace(first.binding), /fresh session power binding/);
});

test("replacement watches a fresh terminal even with no mounted view", async () => {
  const owner = createSessionPowerOwner();
  const listeners = new Set<() => void>();
  const session = {
    state: "live", id: "same",
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const peer = fixture(3, session);
  await owner.replace(peer.binding);
  assert.equal(listeners.size, 1);
  peer.grant.resolve({ leaseId: "hidden" });
  await peer.controller.request();
  session.state = "closed";
  for (const notify of listeners) notify();
  assert.equal(owner.getSnapshot(), null);
  assert.equal(listeners.size, 0);
  assert.equal(peer.observers.size, 0);
  assert.equal(await owner.retryRelease(), true);
  assert.deepEqual(peer.releases, ["hidden"]);
});

function liveSession() {
  const listeners = new Set<() => void>();
  const session = {
    id: "same",
    state: "live",
    qualityConnection: 1,
    transportEpoch: 7,
    viewOnly: false,
    viewOnlyPending: false,
    viewOnlyLocked: false,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return {
    session,
    fire() {
      for (const listener of [...listeners]) listener();
    },
  };
}

test("live quality connection change clears ownership and releases an active lease once", async () => {
  const { session, fire } = liveSession();
  const peer = fixture(7, session);
  const owner = createSessionPowerOwner();
  await owner.replace(peer.binding);
  peer.grant.resolve({ leaseId: "active-quality" });
  await peer.controller.request();
  session.qualityConnection = 2;
  fire();
  assert.equal(session.state, "live");
  assert.equal(owner.getSnapshot(), null);
  assert.equal(await owner.retryRelease(), true);
  assert.deepEqual(peer.releases, ["active-quality"]);
  await assert.rejects(owner.replace(peer.binding), /fresh session power binding/);
});

test("live view-only change clears ownership and releases an active lease once", async () => {
  const { session, fire } = liveSession();
  const peer = fixture(7, session);
  const owner = createSessionPowerOwner();
  await owner.replace(peer.binding);
  peer.grant.resolve({ leaseId: "active-view" });
  await peer.controller.request();
  session.viewOnly = true;
  fire();
  assert.equal(session.state, "live");
  assert.equal(owner.getSnapshot(), null);
  assert.equal(await owner.retryRelease(), true);
  assert.deepEqual(peer.releases, ["active-view"]);
  await assert.rejects(owner.replace(peer.binding), /fresh session power binding/);
});

test("live transport epoch change drops a late grant once and retires the binding", async () => {
  const { session, fire } = liveSession();
  const peer = fixture(7, session);
  const owner = createSessionPowerOwner();
  await owner.replace(peer.binding);
  const request = peer.controller.request();
  assert.equal(peer.controller.getSnapshot().phase, "requesting");
  session.transportEpoch = 8;
  fire();
  assert.equal(session.state, "live");
  assert.equal(owner.getSnapshot(), null);
  peer.grant.resolve({ leaseId: "late-epoch" });
  await request;
  assert.equal(await owner.retryRelease(), true);
  assert.deepEqual(peer.releases, ["late-epoch"]);
  await assert.rejects(owner.replace(peer.binding), /fresh session power binding/);
});
