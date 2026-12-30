import assert from "node:assert/strict";
import { test } from "node:test";
import { createSyntheticSupportBridge, type SupportStopCall } from "../src/lib/session-support-bridge.ts";
import {
  createSupportSessionState, supportIdentity, supportStopIsCurrent,
} from "../src/lib/session-support-state.ts";

const desktop = (extra: Record<string, unknown> = {}) => ({
  id: "desktop", kind: "desktop", server: "primary.example:443", code: "123456",
  hostKey: "ab".repeat(32), sid: 7, transportEpoch: 1, ...extra,
});
function attached(extra: Record<string, unknown> = {}) {
  const target = desktop(extra);
  const state = createSupportSessionState({ createStopId: () => "stop-1" });
  assert.equal(state.bind(target, supportIdentity(target)), true);
  return { target, state };
}

test("support identity requires a complete actual desktop binding and is frozen", () => {
  for (const invalid of [
    null, { ...desktop(), kind: "terminal" }, desktop({ server: "" }), desktop({ code: " " }),
    desktop({ hostKey: "" }), desktop({ sid: null }), desktop({ sid: -1 }), desktop({ sid: 1.5 }),
    desktop({ transportEpoch: Number.NaN }), desktop({ transportEpoch: -1 }),
  ]) assert.equal(supportIdentity(invalid), null);
  const source = desktop();
  const identity = supportIdentity(source)!;
  assert.deepEqual(identity, {
    id: "desktop", kind: "desktop", server: "primary.example:443", code: "123456",
    hostKey: "ab".repeat(32), sid: 7, transportEpoch: 1,
  });
  source.sid = 9;
  assert.equal(identity.sid, 7);
  assert.equal(Object.isFrozen(identity), true);
  assert.equal(supportIdentity(desktop({ transportEpoch: undefined }))?.transportEpoch, null);
});

test("unbound state rejects stop and grants until a desktop identity is bound", () => {
  const state = createSupportSessionState();
  assert.equal(state.getSnapshot().phase, "unbound");
  assert.equal(state.getSnapshot().reentryAllowed, false);
  assert.equal(state.requestStop(), null);
  assert.equal(state.addGrant("grant"), false);
  const target = desktop();
  state.bind(target, supportIdentity(target));
  assert.equal(state.getSnapshot().phase, "present");
  assert.equal(state.getSnapshot().reentryAllowed, true);
  state.bind(target, null);
  assert.equal(state.getSnapshot().phase, "unbound");
  assert.equal(state.getSnapshot().binding, null);
  assert.equal(state.getSnapshot().hostPresence, "absent");
});

