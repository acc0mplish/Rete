import assert from "node:assert/strict";
import { test } from "node:test";
import {
  captureSessionVisibility,
  parkedVisibilitySnapshot,
  prepareHiddenSession,
  restoreDecision,
  restoreDisabledReasonText,
  type SessionVisibilitySnapshot,
  type VisibilityAccessContext,
  type VisibilitySession,
  type VisibilityState,
} from "../src/lib/session-visibility.ts";

const displays = [
  { index: 0, name: "Built-in", x: 0, y: 0, width: 1920, height: 1080, primary: true },
  { index: 1, name: "External", x: 1920, y: 0, width: 2560, height: 1440, primary: false },
];

function makeDesktop(extra: Partial<VisibilitySession> = {}) {
  const calls: string[] = [];
  const session: VisibilitySession = {
    id: "s1", kind: "desktop", server: "relay.invalid", code: "123456", state: "live",
    closedReason: null, sid: 7, mode: "desktop", initialMode: "desktop", hostKey: "ab".repeat(32),
    viewOnly: false, viewOnlyLocked: false, viewOnlyPending: false,
    displays, shown: [0], currentDisplay: 0, allDisplays: false,
    scaleMode: "fit", zoom: 1, application: false, appWindow: null, extension: undefined, termError: null,
    setInteractive(value) { calls.push(value ? "interactive:true" : "interactive:false"); },
    setVisible(value) { calls.push(value ? "visible:true" : "visible:false"); },
    setForeground(value) { calls.push(value ? "foreground:true" : "foreground:false"); },
    ...extra,
  };
  return { session, calls };
}

function parked(extra: Partial<VisibilitySession> = {}) {
  const { session, calls } = makeDesktop(extra);
  const snapshot = prepareHiddenSession(session);
  assert.ok(snapshot);
  const state: VisibilityState = { sessions: [session], parkedTabs: [session] };
  return { session, calls, snapshot, state };
}

test("hiding releases held input through the existing session lifecycle and showing grants no control", () => {
  const { session, calls, snapshot, state } = parked();
  assert.equal(parkedVisibilitySnapshot(session), snapshot);
  assert.deepEqual(calls, ["interactive:false", "visible:false", "foreground:false"]);
  calls.length = 0;
  const sessions = state.sessions;
  const parkedTabs = state.parkedTabs;
  assert.deepEqual(restoreDecision(session, state, { now: 1_000 }), { allowed: true });
  assert.deepEqual(calls, []);
  assert.equal(state.sessions, sessions);
  assert.equal(state.parkedTabs, parkedTabs);
  assert.equal(restoreDecision(session, state, { snapshot: null }).reason, "stale");
});

test("matching null identities cannot authorize restore", () => {
  for (const missing of [{ sid: null }, { hostKey: null }]) {
    const { session, state } = parked(missing);
    assert.equal(restoreDecision(session, state).reason, "stale");
  }
});

test("stale, replaced, ended, and revoked sessions fail closed", () => {
  const active = parked();
  assert.equal(restoreDecision(active.session, { sessions: [active.session], parkedTabs: [] }).reason, "notParked");
  const replacement = makeDesktop({ hostKey: "cd".repeat(32) }).session;
  assert.equal(restoreDecision(active.session, { sessions: [replacement], parkedTabs: [active.session] }).reason, "replaced");
  assert.equal(restoreDecision(replacement, { sessions: [replacement], parkedTabs: [replacement] }, {
    snapshot: active.snapshot,
  }).reason, "replaced");

  const ended = parked();
  Object.assign(ended.session, { state: "closed", closedReason: { kind: "hostEnded" } });
  assert.equal(restoreDecision(ended.session, ended.state).reason, "ended");

  const kicked = parked();
  Object.assign(kicked.session, { state: "closed", closedReason: { kind: "kicked" } });
  assert.equal(restoreDecision(kicked.session, kicked.state).reason, "revoked");

  const waiting = parked();
  Object.assign(waiting.session, { state: "waiting", closedReason: { kind: "hostOffline" } });
  assert.equal(restoreDecision(waiting.session, waiting.state).reason, "notLive");

  const lostControl = parked();
  Object.assign(lostControl.session, { viewOnly: true, mode: "viewOnly" });
  assert.equal(restoreDecision(lostControl.session, lostControl.state).reason, "revoked");
});

test("reconnected generation, monitor, window, and scale changes stop restore", () => {
  const generation = parked();
  Object.assign(generation.session, { sid: 8 });
  assert.equal(restoreDecision(generation.session, generation.state).reason, "generation");

  const monitor = parked();
  Object.assign(monitor.session, { shown: [1], currentDisplay: 1 });
  assert.equal(restoreDecision(monitor.session, monitor.state).reason, "monitor");

  const window = parked({ mode: "application", application: true, appWindow: { id: 10, title: "Editor" } });
  Object.assign(window.session, { appWindow: { id: 10, title: "New document" } });
  assert.equal(restoreDecision(window.session, window.state).allowed, true);
  Object.assign(window.session, { appWindow: { id: 11, title: "Editor" } });
  assert.equal(restoreDecision(window.session, window.state).reason, "monitor");

  const scale = parked();
  Object.assign(scale.session, { scaleMode: "native", zoom: 2 });
  assert.equal(restoreDecision(scale.session, scale.state).reason, "scale");
});

