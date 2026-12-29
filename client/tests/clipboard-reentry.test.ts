import assert from "node:assert/strict";
import test from "node:test";
import type { ClipboardAccessState, ClipboardRoute } from "../src/lib/clipboard-access.ts";
import { captureClipboardApproval } from "../src/lib/clipboard-reentry.ts";
import { createClipboardTransfer } from "../src/lib/clipboard-transfer.ts";

const text = { "to-host": true } as const;
const file = { "to-host": true, "to-controller": true } as const;
const state: ClipboardAccessState = {
  scope: { sessionId: "1", targetId: "target", generation: 4, approvalGeneration: 5 },
  active: true, consent: true, platform: "web", capabilities: { text, file }, policy: { text, file },
};
const route: ClipboardRoute = { scope: state.scope, direction: "to-host", type: "file" };

function fixture() {
  const transfer = createClipboardTransfer({
    async prepare() { throw new Error("Unexpected preparation"); },
    audit() {},
  });
  transfer.update(state);
  return transfer;
}

test("approval requires matching route, registered target, and approval generation", () => {
  const transfer = fixture();
  for (const scope of [
    { ...state.scope, sessionId: "2" }, { ...state.scope, targetId: "other" },
    { ...state.scope, generation: 3 }, { ...state.scope, approvalGeneration: 4 },
  ]) {
    assert.equal(captureClipboardApproval(transfer, { ...route, scope }), null);
  }
  const approval = captureClipboardApproval(transfer, route);
  assert.ok(approval);
  assert.throws(() => approval.check("download-files", "1"), { name: "AbortError" });
  assert.throws(() => approval.check("paste-files", "2"), { name: "AbortError" });
  transfer.update({ ...state, scope: { ...state.scope } });
  approval.check("paste-files", "1");
});

test("revocation, disconnect and either generation change permanently retire captured approval", () => {
  for (const next of [
    undefined, { ...state, active: false }, { ...state, consent: false },
    { ...state, scope: { ...state.scope, generation: 6 } },
    { ...state, scope: { ...state.scope, approvalGeneration: 6 } },
  ]) {
    const transfer = fixture();
    const approval = captureClipboardApproval(transfer, route);
    assert.ok(approval);
    transfer.update(next);
    transfer.update(state);
    assert.throws(() => approval.check("paste-files"), { name: "AbortError" });
    assert.ok(captureClipboardApproval(transfer, route));
  }
});

test("text-only permission and Android methods cannot open browser file paths", () => {
  const transfer = fixture();
  transfer.update({ ...state, policy: { text } });
  assert.ok(captureClipboardApproval(transfer, { ...route, type: "text" }));
  assert.equal(captureClipboardApproval(transfer, { ...route, type: "image" }), null);
  assert.equal(captureClipboardApproval(transfer, route), null);
  assert.equal(captureClipboardApproval(transfer, { ...route, direction: "to-controller" }), null);
  transfer.update({ ...state, platform: "android-controller" });
  const approval = captureClipboardApproval(transfer, route);
  assert.ok(approval);
  assert.throws(() => approval.check("paste-files"), { name: "AbortError" });
});
