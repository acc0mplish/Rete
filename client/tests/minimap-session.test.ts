import assert from "node:assert/strict";
import test from "node:test";
import { createSyntheticCaptureCapability, syntheticCaptureGrant } from "../src/lib/capture-access.ts";
import { bindMinimapApproval, type SessionMinimapApproval } from "../src/lib/minimap-session.ts";

type Session = Parameters<typeof bindMinimapApproval>[0];
type Store = Parameters<typeof bindMinimapApproval>[1];

function signal() {
  const listeners = new Set<() => void>();
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit() { for (const listener of [...listeners]) listener(); },
    count: () => listeners.size,
  };
}

function fixture() {
  const canvas = { width: 960, height: 540 } as HTMLCanvasElement;
  let received = canvas;
  const screen = { contains: (node: unknown) => node === received } as HTMLDivElement;
  const events = signal();
  const values = {
    id: "same-id", state: "live", qualityConnection: 7, screen, zoom: 2, scaleMode: "native",
    subscribe: events.subscribe,
  };
  const session = values as unknown as Session;
  const state = { view: session.id, sessions: [session], parkedTabs: [], consoleHidden: false };
  const storeEvents = signal();
  const store = { get: () => state, subscribe: storeEvents.subscribe } as unknown as Store;
  const scope = { sessionId: session.id, surfaceId: "same-surface", grantId: "explicit" };
  const policyEvents = signal();
  const policy = {
    active: true, scope, canvas, captureConsent: "allow", captureModule: "allow",
    copyModule: "allow", copyPolicy: "allow", protection: "clear",
  } as const;
  const capability = createSyntheticCaptureCapability({
    scope, canvas, current: () => policy, subscribe: policyEvents.subscribe,
  });
  const original: SessionMinimapApproval = {
    session, screen, canvas, epoch: 7,
    approval: { sessionId: scope.sessionId, surfaceId: scope.surfaceId, capability },
  };
  let snapshot: SessionMinimapApproval | undefined = original;
  const providerEvents = signal();
  const provider = { getSnapshot: () => snapshot, subscribe: providerEvents.subscribe };
  return {
    bind: (s = session, entry = original) => bindMinimapApproval(s, store, provider, entry),
    values, state, storeEvents, events, policy, policyEvents, providerEvents, original,
    publish(next?: SessionMinimapApproval) { snapshot = next; providerEvents.emit(); },
    replaceCanvas() { received = {} as HTMLCanvasElement; },
  };
}

test("requires exact session identity even when ID, epoch, screen and canvas are shared", () => {
  const f = fixture();
  const replacement = { ...f.values } as unknown as Session;
  assert.ok(f.bind());
  f.state.sessions = [replacement];
  assert.equal(f.bind(replacement), undefined);
  assert.equal(f.bind(), undefined);
});

test("requires current approval, epoch, surface and registered canvas", () => {
  const f = fixture();
  const { original } = f;
  for (const invalid of [
    { ...original, epoch: 6 },
    { ...original, approval: { ...original.approval, surfaceId: "other-surface" } },
    { ...original, canvas: {} as HTMLCanvasElement },
    { ...original, approval: { ...original.approval, capability: {} as typeof original.approval.capability } },
  ]) {
    f.publish(invalid);
    assert.equal(f.bind(original.session, invalid), undefined);
  }
  f.publish();
  assert.equal(f.bind(), undefined);
});

test("rejects surface and transport epoch changes, including A-B-A, on reused objects", () => {
  const withEpochs = () => {
    const f = fixture();
    const reused = f.values as unknown as Record<string, unknown>;
    reused.surfaceEpoch = 11;
    reused.transportEpoch = 23;
    return { f, reused };
  };
  for (const [field, other] of [["surfaceEpoch", 12], ["transportEpoch", 24]] as const) {
    const { f, reused } = withEpochs();
    const approval = f.bind();
    assert.ok(approval);
    const grant = syntheticCaptureGrant(approval.capability);
    assert.ok(grant);
    let revoked = 0;
    const off = grant.subscribe(() => revoked++);
    assert.equal(grant.current(), f.policy);
    reused[field] = other;
    f.events.emit();
    reused[field] = field === "surfaceEpoch" ? 11 : 23;
    f.events.emit();
    assert.equal(revoked, 1);
    assert.equal(grant.current(), undefined);
    off();
    for (const events of [f.events, f.storeEvents, f.providerEvents, f.policyEvents]) assert.equal(events.count(), 0);
    // Reusing the old provider snapshot must not relabel the original approval.
    assert.equal(f.bind(), undefined);
  }
});

test("rejects an old snapshot after restarted epochs on remount or render", () => {
  const { f, reused } = (() => {
    const f = fixture();
    const reused = f.values as unknown as Record<string, unknown>;
    reused.surfaceEpoch = 11;
    reused.transportEpoch = 23;
    return { f, reused };
  })();
  assert.ok(f.bind());
  reused.transportEpoch = 24;
  assert.equal(f.bind(), undefined);
  reused.transportEpoch = 23;
  // Even A-B-A with no subscription cannot relabel the same provider snapshot.
  assert.equal(f.bind(), undefined);
});

test("withdraws the live binding and releases all listeners", () => {
  for (const withdraw of [
    (f: ReturnType<typeof fixture>) => f.publish(),
    (f: ReturnType<typeof fixture>) => { f.values.qualityConnection++; f.events.emit(); },
    (f: ReturnType<typeof fixture>) => { f.state.consoleHidden = true; f.storeEvents.emit(); },
    (f: ReturnType<typeof fixture>) => { f.replaceCanvas(); f.events.emit(); },
  ]) {
    const f = fixture();
    const approval = f.bind();
    assert.ok(approval);
    const grant = syntheticCaptureGrant(approval.capability);
    assert.ok(grant);
    let revoked = 0;
    const off = grant.subscribe(() => revoked++);
    assert.equal(grant.current(), f.policy);
    withdraw(f);
    assert.equal(revoked, 1);
    assert.equal(grant.current(), undefined);
    off();
    for (const events of [f.events, f.storeEvents, f.providerEvents, f.policyEvents]) assert.equal(events.count(), 0);
  }
});
