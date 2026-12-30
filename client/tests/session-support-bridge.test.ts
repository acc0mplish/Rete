import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createSyntheticSupportBridge, type SyntheticSupportCallbacks,
} from "../src/lib/session-support-bridge.ts";
import type { SupportStop } from "../src/lib/session-support-state.ts";
import type { VisibilitySession } from "../src/lib/session-visibility.ts";

const flush = async () => { await Promise.resolve(); await Promise.resolve(); };
function fixture(extra: Partial<VisibilitySession> = {}) {
  const calls: string[] = [];
  const session: VisibilitySession = {
    id: "desktop", kind: "desktop", server: "primary.example:443", code: "123456", hostKey: "ab".repeat(32),
    sid: 7, transportEpoch: 1, state: "live", closedReason: null, mode: "desktop", initialMode: "desktop",
    viewOnly: false, viewOnlyLocked: false, viewOnlyPending: false, displays: [{ index: 0, name: "Screen 0" }],
    shown: [0], currentDisplay: 0, allDisplays: false, scaleMode: "native", zoom: 1.5, application: false, appWindow: null,
    setInteractive(value) { calls.push(value ? "interactive:true" : "interactive:false"); },
    setVisible(value) { calls.push(value ? "visible:true" : "visible:false"); },
    setForeground(value) { calls.push(value ? "foreground:true" : "foreground:false"); },
    ...extra,
  };
  return { session, calls };
}
type Call = { key: string; id?: string; stop: SupportStop };
function controlled() {
  const calls: Call[] = [];
  const queues = new Map<string, Array<PromiseWithResolvers<unknown>>>();
  const observations: boolean[] = [];
  let bridge: ReturnType<typeof createSyntheticSupportBridge> | undefined;
  function call(key: string, stop: SupportStop, id?: string) {
    observations.push(bridge?.getSnapshot().reentryAllowed ?? false);
    calls.push({ key, id, stop });
    const deferred = Promise.withResolvers<unknown>();
    queues.set(key, [...(queues.get(key) ?? []), deferred]); return deferred.promise;
  }
  const callbacks: SyntheticSupportCallbacks = {
    clientStop: ({ stop }) => call("client", stop),
    hostStop: ({ stop }) => call("host", stop),
    releaseGrant: ({ stop, grantId }) => call("grant:" + grantId, stop, grantId),
    releasePowerHold: ({ stop, powerHoldId }) => call("powerHold:" + powerHoldId, stop, powerHoldId),
  };
  return {
    callbacks, calls, observations,
    attach(created: ReturnType<typeof createSyntheticSupportBridge>) { bridge = created; },
    resolve(key: string, value: unknown) {
      const next = queues.get(key)?.shift();
      assert.ok(next, "missing callback " + key);
      next.resolve(value);
    },
    reject(key: string, error: unknown) {
      const next = queues.get(key)?.shift();
      assert.ok(next, "missing callback " + key);
      next.reject(error);
    },
    count(key?: string) { return key === undefined ? calls.length : calls.filter(call => call.key === key).length; },
  };
}

