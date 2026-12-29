import assert from "node:assert/strict";
import test from "node:test";
import type { ClipboardAccessState } from "../src/lib/clipboard-access.ts";
import { captureClipboardApproval } from "../src/lib/clipboard-reentry.ts";
import { createClipboardTransfer } from "../src/lib/clipboard-transfer.ts";
import { LocalFiles } from "../src/lib/files.ts";

const file = { "to-host": true, "to-controller": true } as const;
const state: ClipboardAccessState = {
  scope: { sessionId: "1", targetId: "test", generation: 1, approvalGeneration: 1 },
  active: true, consent: true, platform: "web", capabilities: { file }, policy: { file },
};

function grant(targetId: string) {
  const transfer = createClipboardTransfer({
    async prepare() { throw new Error("Unexpected preparation"); },
    audit() {},
  });
  const scope = { ...state.scope, targetId };
  transfer.update({ ...state, scope });
  const approval = captureClipboardApproval(transfer, { scope, type: "file", direction: "to-host" });
  assert.ok(approval);
  return { approval, revoke: () => transfer.update() };
}

for (const target of ["test", "other"]) {
  test(`distinct same-session file approval cannot replace the original for ${target}`, () => {
    const a = grant("test");
    const b = grant(target);
    const dt = { items: [{ kind: "file", getAsFile: () => new File(["x"], "sample.txt") }] };
    const files = LocalFiles.fromDataTransfer(dt as unknown as DataTransfer, a.approval);
    assert.ok(files);
    assert.equal(files.withClipboardApproval(a.approval, 1), files);
    assert.throws(() => files.withClipboardApproval(a.approval, 2), { name: "AbortError" });
    const rebind = () => files.withClipboardApproval(b.approval, 1);
    assert.throws(rebind, { name: "AbortError" });
    b.revoke();
    assert.throws(rebind, { name: "AbortError" });
    assert.equal(files.items().length, 1);
    a.revoke();
    assert.throws(() => files.items(), { name: "AbortError" });
  });
}
