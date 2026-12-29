import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createWindowSharePreview, invalidatePreview, queuePreviewFrame, queuePreviewInput,
  refreshPreviewWindows, restorePreviewPermission, selectPreviewWindow,
  startPreviewShare, syncPreviewProps,
} from "../src/lib/window-share-preview.ts";

const target = { applicationId: "app", windowId: "id", generation: 1, title: "Plan" };
const props = { platform: "windows", windows: [target] };
const picked = selectPreviewWindow(createWindowSharePreview(props), target);
const live = startPreviewShare(picked);
const epoch = live.share.epoch;
const queued = queuePreviewFrame(queuePreviewInput(live, epoch, "key"), epoch, "frame");

test("changed props discard approval and both queues before further events", () => {
  assert.equal(syncPreviewProps(queued, { ...props, windows: [{ ...target }] }), queued);
  for (const changed of [
    { ...props, windows: [] }, { ...props, platform: "linux" },
    { ...props, platform: "win32" }, { ...props, windows: [{ ...target, generation: 2 }] },
    { ...props, windows: [target, { ...target, windowId: "other" }] },
  ]) {
    assert.equal(syncPreviewProps(picked, changed).share.target, null);
    const stopped = syncPreviewProps(queued, changed);
    assert.equal(stopped.share.target, null);
    assert.equal(stopped.share.audit?.discardedInputs, 1);
    assert.equal(stopped.share.audit?.discardedFrames, 1);
    const back = syncPreviewProps(stopped, props);
    assert.equal(startPreviewShare(back), back);
    for (const version of [epoch, back.share.epoch]) {
      assert.equal(queuePreviewFrame(back, version, "late"), back);
      assert.equal(queuePreviewInput(back, version, "late"), back);
    }
  }
});

test("only fresh permission followed by selection can restart after revocation", () => {
  const revoked = invalidatePreview(queued, "permissionRevoked");
  const refreshed = refreshPreviewWindows(invalidatePreview(revoked, "closed"), props.windows);
  const back = syncPreviewProps(syncPreviewProps(refreshed, { ...props, windows: [] }), props);
  const denied = selectPreviewWindow(back, target);
  assert.equal(denied.failure, "permissionRevoked");
  assert.equal(startPreviewShare(denied).share, revoked.share);
  const restored = restorePreviewPermission(denied);
  assert.equal(startPreviewShare(restored), restored);
  assert.equal(restored.share.audit, revoked.share.audit);
  const restarted = startPreviewShare(selectPreviewWindow(restored, target));
  assert.equal(restarted.share.phase, "sharing");
  assert.equal(queuePreviewFrame(restarted, epoch, "late"), restarted);
  assert.equal(queuePreviewInput(restarted, epoch, "late"), restarted);
});

for (const reason of ["closed", "replaced"] as const) {
  test(reason + " retires the selected generation across rerenders and permission changes", () => {
    const stopped = invalidatePreview(queued, reason);
    const same = syncPreviewProps(stopped, { ...props, windows: [{ ...target }] });
    const refreshed = refreshPreviewWindows(same, [{ ...target, title: "Renamed" }]);
    const restored = restorePreviewPermission(invalidatePreview(refreshed, "permissionRevoked"));
    for (const state of [stopped, same, refreshed, restored]) {
      const retry = selectPreviewWindow(state, target);
      assert.ok(retry.failure);
      assert.equal(startPreviewShare(retry).share.target, null);
    }
    const next = { ...target, generation: 2 };
    const observed = syncPreviewProps(restored, { ...props, windows: [target, next] });
    assert.deepEqual(observed.windows, [next]);
    const current = startPreviewShare(selectPreviewWindow(observed, next));
    assert.equal(current.share.phase, "sharing");
    assert.equal(current.share.target?.generation, 2);
    const rollback = refreshPreviewWindows(current, [target]);
    assert.equal(selectPreviewWindow(rollback, target).share.target, null);
  });
}

test("catalog additions and reordering require fresh approval without retiring a live window", () => {
  const other = { ...target, windowId: "other" };
  let state = queued;
  for (const windows of [[target, other], [other, target]]) {
    const previous = state.share.epoch;
    const changed = syncPreviewProps(state, { ...props, windows });
    assert.deepEqual(changed.windows, windows);
    assert.equal(startPreviewShare(changed), changed);
    const fresh = startPreviewShare(selectPreviewWindow(changed, target));
    assert.equal(fresh.share.phase, "sharing");
    assert.equal(queuePreviewFrame(fresh, previous, "late"), fresh);
    assert.equal(syncPreviewProps(fresh, { ...props, windows: windows.map(w => ({ ...w })) }), fresh);
    state = fresh;
  }
  const replaced = syncPreviewProps(state, { ...props, windows: [{ ...target, generation: 2 }] });
  assert.equal(selectPreviewWindow(syncPreviewProps(replaced, props), target).share.target, null);
});

for (const [next, reason] of [
  [{ ...target, windowId: "other" }, "closed"],
  [{ ...target, applicationId: "another" }, "closed"],
  [{ ...target, generation: 2, title: "Different" }, "replaced"],
] as const) {
  test(`loss of selected identity records ${reason} for ${JSON.stringify(next)}`, () => {
    for (const stopped of [
      refreshPreviewWindows(queued, [next]), syncPreviewProps(queued, { ...props, windows: [next] }),
    ]) {
      assert.equal(stopped.share.stopReason, reason);
      assert.equal(stopped.share.audit?.reason, reason);
      const back = refreshPreviewWindows(stopped, [target, next]);
      assert.equal(selectPreviewWindow(back, target).share.target, null);
      assert.equal(startPreviewShare(back), back);
      assert.equal(startPreviewShare(selectPreviewWindow(back, next)).share.phase, "sharing");
    }
  });
}
