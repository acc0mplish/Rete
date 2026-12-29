import assert from "node:assert/strict";
import { test } from "node:test";
import { SHARE_STOP_REASONS } from "../src/lib/window-share-guard.ts";
import {
  createWindowSharePreview,
  invalidatePreview,
  queuePreviewFrame,
  queuePreviewInput,
  refreshPreviewWindows,
  selectPreviewWindow,
  startPreviewShare,
} from "../src/lib/window-share-preview.ts";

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

function createPreview(list: readonly unknown[] = windows, platform = "windows") {
  return createWindowSharePreview({ platform, windows: list });
}

test("preview sanitizes the synthetic list and reports unsupported operating systems", () => {
  const unsupported = createWindowSharePreview({
    platform: "macos",
    windows: [target, windows[1], { applicationId: "", windowId: "x", generation: 1, title: "Bad" }, null],
  });
  assert.equal(unsupported.supported, false);
  assert.equal(unsupported.windows.length, 2);
  assert.equal(unsupported.share.phase, "idle");
  const selected = selectPreviewWindow(unsupported, target);
  assert.equal(selected.failure, "unsupportedOs");
  assert.equal(selected.share.target, null);
  assert.equal(startPreviewShare(selected).share.phase, "idle");
  const empty = createWindowSharePreview();
  assert.equal(empty.platform, "");
  assert.equal(empty.supported, false);
  assert.deepEqual(empty.windows, []);
  assert.equal(createWindowSharePreview({ platform: "windows", windows: "bad" }).windows.length, 0);
  assert.equal(createPreview([], "linux").supported, false);
});

test("preview selection admits only an exact catalog identity", () => {
  let preview = createPreview();
  for (const [candidate, failure] of [
    [{ ...target, applicationId: "app.docs" }, "identityMismatch"],
    [{ ...target, windowId: "win-303" }, "identityMismatch"],
    [{ ...target, generation: 5 }, "identityMismatch"],
    [{ ...target, generation: 9, title: "Missing" }, "notFound"],
    [{ ...target, generation: 0 }, "invalid"],
    [null, "invalid"],
  ] as const) {
    const rejected = selectPreviewWindow(preview, candidate);
    assert.equal(rejected.failure, failure);
    assert.equal(rejected.share.target, null);
    assert.equal(rejected.share.phase, "idle");
  }
  preview = selectPreviewWindow(preview, target);
  assert.equal(preview.failure, null);
  assert.equal(preview.share.phase, "idle");
  assert.deepEqual(preview.share.target, target);
  assert.equal(preview.share.fullscreen, false);

  const other = selectPreviewWindow(preview, { ...windows[1], title });
  assert.equal(other.failure, null);
  assert.equal(other.share.target?.applicationId, "app.docs");
  const failed = selectPreviewWindow(preview, { ...target, generation: 9, title: "Missing" });
  assert.equal(failed.failure, "notFound");
  assert.equal(failed.share.target?.windowId, "win-1");
  const ambiguous = selectPreviewWindow(createPreview([target, { ...target }]), target);
  assert.equal(ambiguous.failure, "ambiguous");
  assert.equal(ambiguous.share.target, null);
});

test("preview starts on the exact target and rejects stale or idle queues", () => {
  let preview = createPreview();
  assert.equal(startPreviewShare(preview), preview);
  preview = selectPreviewWindow(preview, target);
  preview = startPreviewShare(preview);
  assert.equal(preview.share.phase, "sharing");
  assert.equal(preview.share.fullscreen, false);
  const epoch = preview.share.epoch;
  preview = queuePreviewInput(preview, epoch, "key");
  preview = queuePreviewFrame(preview, epoch, "frame");
  preview = queuePreviewInput(preview, epoch - 1, "late");
  preview = queuePreviewFrame(preview, epoch + 1, "late");
  assert.deepEqual(preview.share.inputs, ["key"]);
  assert.deepEqual(preview.share.frames, ["frame"]);
  assert.equal(preview.share.audit, null);
  assert.equal(startPreviewShare(preview), preview);

  const busy = selectPreviewWindow(preview, windows[1]);
  assert.equal(busy.failure, "busy");
  assert.equal(busy.share.target?.windowId, "win-1");
  assert.equal(queuePreviewInput(preview, epoch, ""), preview);
  assert.equal(queuePreviewFrame(preview, epoch, "x".repeat(4097)), preview);
});

