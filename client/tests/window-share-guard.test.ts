import assert from "node:assert/strict";
import { test } from "node:test";
import {
  IDLE_SHARE,
  SHARE_STOP_REASONS,
  matchWindow,
  queueFrame,
  queueInput,
  readSyntheticWindow,
  reconcileWindow,
  selectWindow,
  startShare,
  stopShare,
  supportForPlatform,
} from "../src/lib/window-share-guard.ts";

const title = "Quarterly plan";
const target = Object.freeze({
  applicationId: "app.notes", windowId: "win-1", generation: 3, title,
});
const windows = Object.freeze([
  target,
  Object.freeze({ applicationId: "app.docs", windowId: "win-2", generation: 1, title }),
  Object.freeze({ applicationId: "app.notes", windowId: "win-2", generation: 3, title }),
  Object.freeze({ applicationId: "app.notes", windowId: "win-1", generation: 4, title }),
  Object.freeze({ applicationId: "app.notes", windowId: "win-9", generation: 1, title: "Other" }),
]);

test("supports only Windows hosts and reports unsupported operating systems", () => {
  for (const platform of ["windows", "Windows", " win32 "]) {
    assert.deepEqual(supportForPlatform(platform), { supported: true, reason: null });
  }
  for (const platform of ["macos", "darwin", "linux", "android", "ios", "", null, 7]) {
    assert.deepEqual(supportForPlatform(platform), { supported: false, reason: "unsupportedOs" });
  }
});

test("validates synthetic windows and permits duplicate titles", () => {
  const read = readSyntheticWindow(target);
  assert.deepEqual(read, target);
  assert.ok(read && Object.isFrozen(read) && read !== target);
  assert.equal(readSyntheticWindow({ ...target, title: "" })?.title, "");
  for (const bad of [
    null, [], "window",
    { ...target, applicationId: "" },
    { ...target, applicationId: " app.notes" },
    { ...target, applicationId: "app.notes " },
    { ...target, windowId: "win\n-1" },
    { ...target, generation: 0 },
    { ...target, generation: -1 },
    { ...target, generation: 1.5 },
    { ...target, generation: "3" },
    { ...target, title: null },
    { ...target, title: "x".repeat(201) },
  ]) {
    assert.equal(readSyntheticWindow(bad), null, JSON.stringify(bad));
  }
});

test("matches application, window identifier, and generation, never title alone", () => {
  assert.deepEqual(matchWindow(windows, { ...target, title }), { ok: true, window: target });
  assert.deepEqual(matchWindow(windows, { ...target, title: "Renamed" }), { ok: true, window: target });
  assert.deepEqual(matchWindow(windows, { applicationId: "app.notes", windowId: "win-1", generation: 3 }),
    { ok: true, window: target });
  for (const mismatch of [
    { ...target, applicationId: "app.docs" },
    { ...target, windowId: "win-303" },
    { ...target, generation: 5 },
  ]) {
    assert.deepEqual(matchWindow(windows, mismatch), { ok: false, reason: "identityMismatch" });
  }
  assert.deepEqual(matchWindow(windows, { ...target, generation: 9, title: "Missing" }),
    { ok: false, reason: "notFound" });
  assert.deepEqual(matchWindow(windows, { applicationId: "app.docs", windowId: "win-2", generation: 9 }),
    { ok: false, reason: "notFound" });
  assert.deepEqual(matchWindow(windows, { ...target, generation: 0 }), { ok: false, reason: "invalid" });
  assert.deepEqual(matchWindow([target, { ...target }], target), { ok: false, reason: "ambiguous" });
  assert.deepEqual(matchWindow([{ ...target, generation: 0 }, target], target), { ok: true, window: target });
});

test("selects one exact window and starts in window view without automatic full screen", () => {
  const rejected = selectWindow(IDLE_SHARE, windows, "windows", { ...target, generation: 5 });
  assert.equal(rejected.failure, "identityMismatch");
  assert.equal(rejected.state, IDLE_SHARE);
  assert.equal(selectWindow(IDLE_SHARE, windows, "macos", target).failure, "unsupportedOs");
  assert.equal(selectWindow(IDLE_SHARE, windows, "windows", { ...target, generation: 0 }).failure, "invalid");
  assert.equal(selectWindow(IDLE_SHARE, windows, "windows", { ...target, generation: 9, title: "Missing" }).failure, "notFound");
  assert.equal(selectWindow(IDLE_SHARE, [target, { ...target }], "windows", target).failure, "ambiguous");
  assert.equal(selectWindow(IDLE_SHARE, windows, "windows", { ...target, title: "Renamed" }).failure, null);

  const picked = selectWindow(IDLE_SHARE, windows, "windows", target);
  assert.equal(picked.failure, null);
  assert.deepEqual(picked.window, target);
  assert.equal(picked.state.phase, "idle");
  assert.equal(picked.state.target?.generation, 3);
  assert.equal(picked.state.fullscreen, false);

  const started = startShare(picked.state, "windows");
  assert.equal(started.phase, "sharing");
  assert.equal(started.fullscreen, false);
  assert.equal(started.epoch, 1);
  assert.equal(startShare(started, "windows"), started);
  assert.equal(startShare(picked.state, "macos"), picked.state);
  assert.equal(startShare(IDLE_SHARE, "windows"), IDLE_SHARE);
  assert.equal(selectWindow(started, windows, "windows", windows[3]).failure, "busy");
  assert.equal(selectWindow(started, windows, "windows", windows[3]).state, started);
});