test("disabled opt-in bridge is inert and never touches the session or callbacks", () => {
  const { session, calls } = fixture();
  const fake = controlled();
  const bridge = createSyntheticSupportBridge(session, { enabled: false, callbacks: fake.callbacks });
  fake.attach(bridge);
  assert.equal(bridge.hide(), null);
  assert.deepEqual(calls, []);
  assert.deepEqual([bridge.getSnapshot().enabled, bridge.getSnapshot().phase], [false, "unbound"]);
  assert.equal(bridge.acquireGrant("g"), false);
  assert.equal(bridge.acquirePowerHold("h"), false);
  assert.equal(bridge.requestStop(), null);
  assert.equal(bridge.retryStop(), false);
  assert.equal(bridge.canReenter(), true);
  assert.equal(fake.count(), 0);
});
test("hiding uses prepareHiddenSession and releases input without changing host presence", () => {
  const { session, calls } = fixture();
  const fake = controlled();
  const bridge = createSyntheticSupportBridge(session, {
    enabled: true, callbacks: fake.callbacks, createStopId: () => "stop-1",
  });
  fake.attach(bridge);
  let notified = 0;
  bridge.subscribe(() => { notified++; });
  const initial = bridge.getSnapshot();
  assert.equal(initial.phase, "present");
  assert.equal(initial.binding?.epoch, 1);
  assert.deepEqual(initial.binding?.identity, {
    id: "desktop", kind: "desktop", server: "primary.example:443", code: "123456",
    hostKey: "ab".repeat(32), sid: 7, transportEpoch: 1,
  });
  assert.equal(bridge.hide()?.id, "desktop");
  assert.deepEqual(calls, ["interactive:false", "visible:false", "foreground:false"]);
  const hidden = bridge.getSnapshot();
  assert.deepEqual([hidden.hidden, hidden.phase, hidden.hostPresence, hidden.reentryAllowed],
    [true, "present", "present", true]);
  assert.ok(notified > 0);
  assert.equal(fake.count(), 0);
});
test("stop atomically blocks reentry and stays ending until both endpoints, grants and holds report", async () => {
  const { session } = fixture();
  const fake = controlled();
  const bridge = createSyntheticSupportBridge(session, {
    enabled: true, callbacks: fake.callbacks, createStopId: () => "stop-1",
  });
  fake.attach(bridge);
  assert.equal(bridge.acquireGrant("grant-1"), true);
  assert.equal(bridge.acquireGrant("grant-1"), false);
  assert.equal(bridge.acquirePowerHold("hold-1"), true);
  const stop = bridge.requestStop()!;
  assert.deepEqual([stop.id, stop.bindingEpoch], ["stop-1", 1]);
  assert.deepEqual([...stop.pending], ["client", "host", "grant:grant-1", "powerHold:hold-1"]);
  const ending = bridge.getSnapshot();
  assert.deepEqual([ending.phase, ending.reentryAllowed, ending.hostPresence], ["ending", false, "present"]);
  assert.equal(bridge.canReenter(), false);
  assert.deepEqual(fake.observations, [false, false, false, false]);
  assert.equal(fake.count(), 4);
  assert.deepEqual([fake.calls[0].stop.id, fake.calls[0].stop.bindingEpoch], ["stop-1", 1]);
  assert.equal(bridge.requestStop()!.id, "stop-1");
  assert.equal(fake.count(), 4);
  fake.resolve("client", "client-r"); await flush();
  let snapshot = bridge.getSnapshot();
  assert.deepEqual(snapshot.stop!.endpoints, { client: "ended", host: "ending" });
  assert.deepEqual([snapshot.phase, snapshot.stop!.receipts.client, snapshot.hostPresence],
    ["ending", "client-r", "present"]);
  fake.resolve("grant:grant-1", "grant-r"); await flush();
  fake.resolve("powerHold:hold-1", "hold-r"); await flush();
  snapshot = bridge.getSnapshot();
  assert.deepEqual([snapshot.phase, snapshot.stop!.endpoints.host, snapshot.reentryAllowed],
    ["ending", "ending", false]);
  fake.resolve("host", "host-r"); await flush();
  snapshot = bridge.getSnapshot();
  assert.deepEqual([snapshot.phase, snapshot.hostPresence, snapshot.reentryAllowed, snapshot.stop!.state],
    ["ended", "absent", false, "ended"]);
  assert.deepEqual(snapshot.stop!.pending, []);
  assert.deepEqual(snapshot.stop!.receipts, {
    client: "client-r", host: "host-r", grants: { "grant-1": "grant-r" }, powerHolds: { "hold-1": "hold-r" },
  });
  assert.deepEqual([bridge.canReenter(), bridge.retryStop(), fake.count()], [false, false, 4]);
});
test("a failed receipt stays ending, retry reissues only pending evidence, and other sessions are isolated", async () => {
  const a = fixture({ id: "desktop-a", code: "111111" });
  const b = fixture({ id: "desktop-b", code: "222222" });
  const fa = controlled(), fb = controlled();
  const ba = createSyntheticSupportBridge(a.session, { enabled: true, callbacks: fa.callbacks, createStopId: () => "stop-a" });
  const bb = createSyntheticSupportBridge(b.session, { enabled: true, callbacks: fb.callbacks, createStopId: () => "stop-b" });
  fa.attach(ba); fb.attach(bb);
  assert.equal(ba.acquireGrant("g"), true);
  const stop = ba.requestStop()!;
  fa.resolve("client", "cr"); await flush();
  fa.resolve("grant:g", "gr"); await flush();
  fa.reject("host", Error("synthetic host failure")); await flush();
  let snapshot = ba.getSnapshot();
  assert.deepEqual([snapshot.phase, snapshot.stop!.state, snapshot.stop!.endpoints.host, snapshot.reentryAllowed],
    ["ending", "pending", "ending", false]);
  assert.equal(fa.count("host"), 1);
  assert.equal(ba.retryStop(), true);
  assert.equal(fa.count("host"), 2);
  assert.equal(ba.retryStop(), true);
  assert.equal(fa.count("host"), 2);
  const other = bb.getSnapshot();
  assert.deepEqual([other.phase, other.reentryAllowed, other.hostPresence, fb.count()],
    ["present", true, "present", 0]);
  fa.resolve("host", "hr"); await flush();
  snapshot = ba.getSnapshot();
  assert.deepEqual([snapshot.phase, snapshot.stop!.receipts.host], ["ended", "hr"]);
  assert.equal(bb.getSnapshot().phase, "present");
  assert.equal(ba.requestStop()!.id, stop.id);
  assert.equal(fa.count(), 4);
});
test("late replies across reconnect and ABA stay stale while duplicate-id sessions remain independent", async () => {
  const { session } = fixture();
  const fake = controlled();
  const bridge = createSyntheticSupportBridge(session, { enabled: true, callbacks: fake.callbacks, createStopId: () => "stop-1" });
  fake.attach(bridge);
  const other = fixture();
  const fakeOther = controlled();
  const otherBridge = createSyntheticSupportBridge(other.session, { enabled: true, callbacks: fakeOther.callbacks, createStopId: () => "stop-1" });
  fakeOther.attach(otherBridge);
  const stop = bridge.requestStop()!;
  const stopOther = otherBridge.requestStop()!;
  assert.deepEqual([stop.id, stop.bindingEpoch], [stopOther.id, stopOther.bindingEpoch]);
  session.sid = 8;
  assert.deepEqual([bridge.canReenter(), bridge.getSnapshot().binding?.epoch], [false, 2]);
  session.sid = 7;
  assert.deepEqual([bridge.canReenter(), bridge.getSnapshot().binding?.epoch], [false, 3]);
  fake.resolve("client", "late-client"); await flush();
  fake.resolve("host", "late-host"); await flush();
  const snapshot = bridge.getSnapshot();
  assert.deepEqual([snapshot.phase, snapshot.reentryAllowed], ["ending", false]);
  assert.deepEqual(snapshot.stop!.endpoints, { client: "ending", host: "ending" });
  assert.deepEqual(snapshot.stop!.receipts, { client: null, host: null, grants: {}, powerHolds: {} });
  assert.equal(bridge.retryStop(), false);
  assert.equal(fake.count(), 2);
  const independent = otherBridge.getSnapshot();
  assert.equal(independent.phase, "ending");
  assert.deepEqual(independent.stop!.receipts, { client: null, host: null, grants: {}, powerHolds: {} });
  fakeOther.resolve("client", "other-client"); await flush();
  fakeOther.resolve("host", "other-host"); await flush();
  assert.deepEqual([otherBridge.getSnapshot().phase, bridge.getSnapshot().phase], ["ended", "ending"]);
});
