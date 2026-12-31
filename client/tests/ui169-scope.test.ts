import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createSessionPower, type SessionPowerSnapshot } from "../src/lib/session-power.ts";
import {
  isActiveSessionPowerSession,
  remotePowerControlState,
} from "../src/lib/session-power-scope.ts";

function snapshot(
  availability: SessionPowerSnapshot["availability"],
  phase: SessionPowerSnapshot["phase"],
  hostPower?: SessionPowerSnapshot["hostPower"],
): SessionPowerSnapshot {
  return Object.freeze({ availability, phase, ...(hostPower ? { hostPower } : {}) });
}

test("remote power only attaches to a live session or a legacy binding without state", () => {
  assert.equal(isActiveSessionPowerSession({ state: "live" }), true);
  assert.equal(isActiveSessionPowerSession({ id: "legacy-binding" }), true);
  for (const state of ["connecting", "waiting", "reconnecting", "closed", "disconnected"]) {
    assert.equal(isActiveSessionPowerSession({ state }), false, state);
  }
  assert.equal(isActiveSessionPowerSession(null), false);
  assert.equal(isActiveSessionPowerSession(undefined), false);
  assert.equal(isActiveSessionPowerSession("live"), false);
});

test("toolbar control state denies requests and stale cancel affordances for unsupported or revoked hosts", () => {
  for (const availability of ["denied", "excluded", "unsupported", "revoked"] as const) {
    const state = remotePowerControlState(snapshot(availability, "idle", {
      state: "battery", percent: 50,
    }));
    assert.equal(state.requestVisible, true, availability);
    assert.equal(state.requestEnabled, false, availability);
    assert.equal(state.cancelVisible, false, availability);
    assert.equal(state.hostPowerVisible, false, availability);
  }
  const allowed = remotePowerControlState(snapshot("allowed", "idle", { state: "charging", percent: 80 }));
  assert.equal(allowed.requestEnabled, true);
  assert.equal(allowed.hostPowerVisible, true);
  const requesting = remotePowerControlState(snapshot("allowed", "requesting"));
  assert.equal(requesting.requestEnabled, false);
  assert.equal(requesting.cancelVisible, true);
  const held = remotePowerControlState(snapshot("allowed", "held"));
  assert.equal(held.requestVisible, false);
  assert.equal(held.cancelVisible, true);
});

test("disconnected hosts keep only cleanup recovery and never stale request/cancel controls", () => {
  for (const phase of ["idle", "requesting", "held", "releasing", "acquireFailed"] as const) {
    const state = remotePowerControlState(snapshot("disconnected", phase));
    assert.equal(state.requestVisible, false, phase);
    assert.equal(state.cancelVisible, false, phase);
    assert.equal(state.hostPowerVisible, false, phase);
    assert.equal(state.retryReleaseVisible, false, phase);
  }
  const failed = remotePowerControlState(snapshot("disconnected", "releaseFailed"));
  assert.equal(failed.requestVisible, false);
  assert.equal(failed.cancelVisible, false);
  assert.equal(failed.retryReleaseVisible, true);
});

test("ending a session controller clears its snapshot so stale requests are not dispatched", async () => {
  const scope = { ownerId: "owner", sessionId: "session", connectionEpoch: 1, deviceId: "host" };
  let acquires = 0;
  let releases = 0;
  const controller = createSessionPower({
    authority: {
      read: () => ({ scope, access: "allowed", hostPower: { state: "charging", percent: 42 } }),
      subscribe: () => () => {},
    },
    async acquire() {
      acquires++;
      return { async release() { releases++; } };
    },
  });
  assert.equal(remotePowerControlState(controller.getSnapshot()).requestEnabled, true);
  await controller.request();
  assert.equal(remotePowerControlState(controller.getSnapshot()).cancelVisible, true);
  assert.equal(controller.getSnapshot().phase, "held");
  await controller.end();
  const ended = remotePowerControlState(controller.getSnapshot());
  assert.equal(controller.getSnapshot().availability, "disconnected");
  assert.equal(ended.requestVisible, false);
  assert.equal(ended.cancelVisible, false);
  assert.equal(ended.hostPowerVisible, false);
  await controller.request();
  assert.equal(acquires, 1);
  assert.equal(releases, 1);
});

test("toolbar marks local and remote scopes distinctly and cleans up owned controls on unmount", () => {
  const source = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");
  const toolbar = source("components/SessionToolbar.tsx");
  assert.match(toolbar, /isActiveSessionPowerSession\(/);
  assert.match(toolbar, /data-power-scope="remote"/);
  assert.match(toolbar, /useLayoutEffect\(\(\) => \(\) => \{ void controller\.cancel\(\); \}, \[controller\]\)/);
  assert.match(source("components/SessionPowerControl.tsx"), /data-power-scope="remote"/);
  assert.match(source("components/LocalPower.tsx"), /data-power-scope="local"/);
  assert.match(source("components/SessionPower.tsx"), /remotePowerControlState\(/);
});
