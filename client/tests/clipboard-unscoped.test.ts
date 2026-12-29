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

for (const previouslyApproved of [false, true]) {
  test(`personal files stay unscoped across approval changes (prior grant: ${previouslyApproved})`, () => {
    const transfer = createClipboardTransfer({
      async prepare() { throw new Error("Unexpected preparation"); },
      audit() {},
    });
    const route = { scope: state.scope, type: "file", direction: "to-host" } as const;
    if (previouslyApproved) transfer.update(state);
    const dt = { items: [{ kind: "file", getAsFile: () => new File(["x"], "sample.txt") }] } as unknown as DataTransfer;
    const personal = LocalFiles.fromDataTransfer(dt);
    assert.ok(personal);
    const original = captureClipboardApproval(transfer, route);
    const scoped = LocalFiles.fromDataTransfer(dt, original);
    assert.equal(!!scoped, previouslyApproved);
    transfer.update();
    transfer.update(state);
    const fresh = captureClipboardApproval(transfer, route);
    assert.ok(fresh);
    assert.throws(() => personal.withClipboardApproval(fresh, 1), { name: "AbortError" });
    assert.deepEqual(personal.items()[0]?.path, ["sample.txt"]);
    if (scoped) {
      assert.throws(() => scoped.withClipboardApproval(fresh, 1), { name: "AbortError" });
      assert.throws(() => scoped.items(), { name: "AbortError" });
    }
    const current = LocalFiles.fromDataTransfer(dt, fresh);
    assert.ok(current);
    assert.equal(current.withClipboardApproval(fresh, 1), current);
  });
}
