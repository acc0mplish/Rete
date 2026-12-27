import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveLockPolicy, type LockInputs } from "../src/lib/appLockPolicy.ts";
import { canReveal, startLock, stepLock } from "../src/lib/appLockState.ts";

const personal: LockInputs = {
  moduleEnabled: true,
  userIdleMs: 5000,
  orgMaxIdleMs: null,
  verifierReady: true,
  recoveryReady: true,
};
const armed = { mode: "armed", idleMs: 1000 } as const;

function begin(state = startLock(armed, 0), now = 0) {
  const pending = stepLock(state, { type: "begin", now });
  const challenge = pending.challenge;
  assert.ok(typeof challenge === "symbol");
  assert.equal(pending.phase, "locked");
  assert.equal(canReveal(pending), false);
  return { pending, challenge };
}

function unlock(now = 0) {
  const { pending, challenge } = begin(startLock(armed, now), now);
  const open = stepLock(pending, { type: "result", now, challenge, verified: true });
  assert.equal(open.phase, "open");
  assert.equal(canReveal(open), true);
  return { open, challenge };
}

test("lock policy preserves personal opt-out and enforces the organization maximum", () => {
  assert.deepEqual(resolveLockPolicy(personal), { mode: "armed", idleMs: 5000 });
  assert.deepEqual(resolveLockPolicy({ ...personal, moduleEnabled: false }), { mode: "off" });
  assert.deepEqual(resolveLockPolicy({
    ...personal, userIdleMs: null, verifierReady: false, recoveryReady: false,
  }), { mode: "off" });
  assert.deepEqual(resolveLockPolicy({ ...personal, orgMaxIdleMs: 3000 }), {
    mode: "armed", idleMs: 3000,
  });
  assert.deepEqual(resolveLockPolicy({ ...personal, orgMaxIdleMs: 8000 }), {
    mode: "armed", idleMs: 5000,
  });
  assert.deepEqual(resolveLockPolicy({ ...personal, userIdleMs: null, orgMaxIdleMs: 1000 }), armed);
  assert.deepEqual(resolveLockPolicy({
    ...personal, moduleEnabled: false, orgMaxIdleMs: 1000,
  }), { mode: "blocked" });
  for (const readiness of [{ verifierReady: false }, { recoveryReady: false }]) {
    assert.deepEqual(resolveLockPolicy({ ...personal, ...readiness }), { mode: "blocked" });
    assert.deepEqual(resolveLockPolicy({
      ...personal, ...readiness, orgMaxIdleMs: 1000,
    }), { mode: "blocked" });
  }
});

test("lock policy rejects absent or malformed fields and accepts both time limits", () => {
  for (const field of Object.keys(personal) as (keyof LockInputs)[]) {
    const incomplete: Partial<LockInputs> = { ...personal };
    delete incomplete[field];
    assert.deepEqual(resolveLockPolicy(incomplete), { mode: "blocked" }, field);
  }
  for (const input of [null, {}, [], false, { ...personal, moduleEnabled: 1 },
    { ...personal, verifierReady: "true" }, { ...personal, recoveryReady: null }]) {
    assert.deepEqual(resolveLockPolicy(input), { mode: "blocked" });
  }
  for (const idleMs of [0, -1, 999, 1000.5, 86_400_001, NaN, Infinity, "1000"]) {
    assert.deepEqual(resolveLockPolicy({ ...personal, userIdleMs: idleMs }), { mode: "blocked" });
    assert.deepEqual(resolveLockPolicy({ ...personal, orgMaxIdleMs: idleMs }), { mode: "blocked" });
  }
  assert.deepEqual(resolveLockPolicy({ ...personal, userIdleMs: 1000 }), armed);
  assert.deepEqual(resolveLockPolicy({ ...personal, userIdleMs: 86_400_000 }), {
    mode: "armed", idleMs: 86_400_000,
  });
});

test("off and blocked stay fixed; armed starts concealed", () => {
  const locked = startLock(armed, 0);
  assert.equal(locked.phase, "locked");
  assert.equal(locked.challenge, null);
  assert.equal(canReveal(locked), false);
  for (const mode of ["off", "blocked"] as const) {
    let state = startLock({ mode }, 0);
    for (const type of ["tick", "activity", "hide", "begin", "recover"] as const) {
      state = stepLock(state, { type, now: 0 });
      assert.equal(state.phase, mode);
      assert.equal(state.challenge, null);
      assert.equal(canReveal(state), mode === "off");
    }
  }
});