test("stop atomically disables reentry and completes only with every explicit receipt", () => {
  const { state } = attached();
  assert.equal(state.getSnapshot().hostPresence, "present");
  assert.equal(state.addGrant("grant-1"), true);
  assert.equal(state.addGrant("grant-1"), false);
  assert.equal(state.addPowerHold("hold-1"), true);
  assert.equal(state.addPowerHold("grant-1"), false);
  assert.deepEqual(state.getSnapshot().temporaryGrants, ["grant-1"]);
  assert.deepEqual(state.getSnapshot().powerHolds, ["hold-1"]);
  const stop = state.requestStop()!;
  assert.deepEqual([stop.id, stop.bindingEpoch, stop.state], ["stop-1", 1, "pending"]);
  assert.deepEqual([...stop.pending], ["client", "host", "grant:grant-1", "powerHold:hold-1"]);
  assert.deepEqual(stop.endpoints, { client: "ending", host: "ending" });
  assert.equal(state.getSnapshot().phase, "ending");
  assert.equal(state.getSnapshot().reentryAllowed, false);
  assert.equal(state.getSnapshot().hostPresence, "present");
  assert.equal(state.requestStop()!.id, "stop-1");
  assert.equal(state.addGrant("late"), false);
  assert.equal(supportStopIsCurrent(state.getSnapshot()), true);

  assert.equal(state.receiveClientStop(stop, "").accepted, false);
  assert.deepEqual(state.receiveGrantRelease(stop, "unknown", "r"), { accepted: false, reason: "unknown-grant" });
  assert.deepEqual(state.receivePowerHoldRelease(stop, "unknown", "r"), { accepted: false, reason: "unknown-hold" });
  assert.deepEqual(state.receiveClientStop(stop, "client-r"), { accepted: true, changed: true });
  assert.deepEqual(state.receiveClientStop(stop, "client-r"), { accepted: true, changed: false });
  assert.deepEqual(state.receiveClientStop(stop, "other-r"), { accepted: false, reason: "conflict" });
  assert.equal(state.getSnapshot().stop!.endpoints.client, "ended");
  assert.equal(state.getSnapshot().phase, "ending");
  assert.equal(state.receiveHostStop({ ...stop, id: "other" }, "host-r").reason, "unknown-stop");
  assert.equal(state.receiveHostStop(stop, "host-r").accepted, true);
  assert.equal(state.getSnapshot().hostPresence, "absent");
  assert.equal(state.getSnapshot().stop!.endpoints.host, "ended");
  assert.equal(state.getSnapshot().phase, "ending");
  assert.equal(state.receiveGrantRelease(stop, "grant-1", "grant-r").accepted, true);
  assert.deepEqual(state.getSnapshot().temporaryGrants, []);
  assert.deepEqual(state.getSnapshot().powerHolds, ["hold-1"]);
  assert.equal(state.getSnapshot().phase, "ending");
  assert.equal(state.getSnapshot().stop!.pending[0], "powerHold:hold-1");
  assert.equal(state.receivePowerHoldRelease(stop, "hold-1", "hold-r").accepted, true);
  const done = state.getSnapshot();
  assert.equal(done.phase, "ended");
  assert.deepEqual([done.temporaryGrants, done.powerHolds], [[], []]);
  assert.equal(done.stop!.state, "ended");
  assert.deepEqual(done.stop!.pending, []);
  assert.equal(done.reentryAllowed, false);
  assert.deepEqual(done.stop!.receipts, {
    client: "client-r", host: "host-r",
    grants: { "grant-1": "grant-r" }, powerHolds: { "hold-1": "hold-r" },
  });
  assert.equal(state.receiveClientStop(stop, "client-r").accepted, true);
});

test("reconnect, replacement and ABA make old stop replies stale and keep ending", () => {
  const { target, state } = attached();
  const stop = state.requestStop()!;
  target.sid = 8;
  state.bind(target, supportIdentity(target));
  let snapshot = state.getSnapshot();
  assert.equal(snapshot.phase, "ending");
  assert.equal(snapshot.reentryAllowed, false);
  assert.equal(snapshot.binding?.epoch, 2);
  assert.equal(supportStopIsCurrent(snapshot), false);
  assert.deepEqual(state.receiveHostStop(stop, "late-host"), { accepted: false, reason: "stale" });
  target.sid = 7;
  state.bind(target, supportIdentity(target));
  snapshot = state.getSnapshot();
  assert.equal(snapshot.binding?.epoch, 3);
  assert.equal(supportStopIsCurrent(snapshot), false);
  assert.equal(state.receiveHostStop(stop, "aba-host").reason, "stale");
  assert.equal(state.getSnapshot().stop!.state, "pending");
  const replacement = desktop();
  state.bind(replacement, supportIdentity(replacement));
  assert.equal(state.getSnapshot().binding?.epoch, 4);
  assert.equal(state.receiveClientStop(stop, "late-client").reason, "stale");
  assert.equal(state.getSnapshot().phase, "ending");
  assert.equal(state.requestStop()!.id, stop.id);
});

test("a fresh present binding without obligations starts a new epoch", () => {
  const { target, state } = attached();
  const replacement = desktop({ hostKey: "cd".repeat(32) });
  state.bind(replacement, supportIdentity(replacement));
  const snapshot = state.getSnapshot();
  assert.equal(snapshot.phase, "present");
  assert.equal(snapshot.binding?.epoch, 2);
  assert.equal(snapshot.binding?.identity.hostKey, "cd".repeat(32));
  assert.deepEqual(snapshot.temporaryGrants, []);
  assert.equal(snapshot.stop, null);
  assert.equal(snapshot.reentryAllowed, true);
  target.sid = 99;
  assert.equal(state.bind(target, supportIdentity(target)), true);
  state.bind(target, supportIdentity(target));
  assert.equal(state.getSnapshot().binding?.epoch, 3);
});

