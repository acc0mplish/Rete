import assert from "node:assert/strict";
import { test } from "node:test";
import { RecoverySession } from "../src/lib/recovery-session.ts";
import type { RecoveryContext, ViewSettings } from "../src/lib/recovery-window.ts";
import {
  prepareHiddenSession,
  restoreDecision,
  type VisibilityAccessContext,
  type VisibilitySession,
  type VisibilityState,
} from "../src/lib/session-visibility.ts";

const approved: RecoveryContext = {
  target: "device",
  session: "connection",
  approvalGeneration: 1,
  approved: true,
  enabled: true,
  visible: true,
};
const view: ViewSettings = { monitor: "second", scale: 1.25, scrollX: 12, scrollY: 18 };

function interrupted(context: RecoveryContext = approved) {
  let time = 0;
  const recovery = new RecoverySession({}, context, () => time);
  recovery.disconnect(view);
  return { recovery, at: (next: number) => { time = next; } };
}

test("a recovery renderer gets a detached view and cannot complete reentrantly", () => {
  const { recovery } = interrupted();
  recovery.requestRestore();
  const attempt = recovery.pendingAttempt;
  assert.ok(attempt);

  let renders = 0;
  let reentrant: unknown = "not called";
  const restored = recovery.complete(attempt, approved, copy => {
    renders++;
    const mutable = copy as { monitor: string; scale: number };
    mutable.monitor = "changed";
    mutable.scale = 9;
    reentrant = recovery.complete(attempt, approved);
  });

  assert.equal(renders, 1);
  assert.equal(reentrant, null);
  assert.deepEqual(restored, view);
  assert.equal(recovery.getSnapshot().phase, "connected");
  assert.equal(recovery.complete(attempt, approved), null);
});

test("a renderer failure cancels recovery and spends the attempt", () => {
  const { recovery } = interrupted();
  recovery.requestRestore();
  const attempt = recovery.pendingAttempt;
  assert.ok(attempt);
  const observed: string[] = [];
  recovery.subscribe(() => { observed.push(recovery.getSnapshot().phase); });

  const restored = recovery.complete(attempt, approved, () => {
    throw new Error("renderer unavailable");
  });

  assert.equal(restored, null);
  assert.deepEqual(recovery.getSnapshot(), { phase: "blocked", reason: "unavailable" });
  assert.deepEqual(observed, ["blocked"]);
  assert.equal(recovery.pendingAttempt, null);
  assert.equal(recovery.complete(attempt, approved), null);
  recovery.requestRestore();
  assert.equal(recovery.pendingAttempt, null);
});

test("rotating approval during the restoring notification clears the pending attempt", () => {
  const { recovery } = interrupted();
  const phases: string[] = [];
  let staleAttempt: symbol | null = null;
  let rotated = false;
  recovery.subscribe(() => {
    const snapshot = recovery.getSnapshot();
    phases.push(snapshot.phase);
    if (!rotated && snapshot.phase === "restoring") {
      rotated = true;
      staleAttempt = recovery.pendingAttempt;
      recovery.update({ ...approved, approvalGeneration: 2 });
    }
  });

  recovery.requestRestore();

  assert.ok(staleAttempt);
  assert.deepEqual(phases, ["restoring", "revoked"]);
  assert.equal(recovery.pendingAttempt, null);
  assert.deepEqual(recovery.getSnapshot(), { phase: "revoked" });
  assert.equal(recovery.complete(staleAttempt, approved), null);
  assert.deepEqual(recovery.getSnapshot(), { phase: "revoked" });
});

test("a visibility change during rendering discards the restored view", () => {
  const { recovery } = interrupted();
  const phases: string[] = [];
  recovery.subscribe(() => { phases.push(recovery.getSnapshot().phase); });
  recovery.requestRestore();
  const attempt = recovery.pendingAttempt;
  assert.ok(attempt);

  const restored = recovery.complete(attempt, approved, () => {
    recovery.update({ ...approved, visible: false });
  });

  assert.equal(restored, null);
  assert.deepEqual(recovery.getSnapshot(), { phase: "blocked", reason: "hidden" });
  assert.deepEqual(phases, ["restoring", "blocked"]);
  assert.equal(recovery.pendingAttempt, null);
  assert.equal(recovery.complete(attempt, approved), null);
});