test("activity extends an open deadline only before expiry", () => {
  const { open } = unlock(100);
  assert.equal(stepLock(open, { type: "tick", now: 1099 }).phase, "open");
  for (const type of ["tick", "activity"] as const) {
    const expired = stepLock(open, { type, now: 1100 });
    assert.equal(expired.phase, "locked");
    assert.equal(expired.challenge, null);
    assert.equal(canReveal(expired), false);
  }
  const active = stepLock(open, { type: "activity", now: 1099 });
  assert.equal(stepLock(active, { type: "tick", now: 2098 }).phase, "open");
  assert.equal(stepLock(active, { type: "tick", now: 2099 }).phase, "locked");
  const begun = stepLock(open, { type: "begin", now: 200 });
  assert.equal(begun.phase, "open");
  assert.equal(begun.challenge, null);
});

test("stale and duplicate results cannot unlock or extend a deadline", () => {
  const first = begin();
  const second = begin(first.pending);
  assert.notEqual(first.challenge, second.challenge);
  const stale = stepLock(second.pending, {
    type: "result", now: 0, challenge: first.challenge, verified: true,
  });
  assert.equal(stale.phase, "locked");
  assert.equal(stale.challenge, second.challenge);
  const open = stepLock(stale, {
    type: "result", now: 0, challenge: second.challenge, verified: true,
  });
  assert.equal(open.phase, "open");
  assert.equal(open.challenge, null);
  const duplicate = stepLock(open, {
    type: "result", now: 999, challenge: second.challenge, verified: true,
  });
  assert.equal(duplicate.phase, "open");
  assert.equal(stepLock(duplicate, { type: "tick", now: 1000 }).phase, "locked");
});

test("challenges cannot cross simultaneous instances or a restart", () => {
  const first = begin();
  const other = begin();
  const foreign = stepLock(other.pending, {
    type: "result", now: 0, challenge: first.challenge, verified: true,
  });
  assert.equal(foreign.phase, "locked");
  assert.equal(foreign.challenge, other.challenge);
  const restarted = begin(startLock(armed, 0));
  assert.notEqual(restarted.challenge, first.challenge);
  const replay = stepLock(restarted.pending, {
    type: "result", now: 0, challenge: first.challenge, verified: true,
  });
  assert.equal(replay.phase, "locked");
  assert.equal(replay.challenge, restarted.challenge);
});

test("failed verification, hide, and recovery revoke the current challenge", () => {
  const { pending, challenge } = begin();
  const failure = stepLock(pending, { type: "result", now: 1, challenge, verified: false });
  const malformed = stepLock(pending, {
    type: "result", now: 1, challenge, verified: "true" as unknown as boolean,
  });
  assert.equal(canReveal(malformed), false);
  for (const locked of [
    failure,
    stepLock(pending, { type: "hide", now: 1 }),
    stepLock(pending, { type: "recover", now: 1 }),
  ]) {
    assert.equal(locked.phase, "locked");
    assert.equal(locked.challenge, null);
    const replay = stepLock(locked, { type: "result", now: 1, challenge, verified: true });
    assert.equal(replay.phase, "locked");
    assert.equal(canReveal(replay), false);
  }
  for (const type of ["hide", "recover"] as const) {
    const concealed = stepLock(unlock().open, { type, now: 1 });
    assert.equal(concealed.phase, "locked");
    assert.equal(concealed.challenge, null);
    assert.equal(canReveal(concealed), false);
  }
});

test("invalid or decreasing timestamps block and clear challenges", () => {
  const { pending, challenge } = begin(startLock(armed, 10), 10);
  for (const now of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(startLock(armed, now).phase, "blocked");
  }
  for (const now of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, 9]) {
    const blocked = stepLock(pending, { type: "result", now, challenge, verified: true });
    assert.equal(blocked.phase, "blocked");
    assert.equal(blocked.challenge, null);
    assert.equal(canReveal(blocked), false);
    assert.equal(stepLock(blocked, { type: "begin", now: 11 }).phase, "blocked");
  }
});

test("deadline allows the largest safe integer and blocks on overflow", () => {
  const now = Number.MAX_SAFE_INTEGER - armed.idleMs;
  const { open } = unlock(now);
  assert.equal(stepLock(open, { type: "tick", now: Number.MAX_SAFE_INTEGER }).phase, "locked");
  const overflow = stepLock(open, { type: "activity", now: now + 1 });
  assert.equal(overflow.phase, "blocked");
  assert.equal(overflow.challenge, null);
  assert.equal(canReveal(overflow), false);
  const { pending, challenge } = begin(startLock(armed, now), now);
  const blocked = stepLock(pending, {
    type: "result", now: now + 1, challenge, verified: true,
  });
  assert.equal(blocked.phase, "blocked");
  assert.equal(blocked.challenge, null);
});
