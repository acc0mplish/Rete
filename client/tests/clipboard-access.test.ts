import assert from "node:assert/strict";
import test from "node:test";
import {
  clipboardDecision, clipboardDirections, clipboardTypes,
  type ClipboardAccessState, type ClipboardMethod, type ClipboardPlatform,
} from "../src/lib/clipboard-access.ts";

const all = {
  text: { "to-host": true, "to-controller": true },
  image: { "to-host": true, "to-controller": true },
  file: { "to-host": true, "to-controller": true },
};
const state: ClipboardAccessState = {
  scope: { sessionId: "synthetic", targetId: "target", generation: 1 },
  platform: "web", active: true, consent: true, capabilities: all, policy: all,
};

test("platform behavior bounds each independently granted cell", () => {
  const expectations: Record<ClipboardPlatform, readonly (ClipboardMethod | null)[]> = {
    web: ["text-sync", "text-sync", null, null, "paste-files", "download-files"],
    "android-host": ["receive-text", null, null, null, null, null],
    "android-controller": ["send-text", "receive-text", null, null, "share-files", "save-files"],
  };
  for (const platform of Object.keys(expectations) as ClipboardPlatform[]) {
    let index = 0;
    for (const type of clipboardTypes) {
      for (const direction of clipboardDirections) {
        const method = expectations[platform][index++];
        assert.deepEqual(clipboardDecision({ ...state, platform }, type, direction),
          method ? { status: "allowed", method } : { status: "unavailable" });
      }
    }
  }
});

test("missing scope, capability, consent, and cell policy fail closed", () => {
  assert.deepEqual(clipboardDecision(undefined, "text", "to-host"), { status: "unavailable" });
  for (const scope of [
    { ...state.scope, sessionId: "" }, { ...state.scope, targetId: "" },
    { ...state.scope, generation: NaN }, { ...state.scope, generation: -1 },
  ]) {
    assert.equal(clipboardDecision({ ...state, scope }, "text", "to-host").status, "unavailable");
  }
  const policy = { file: { "to-controller": true } };
  for (const [change, status] of [
    [{ capabilities: {} }, "unavailable"],
    [{ consent: false }, "denied"],
    [{ active: false }, "denied"],
    [{ policy }, "unavailable"],
    [{ policy: { file: { "to-host": false } } }, "denied"],
  ] as const) {
    assert.equal(clipboardDecision({ ...state, ...change }, "file", "to-host").status, status);
  }
  assert.deepEqual(clipboardDecision({ ...state, policy }, "file", "to-controller"),
    { status: "allowed", method: "download-files" });
});