test("revoked and expired access contexts reject restore using existing scope shapes", () => {
  const { session } = makeDesktop();
  const access: VisibilityAccessContext = {
    scope: { ownerId: "alice", sessionId: "s1", connectionEpoch: 1, deviceId: "host" },
    access: "allowed",
  };
  const snapshot = captureSessionVisibility(session, access) as SessionVisibilitySnapshot;
  const state: VisibilityState = { sessions: [session], parkedTabs: [session] };
  assert.equal(restoreDecision(session, state, { snapshot, access, now: 100 }).allowed, true);
  assert.equal(restoreDecision(session, state, {
    snapshot, access: { ...access, access: "revoked" }, now: 100,
  }).reason, "revoked");
  assert.equal(restoreDecision(session, state, {
    snapshot, access: { ...access, expiresAt: 100 }, now: 100,
  }).reason, "expired");
  assert.equal(restoreDecision(session, state, {
    snapshot, access: { ...access, expiresAt: Number.NaN }, now: 50,
  }).reason, "expired");
  const expiring = captureSessionVisibility(session, { ...access, expiresAt: 100 });
  assert.equal(restoreDecision(session, state, { snapshot: expiring, now: 100 }).reason, "expired");
  assert.equal(restoreDecision(session, state, {
    snapshot, access: { ...access, scope: { ...access.scope, connectionEpoch: 2 } }, now: 100,
  }).reason, "generation");
  assert.equal(restoreDecision(session, state, {
    snapshot, access: { ...access, scope: { ...access.scope, sessionId: "other" } }, now: 100,
  }).reason, "replaced");
});

test("disabled reasons are explanatory in Korean and English", () => {
  for (const reason of ["notParked", "replaced", "stale", "notLive", "ended", "revoked", "expired", "generation", "monitor", "scale", "access"] as const) {
    const en = restoreDisabledReasonText(reason, "en");
    const ko = restoreDisabledReasonText(reason, "ko");
    assert.ok(en.length > 10 && /[A-Za-z]/.test(en));
    assert.ok(ko.length > 10 && /[가-힣]/.test(ko));
    assert.notEqual(en, ko);
  }
  assert.match(restoreDisabledReasonText("revoked", "ko"), /철회/);
  assert.match(restoreDisabledReasonText("expired", "en"), /expired/);
  assert.match(restoreDisabledReasonText("generation", "ko"), /세대/);
});

test("a hidden record cannot be reconstructed from the current target", () => {
  const { session } = makeDesktop();
  const state = { sessions: [session], parkedTabs: [session] };
  assert.equal(restoreDecision(session, state).reason, "stale");
  prepareHiddenSession(session);
  assert.equal(restoreDecision(session, state).allowed, true);
  const duplicate = makeDesktop().session;
  assert.equal(restoreDecision(session, { ...state, sessions: [session, duplicate] }).reason, "replaced");
});

test("current and shown display indices and identities are independent", () => {
  const sameName = displays.map(display => ({ ...display, name: "Panel" }));
  for (const change of [
    { currentDisplay: 1 }, { shown: [1] },
    { displays: [{ ...sameName[0], index: 2 }, sameName[1]] },
    { displays: [{ ...sameName[0], name: "Replacement" }, sameName[1]] },
  ]) {
    const { session, state } = parked({ displays: sameName });
    Object.assign(session, change);
    assert.equal(restoreDecision(session, state).reason, "monitor");
  }
});

test("clearing a prior denial cannot grant a hidden tab access", () => {
  const kicked = parked({ closedReason: { kind: "kicked" } });
  Object.assign(kicked.session, { closedReason: null });
  assert.equal(restoreDecision(kicked.session, kicked.state).reason, "revoked");
  const pending = parked({ viewOnlyPending: true });
  assert.equal(restoreDecision(pending.session, pending.state).reason, "access");
  Object.assign(pending.session, { viewOnlyPending: false });
  assert.equal(restoreDecision(pending.session, pending.state).reason, "access");
  const locked = parked({ viewOnlyLocked: null });
  Object.assign(locked.session, { viewOnlyLocked: true });
  assert.equal(restoreDecision(locked.session, locked.state).reason, "revoked");
  const { session, state } = parked();
  const access = { access: "allowed", expiresAt: 100 };
  prepareHiddenSession(session, access);
  access.expiresAt = 200;
  assert.equal(restoreDecision(session, state, { now: 100 }).reason, "expired");
});