test("failing or detached recovery observers cannot veto delivery", () => {
  const { recovery } = interrupted();
  const visited: string[] = [];
  recovery.subscribe(() => {
    visited.push("throws");
    throw new Error("observer failed");
  });
  let detachSecond = () => {};
  recovery.subscribe(() => {
    visited.push("first");
    detachSecond();
  });
  detachSecond = recovery.subscribe(() => { visited.push("detached"); });

  recovery.requestRestore();

  assert.equal(recovery.getSnapshot().phase, "restoring");
  assert.deepEqual(visited, ["throws", "first"]);
});

const display = [{ index: 0, name: "Built-in", x: 0, y: 0, width: 1920, height: 1080, primary: true }];

function parkedDesktop(extra: Partial<VisibilitySession> = {}, access?: VisibilityAccessContext) {
  const session: VisibilitySession = {
    id: "s1",
    kind: "desktop",
    server: "relay.invalid",
    code: "123456",
    state: "live",
    closedReason: null,
    sid: 7,
    mode: "desktop",
    initialMode: "desktop",
    hostKey: "ab".repeat(32),
    viewOnly: false,
    viewOnlyLocked: false,
    viewOnlyPending: false,
    displays: display,
    shown: [0],
    currentDisplay: 0,
    allDisplays: false,
    scaleMode: "fit",
    zoom: 1,
    application: false,
    appWindow: null,
    ...extra,
  };
  assert.ok(prepareHiddenSession(session, access));
  const state: VisibilityState = { sessions: [session], parkedTabs: [session] };
  return { session, state };
}

test("a parked session fails closed when its scoped access context is dropped or changed", () => {
  const scope = { ownerId: "alice", sessionId: "s1", connectionEpoch: 7, deviceId: "host" };
  const access: VisibilityAccessContext = { scope, access: "allowed", expiresAt: 10_000 };
  const { session, state } = parkedDesktop({}, access);

  assert.deepEqual(restoreDecision(session, state, { access, now: 9_999 }), { allowed: true });
  assert.equal(restoreDecision(session, state, { access: null, now: 9_999 }).reason, "access");
  assert.equal(restoreDecision(session, state, {
    access: {
      access: "allowed",
    },
    now: 9_999,
  }).reason, "access");
  assert.equal(restoreDecision(session, state, {
    access: {
      scope: { ...scope, connectionEpoch: 8 },
      access: "allowed",
    },
    now: 9_999,
  }).reason, "generation");
  assert.equal(restoreDecision(session, state, {
    access: { ...access, scope: { ...scope, ownerId: "bob" } }, now: 9_999,
  }).reason, "access");
  assert.equal(restoreDecision(session, state, {
    access: { ...access, scope: { ...scope, deviceId: "other" } }, now: 9_999,
  }).reason, "replaced");
  assert.equal(restoreDecision(session, state, {
    access: { ...access, access: "unsupported" }, now: 9_999,
  }).reason, "access");
  const malformedExpiry = { ...access, expiresAt: "soon" } as unknown as VisibilityAccessContext;
  assert.equal(restoreDecision(session, state, { access: malformedExpiry, now: 9_999 }).reason, "expired");
  assert.deepEqual(restoreDecision(session, state, { now: 9_999 }), { allowed: true });
  assert.equal(restoreDecision(session, state, { now: 10_000 }).reason, "expired");

  const revokedSnapshot = parkedDesktop({}, { ...access, access: "revoked", expiresAt: 20_000 });
  assert.equal(restoreDecision(revokedSnapshot.session, revokedSnapshot.state, {
    access, now: 9_999,
  }).reason, "revoked");
});

test("a changed transport generation blocks a parked session even when the sid matches", () => {
  const committed = parkedDesktop({ transportEpoch: 4 });
  assert.deepEqual(restoreDecision(committed.session, committed.state), { allowed: true });
  Object.assign(committed.session, { transportEpoch: 5 });
  assert.equal(restoreDecision(committed.session, committed.state).reason, "generation");
  Object.assign(committed.session, { transportEpoch: 4 });
  assert.deepEqual(restoreDecision(committed.session, committed.state), { allowed: true });

  const invalid = parkedDesktop({ transportEpoch: Number.NaN });
  assert.equal(restoreDecision(invalid.session, invalid.state).reason, "stale");
});