test("queues input and frames only for the current sharing epoch", () => {
  const picked = selectWindow(IDLE_SHARE, windows, "windows", target).state;
  let state = startShare(picked, "windows");
  const epoch = state.epoch;
  state = queueInput(state, epoch, "key-a");
  state = queueInput(state, epoch - 1, "late-input");
  state = queueFrame(state, epoch, "frame-1");
  state = queueFrame(state, epoch + 1, "late-frame");
  assert.deepEqual(state.inputs, ["key-a"]);
  assert.deepEqual(state.frames, ["frame-1"]);
  assert.equal(queueInput(state, epoch, ""), state);
  assert.equal(queueInput(state, epoch, "x".repeat(4097)), state);
  assert.equal(queueInput(IDLE_SHARE, 0, "x"), IDLE_SHARE);
  assert.equal(queueInput(picked, picked.epoch, "x"), picked);
  assert.equal(queueFrame(state, Number.NaN, "frame"), state);
});

test("lock, close, replacement, and permission revocation discard input and frames", () => {
  for (const reason of SHARE_STOP_REASONS) {
    const picked = selectWindow(IDLE_SHARE, windows, "windows", target).state;
    let state = startShare(picked, "windows");
    const oldEpoch = state.epoch;
    state = queueFrame(state, oldEpoch, "secret-frame");
    state = queueInput(state, oldEpoch, "secret-input");
    state = queueInput(state, oldEpoch, "secret-input-2");
    const stopped = stopShare(state, reason);
    assert.equal(stopped.phase, "stopped");
    assert.equal(stopped.target, null);
    assert.equal(stopped.stopReason, reason);
    assert.deepEqual(stopped.inputs, []);
    assert.deepEqual(stopped.frames, []);
    assert.equal(stopped.fullscreen, false);
    assert.deepEqual(stopped.audit, {
      event: "shareStopped",
      reason,
      discardedInputs: 2,
      discardedFrames: 1,
      autoFullscreen: false,
    });
    assert.deepEqual(Object.keys(stopped.audit ?? {}).sort(),
      ["autoFullscreen", "discardedFrames", "discardedInputs", "event", "reason"]);
    assert.equal(queueInput(stopped, oldEpoch, "late").inputs.length, 0);
    assert.equal(queueFrame(stopped, oldEpoch, "late").frames.length, 0);
    const serialized = JSON.stringify(stopped.audit);
    for (const secret of ["Quarterly plan", "app.notes", "win-1", "secret-input", "secret-frame"]) {
      assert.equal(serialized.includes(secret), false, secret);
    }
    assert.equal(stopShare(stopped, reason), stopped);
    assert.equal(stopped.epoch, oldEpoch + 1);
  }
});

test("refreshed catalogs keep only exact identities and stop on title-only matches", () => {
  let state = startShare(selectWindow(IDLE_SHARE, windows, "windows", target).state, "windows");
  state = queueInput(state, state.epoch, "secret-input");
  state = queueFrame(state, state.epoch, "secret-frame");
  const kept = reconcileWindow(state, [{ ...target, title: "Renamed" }]);
  assert.equal(kept.phase, "sharing");
  assert.equal(kept.target?.title, "Renamed");
  assert.deepEqual(kept.inputs, ["secret-input"]);
  assert.deepEqual(kept.frames, ["secret-frame"]);
  assert.equal(reconcileWindow(state, windows), state);

  const replaced = reconcileWindow(state, [{ ...target, generation: target.generation + 1 }]);
  assert.equal(replaced.phase, "stopped");
  assert.equal(replaced.stopReason, "replaced");
  assert.deepEqual(replaced.inputs, []);
  assert.deepEqual(replaced.frames, []);
  assert.equal(replaced.fullscreen, false);
  assert.equal(replaced.audit?.discardedInputs, 1);
  assert.equal(replaced.audit?.discardedFrames, 1);

  const closed = reconcileWindow(state, [windows[4]]);
  assert.equal(closed.stopReason, "closed");
  assert.equal(closed.audit?.discardedFrames, 1);
  const ambiguous = reconcileWindow(state, [target, { ...target }]);
  assert.equal(ambiguous.stopReason, "replaced");
  assert.equal(reconcileWindow(IDLE_SHARE, []), IDLE_SHARE);
});