test("stable missing identity does not recursively notify snapshot readers", () => {
  const session = desktop({ sid: null });
  const unused = async () => assert.fail("unexpected stop");
  const bridge = createSyntheticSupportBridge(session, { enabled: true, callbacks: {
    clientStop: unused, hostStop: unused, releaseGrant: unused, releasePowerHold: unused,
  } });
  let count = 0;
  bridge.subscribe(() => { if (++count < 3) bridge.getSnapshot(); });
  assert.equal(bridge.getSnapshot().binding, null);
  assert.equal(bridge.canReenter(), false);
  assert.equal(count, 1);
});

test("disconnect and ABA pin release callbacks to the owner and block reentry", async () => {
  const session = desktop();
  const calls: SupportStopCall[] = [];
  const record = async (call: SupportStopCall) => { calls.push(call); return "ok"; };
  const hold = Promise.withResolvers<string>();
  const bridge = createSyntheticSupportBridge(session, { enabled: true, callbacks: {
    clientStop: record, hostStop: record, releaseGrant: record,
    releasePowerHold: call => { calls.push(call); return hold.promise; },
  } });
  assert.ok(bridge.acquireGrant("__proto__"));
  assert.ok(bridge.acquirePowerHold("constructor"));
  for (const sid of [-1, 8, 7, 9]) {
    session.sid = sid;
    assert.equal(bridge.canReenter(), false);
    assert.equal(bridge.acquireGrant("new"), false);
  }
  assert.equal(bridge.requestStop()?.bindingEpoch, 1);
  await Promise.resolve();
  assert.equal(calls.length, 4);
  assert.ok(calls.every(call => call.target.sid === 7 && call.stop.identity.sid === 7));
  const pending = bridge.getSnapshot().stop!;
  assert.deepEqual(pending.pending, ["powerHold:constructor"]);
  assert.ok(Object.hasOwn(pending.receipts.grants, "__proto__"));
  assert.equal(pending.receipts.grants["__proto__"], "ok");
  assert.equal(bridge.canReenter(), false);
  hold.resolve("released");
  await Promise.resolve();
  assert.equal(bridge.getSnapshot().phase, "ended");
});

test("replacement before stop keeps the old host receipt separate from live presence", () => {
  const { target, state } = attached();
  assert.ok(state.addGrant("old"));
  target.sid = 8;
  state.bind(target, supportIdentity(target));
  const stop = state.requestStop()!;
  assert.equal(stop.identity.sid, 7);
  assert.ok(state.receiveHostStop(stop, "old-host").accepted);
  assert.deepEqual(state.getSnapshot().stop?.pending, ["client", "grant:old"]);
  for (const sid of [8, 9, -1, 7, 8]) {
    target.sid = sid;
    state.bind(target, supportIdentity(target));
    const live = state.getSnapshot();
    assert.equal(live.binding?.identity.sid, sid < 0 ? undefined : sid);
    assert.equal(live.hostPresence, sid < 0 ? "absent" : "present");
    assert.equal(supportStopIsCurrent(live), false);
    assert.deepEqual(live.temporaryGrants, ["old"]);
  }
  assert.ok(state.receiveClientStop(stop, "old-client").accepted);
  assert.ok(state.receiveGrantRelease(stop, "old", "released").accepted);
  assert.equal(state.getSnapshot().hostPresence, "present");
});

test("after stop, reconnect permits only matching old resource releases", () => {
  const { target, state } = attached();
  assert.ok(state.addPowerHold("__proto__"));
  const stop = state.requestStop()!;
  state.bind(target, null);
  assert.equal(state.receiveHostStop(stop, "stale").accepted, false);
  assert.equal(state.receivePowerHoldRelease({ ...stop, bindingEpoch: 2 }, "__proto__", "bad").accepted, false);
  assert.ok(state.receivePowerHoldRelease(stop, "__proto__", "ok").accepted);
  assert.deepEqual(state.getSnapshot().stop!.pending, ["client", "host"]);
});