test("preview refresh stops sharing when the same title belongs to another identity", () => {
  let preview = selectPreviewWindow(createPreview(), target);
  preview = startPreviewShare(preview);
  const epoch = preview.share.epoch;
  preview = queuePreviewInput(preview, epoch, "secret-input");
  preview = queuePreviewFrame(preview, epoch, "secret-frame");

  const kept = refreshPreviewWindows(preview, [{ ...target, title: "Renamed" }, windows[1]]);
  assert.equal(kept.share.phase, "sharing");
  assert.equal(kept.share.target?.title, "Renamed");
  assert.deepEqual(kept.share.inputs, ["secret-input"]);
  assert.deepEqual(kept.share.frames, ["secret-frame"]);

  const next = [{ ...target, generation: 5, title }, windows[1]];
  const stopped = refreshPreviewWindows(preview, next);
  assert.equal(stopped.windows[0].generation, 5);
  assert.equal(stopped.share.phase, "stopped");
  assert.equal(stopped.share.stopReason, "replaced");
  assert.equal(stopped.share.target, null);
  assert.deepEqual(stopped.share.inputs, []);
  assert.deepEqual(stopped.share.frames, []);
  assert.equal(stopped.share.fullscreen, false);
  assert.deepEqual(stopped.share.audit, {
    event: "shareStopped",
    reason: "replaced",
    discardedInputs: 1,
    discardedFrames: 1,
    autoFullscreen: false,
  });
  const auditText = JSON.stringify(stopped.share.audit);
  for (const secret of [title, "app.notes", "win-1", "secret-input", "secret-frame"]) {
    assert.equal(auditText.includes(secret), false, secret);
  }
  assert.equal(queuePreviewInput(stopped, epoch, "late").share.inputs.length, 0);
  assert.equal(queuePreviewFrame(stopped, epoch, "late").share.frames.length, 0);

  const stale = selectPreviewWindow(stopped, target);
  assert.equal(stale.failure, "identityMismatch");
  assert.equal(stale.share.target, null);
  assert.equal(stale.share.audit?.reason, "replaced");

  const reselected = selectPreviewWindow(stopped, next[0]);
  assert.equal(reselected.failure, null);
  assert.equal(reselected.share.stopReason, null);
  assert.equal(reselected.share.audit?.reason, "replaced");
  assert.equal(reselected.share.phase, "idle");
  assert.equal(reselected.share.target?.generation, 5);
  const restarted = startPreviewShare(reselected);
  assert.equal(restarted.share.phase, "sharing");
  assert.equal(restarted.share.fullscreen, false);

  const closed = refreshPreviewWindows(preview, [windows[4]]);
  assert.equal(closed.share.phase, "stopped");
  assert.equal(closed.share.stopReason, "closed");
  assert.equal(closed.share.audit?.discardedInputs, 1);
  assert.equal(closed.share.audit?.discardedFrames, 1);
});

test("preview invalidation clears target and queues for every stop reason", () => {
  for (const reason of SHARE_STOP_REASONS) {
    let preview = selectPreviewWindow(createPreview(), target);
    preview = startPreviewShare(preview);
    const epoch = preview.share.epoch;
    preview = queuePreviewInput(preview, epoch, "secret-input");
    preview = queuePreviewFrame(preview, epoch, "secret-frame-1");
    preview = queuePreviewFrame(preview, epoch, "secret-frame-2");
    const stopped = invalidatePreview(preview, reason);
    assert.equal(stopped.share.phase, "stopped");
    assert.equal(stopped.share.stopReason, reason);
    assert.equal(stopped.share.target, null);
    assert.deepEqual(stopped.share.inputs, []);
    assert.deepEqual(stopped.share.frames, []);
    assert.equal(stopped.share.fullscreen, false);
    assert.equal(stopped.failure, null);
    assert.deepEqual(stopped.windows, reason === "closed" || reason === "replaced"
      ? preview.windows.slice(1) : preview.windows);
    assert.deepEqual(stopped.share.audit, {
      event: "shareStopped",
      reason,
      discardedInputs: 1,
      discardedFrames: 2,
      autoFullscreen: false,
    });
    assert.equal(invalidatePreview(stopped, reason), stopped);
    assert.equal(startPreviewShare(stopped), stopped);
    assert.equal(queuePreviewInput(stopped, epoch, "late").share.inputs.length, 0);
  }
});

test("ambiguous reselection cancels a unique pending selection", () => {
  const other = windows[1];
  const selected = selectPreviewWindow(createPreview([target, other, other]), target);
  assert.equal(selected.share.target?.windowId, target.windowId);
  const failed = selectPreviewWindow(selected, other);
  assert.equal(failed.failure, "ambiguous");
  assert.equal(failed.share.phase, "stopped");
  assert.equal(failed.share.target, null);
  assert.equal(startPreviewShare(failed), failed);
  const revoked = invalidatePreview(selected, "permissionRevoked");
  assert.equal(selectPreviewWindow(revoked, other).share, revoked.share);
});
