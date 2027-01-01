import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { viewerFitSessionSource } from "./viewer-fit-session.ts";

const NOW = 1_700_000_000_000;
const noop = () => {};
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));
const settle = async () => {
  for (let i = 0; i < 3; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
};

type Timer = { fn: () => void; ms: number };

function sessionHarness(command?: (cmd: Record<string, unknown>) => Promise<void>) {
  const calls: Record<string, unknown>[] = [];
  const timers = new Map<number, Timer>();
  let nextTimer = 1;
  let now = NOW;
  const sandbox: Record<string, unknown> = {
    performance,
    resolveMonitorSelection: () => ({ selected: null, allDetached: false }),
    setTimeout: (fn: () => void, ms: number) => {
      const id = nextTimer++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id: number) => { timers.delete(id); },
  };
  const Session = vm.runInNewContext(`${viewerFitSessionSource()}\nRemoteSession`, sandbox);
  const session = Object.assign(Object.create(Session.prototype), {
    disposed: false,
    kind: "desktop",
    mode: "desktop",
    state: "live",
    sid: 7,
    qualityConnectionId: 5,
    qualityHello: true,
    link: {
      transportEpoch: 2,
      command: async (cmd: Record<string, unknown>) => {
        calls.push(cmd);
        if (command) await command(cmd);
      },
    },
    surfaceEpochValue: {},
    displays: [],
    currentDisplay: 0,
    shown: [0],
    viewOnlyPending: false,
    viewOnlyLocked: false,
    hostPowerReceiptWallNow: () => now,
    reconcileViewerFit: noop,
    syncPopoutInput: noop,
    clearLiveChat: noop,
    emit() {
      this.emitted = (this.emitted ?? 0) + 1;
    },
    invalidateFrameRates: noop,
    invalidateMonitorConnection: noop,
    stopNative: noop,
    dropPopout: noop,
    closeOpeningMonitor: noop,
    placeCanvases: noop,
    restorePendingMonitorWindows: noop,
    view: { requestFrameSize: noop },
    popouts: new Map(),
    opening: new Map(),
    interruptedOpenings: new Set(),
    canvases: [{}, {}],
    canvasHome: [null, null],
    sentLayouts: ["", ""],
    allDisplays: false,
    wantName: "left",
    initialWebLayoutPending: false,
    maxStreams: 2,
    monitorLayout: null,
    extension: undefined,
    nativeRect: null,
    viewerFrame: true,
    displayConnection: undefined,
    monitorConnection: undefined,
    peripheralStates: {},
    peripheralSnapshotValue: null,
    qualityReports: null,
    stats: {},
  });
  return {
    session,
    calls,
    timers,
    event: (ev: unknown) => session.onEvent(ev),
    setNow(value: number) { now = value; },
    fireTimer() {
      const entry = [...timers.entries()][0];
      assert.ok(entry, "expected a pending timer");
      const [id, timer] = entry;
      timers.delete(id);
      timer.fn();
    },
  };
}

function status(overrides: Record<string, unknown> = {}) {
  return {
    access: "allowed",
    hostPlatform: "Macos",
    negotiatedSleepHold: true,
    power: { percent: 57, state: "charging", ttlMs: 30_000 },
    ...overrides,
  };
}

test("host power status is validated, locally stamped, and bound to the live desktop connection", () => {
  const h = sessionHarness();
  const { session } = h;
  assert.equal(session.hostPower, null);

  h.event({ type: "hostPower", state: status() });
  const state = session.hostPower;
  assert.ok(state);
  assert.equal(state.access, "allowed");
  assert.equal(state.hostPlatform, "Macos");
  assert.equal(state.negotiatedSleepHold, true);
  assert.deepEqual(plain(state.hostPower), {
    percent: 57,
    state: "charging",
    observedAt: NOW,
    expiresAt: NOW + 30_000,
  });
  assert.equal(Object.isFrozen(state), true);
  assert.equal(Object.isFrozen(state.hostPower), true);

  // The authority state remains available after the battery reading expires;
  // consumers filter the reading with its local expiry timestamp.
  h.setNow(NOW + 60_000);
  assert.equal(session.hostPower, state);

  h.event({ type: "hostPower", state: status({ power: null }) });
  const noBattery = session.hostPower;
  assert.ok(noBattery);
  assert.equal(Object.hasOwn(noBattery, "hostPower"), false);
  assert.equal(noBattery.access, "allowed");

  // Invalid state payloads clear the previous value instead of keeping stale data.
  for (const bad of [
    undefined,
    null,
    status({ access: "other" }),
    status({ hostPlatform: "mac" }),
    status({ negotiatedSleepHold: "true" }),
    status({ power: undefined }),
    status({ power: { percent: 101, state: "charging", ttlMs: 30_000 } }),
    status({ power: { percent: 42.5, state: "charging", ttlMs: 30_000 } }),
    status({ power: { percent: 42, state: "full", ttlMs: 30_000 } }),
    status({ power: { percent: 42, state: "charging", ttlMs: 0 } }),
    status({ power: { percent: 42, state: "charging", ttlMs: 60_001 } }),
  ]) {
    h.event({ type: "hostPower", state: status() });
    assert.ok(session.hostPower);
    h.event({ type: "hostPower", state: bad });
    assert.equal(session.hostPower, null, JSON.stringify(bad));
  }

  // Explicit null withdraws the state and a fresh event binds to the current connection.
  h.event({ type: "hostPower", state: status() });
  h.event({ type: "hostPower", state: null });
  assert.equal(session.hostPower, null);
  h.event({ type: "hostPower", state: status() });
  assert.ok(session.hostPower);

  // Mode, lifecycle, sid, transport epoch, quality connection, and disposal invalidate the binding.
  session.mode = "viewOnly";
  assert.equal(session.hostPower, null);
  session.mode = "desktop";
  assert.ok(session.hostPower);
  session.state = "reconnecting";
  assert.equal(session.hostPower, null);
  session.state = "live";
  assert.ok(session.hostPower);
  session.sid = 8;
  assert.equal(session.hostPower, null);
  session.sid = 7;
  assert.ok(session.hostPower);
  session.link.transportEpoch = 3;
  assert.equal(session.hostPower, null);
  session.link.transportEpoch = 2;
  assert.ok(session.hostPower);
  session.qualityConnectionId = 6;
  assert.equal(session.hostPower, null);
  session.qualityConnectionId = 5;
  assert.ok(session.hostPower);
  session.disposed = true;
  assert.equal(session.hostPower, null);
  session.disposed = false;
  assert.ok(session.hostPower);

  // Connection resets clear both bound state and any pending request timers.
  session.clearQualityConnection();
  assert.equal(session.hostPower, null);
});

test("host power status arriving before connect identity binds once the connection is live", async () => {
  const h = sessionHarness();
  const { session } = h;
  session.sid = null;
  session.qualityHello = false;
  session.state = "connecting";
  h.event({ type: "hostPower", state: status() });
  assert.equal(session.hostPower, null);
  session.sid = 7;
  session.qualityConnectionId = 5;
  session.qualityHello = true;
  session.state = "live";
  assert.equal(session.hostPower?.access, "allowed");
  assert.equal((session.hostPower as { scope?: { connectionEpoch?: number } } | null)?.scope?.connectionEpoch, 2);
  session.state = "closed";
  await assert.doesNotReject(session.releaseHostPower("lease-7-1"));
});

test("host power acquire and release correlate results by request id", async () => {
  const h = sessionHarness();
  const { session, calls } = h;
  const acquire = session.acquireHostPower();
  assert.equal(calls.length, 1);
  assert.deepEqual(plain(calls[0]), { cmd: "hostPower", sid: 7, requestId: 1, operation: "acquire" });
  assert.equal(h.timers.size, 1);
  assert.equal([...h.timers.values()][0]?.ms, 10_000);
  // A result for an unknown request id is ignored.
  h.event({ type: "hostPowerResult", requestId: 999, operation: "acquire", outcome: "ok", leaseId: "stale" });
  h.event({ type: "hostPowerResult", requestId: 1, operation: "acquire", outcome: "ok", leaseId: "lease-7-1" });
  assert.deepEqual(plain(await acquire), { leaseId: "lease-7-1" });
  assert.equal(h.timers.size, 0);

  const release = session.releaseHostPower("lease-7-1");
  assert.deepEqual(plain(calls[1]), {
    cmd: "hostPower",
    sid: 7,
    requestId: 2,
    operation: "release",
    leaseId: "lease-7-1",
  });
  h.event({ type: "hostPowerResult", requestId: 2, operation: "release", outcome: "ok", leaseId: null });
  await release;
  assert.equal(h.timers.size, 0);

  // Non-ok outcomes reject and clean up the pending timer.
  const denied = session.acquireHostPower();
  h.event({ type: "hostPowerResult", requestId: 3, operation: "acquire", outcome: "denied", leaseId: null });
  await assert.rejects(denied, /denied/);
  assert.equal(h.timers.size, 0);

  // Malformed lease/operation combinations reject the matching request.
  const malformedCases: Array<{
    start: () => Promise<unknown>;
    result: { operation: string; outcome: string; leaseId: string | null };
  }> = [
    { start: () => session.acquireHostPower(), result: { operation: "acquire", outcome: "ok", leaseId: null } },
    { start: () => session.acquireHostPower(), result: { operation: "acquire", outcome: "failed", leaseId: "lease-x" } },
    { start: () => session.releaseHostPower("lease-7-1"), result: { operation: "release", outcome: "ok", leaseId: "lease-x" } },
    { start: () => session.acquireHostPower(), result: { operation: "release", outcome: "ok", leaseId: null } },
  ];
  for (const { start, result } of malformedCases) {
    const pending = start();
    const requestId = calls.length;
    h.event({ type: "hostPowerResult", requestId, ...result });
    await assert.rejects(pending, /host power/);
    assert.equal(h.timers.size, 0);
  }
});

test("host power requests time out after 10 seconds and reject on connection reset", async () => {
  const h = sessionHarness();
  const timedOut = h.session.acquireHostPower();
  assert.equal(h.timers.size, 1);
  assert.equal([...h.timers.values()][0]?.ms, 10_000);
  h.fireTimer();
  await assert.rejects(timedOut, /timed out/);
  assert.equal(h.timers.size, 0);

  const reset = h.session.acquireHostPower();
  const releaseReset = h.session.releaseHostPower("lease-7-1");
  assert.equal(h.timers.size, 2);
  const resetRejected = assert.rejects(reset, /connection reset/);
  const releaseRejected = assert.rejects(releaseReset, /connection reset/);
  h.session.clearQualityConnection();
  await Promise.all([resetRejected, releaseRejected]);
  assert.equal(h.timers.size, 0);

  // Release rejects invalid lease arguments before dispatch and rejects command failure.
  const before = h.calls.length;
  await assert.rejects(h.session.releaseHostPower(""), /invalid host power lease/);
  assert.equal(h.calls.length, before);
  const failing = sessionHarness(async () => { throw new Error("transport boom"); });
  await assert.rejects(failing.session.acquireHostPower(), /transport boom/);
  await settle();
  assert.equal(failing.timers.size, 0);
});
