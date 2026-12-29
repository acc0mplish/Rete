import assert from "node:assert/strict";
import { test } from "node:test";
import type { TransferAccess } from "../src/lib/transfer-eligibility.ts";
import { TransferQueueModel } from "../src/lib/transfer-queue.ts";
import { TRANSFER_CHUNK } from "../src/lib/transfer-stage.ts";

const allow: TransferAccess = {
  filePolicy: "allow", direction: "download", route: "direct",
  negotiated: { independent: true, clipboard: true },
};
const file = (size: number) => ({ size, origin: "independent" as const, path: ["private-folder", "private-file"] });
const totals = (count = 0, bytes = 0) => ({ count, bytes });

test("failed staged bytes survive a retry as separate immutable attempt summaries", async () => {
  let fail = true;
  const model = new TransferQueueModel([file(0), file(TRANSFER_CHUNK + 1)], allow,
    async (_id, _route, offset, length) => {
      if (fail && offset) throw new Error("private transport failure");
      return new Uint8Array(length);
    });
  assert.equal(await model.approve([0, 1], "start"), true);
  const initial = model.auditSummaries();
  fail = false;
  assert.equal(await model.approve([1], "retry"), true);
  assert.equal(initial.length, 1);
  assert.deepEqual(model.auditSummaries(), [{
    decision: "approved", approved: totals(2, TRANSFER_CHUNK + 1),
    complete: totals(1, 0), failed: totals(1, TRANSFER_CHUNK), cancelled: totals(), revoked: totals(),
  }, {
    decision: "retryApproved", approved: totals(1, TRANSFER_CHUNK + 1),
    complete: totals(1, TRANSFER_CHUNK + 1), failed: totals(), cancelled: totals(), revoked: totals(),
  }]);
  assert.ok(Object.isFrozen(initial));
  assert.ok(Object.isFrozen(initial[0]));
  assert.ok(Object.isFrozen(initial[0].failed));
  assert.doesNotMatch(JSON.stringify(initial), /private|path|actor|identity/);
});

for (const interruption of ["cancel", "revoke", "destroy"] as const) {
  test(`${interruption} counts completed, staged and unstarted files once`, async () => {
    const model = new TransferQueueModel([file(2), file(TRANSFER_CHUNK + 1), file(3)], allow,
      async (_id, _route, _offset, length) => new Uint8Array(length));
    model.subscribe(() => {
      if (model.snapshot()[1]?.bytes !== TRANSFER_CHUNK) return;
      if (interruption === "cancel") model.cancel();
      if (interruption === "revoke") model.setAccess({ ...allow, filePolicy: "deny" });
      if (interruption === "destroy") model.destroy();
    });
    assert.equal(await model.approve([0, 1, 2], "start"), true);
    assert.deepEqual(model.auditSummaries(), [{
      decision: "approved", approved: totals(3, TRANSFER_CHUNK + 6),
      complete: totals(1, 2), failed: totals(),
      cancelled: interruption === "revoke" ? totals() : totals(2, TRANSFER_CHUNK),
      revoked: interruption === "revoke" ? totals(2, TRANSFER_CHUNK) : totals(),
    }]);
    assert.equal(await model.approve([1, 2], "retry"), false);
    assert.equal(model.auditSummaries().length, 1);
  });
}
