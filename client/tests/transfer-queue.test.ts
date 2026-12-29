import assert from "node:assert/strict";
import { test } from "node:test";
import type { TransferAccess, TransferFile } from "../src/lib/transfer-eligibility.ts";
import { TransferQueueModel } from "../src/lib/transfer-queue.ts";
import { TRANSFER_CHUNK } from "../src/lib/transfer-stage.ts";

const access: TransferAccess = {
  filePolicy: "allow", negotiated: { independent: true, clipboard: true }, direction: "download", route: "direct",
};

function files(...sizes: number[]): TransferFile[] {
  return sizes.map((size, id) => ({
    path: ["private-folder", `private-file-${id}`], origin: id % 2 ? "clipboard" : "independent", size,
  }));
}

test("explicit approval uses display order and retry includes only approved failed rows", async () => {
  const reads: number[] = [];
  let firstRun = true;
  const model = new TransferQueueModel(files(1, 1, 1, 1), access, async (id, route, offset, length) => {
    assert.equal(route, "direct");
    assert.equal(offset, 0);
    reads.push(id);
    if (firstRun && id !== 0) throw new Error("private transport detail");
    return new Uint8Array(length);
  });
  model.move(2, -1);
  assert.deepEqual(reads, []);
  assert.equal(await model.approve([0, 0], "start"), false);
  assert.equal(await model.approve([1, 0, 2, 3], "start"), true);
  assert.deepEqual(reads, [0, 2, 1, 3]);
  assert.equal(await model.approve([0, 2], "retry"), false);
  firstRun = false;
  assert.equal(await model.approve([1, 2], "retry"), true);
  assert.deepEqual(reads, [0, 2, 1, 3, 2, 1]);
  assert.deepEqual(model.snapshot().map(({ state }) => state), ["complete", "complete", "complete", "failed"]);
  assert.equal(model.hasComplete(3), false);
  assert.deepEqual(model.audit().find(({ event }) => event === "retryApproved"), { event: "retryApproved", count: 2 });
  assert.doesNotMatch(JSON.stringify(model.audit()), /private|name|path|body/);
});

for (const stop of ["cancel", "revoke", "route"] as const) {
  test(`${stop} aborts in-flight bytes and stops the remaining approved files`, async () => {
    let resume!: (bytes: Uint8Array) => void;
    let notify!: () => void;
    const paused = new Promise<void>((resolve) => { notify = resolve; });
    const reads: number[] = [];
    let readSignal: AbortSignal | undefined;
    const model = new TransferQueueModel(files(1, TRANSFER_CHUNK + 1, 1), access,
      async (id, _route, offset, length, signal) => {
        reads.push(id);
        if (!offset) return new Uint8Array(length);
        readSignal = signal;
        return new Promise((resolve) => {
          resume = resolve;
          notify();
        });
      });
    const attempt = model.approve([0, 1, 2], "start");
    await paused;
    assert.equal(model.snapshot()[1].bytes, TRANSFER_CHUNK);
    assert.equal(model.hasComplete(1), false);
    assert.equal(await model.approve([2], "start"), false);
    if (stop === "cancel") model.cancel();
    if (stop === "revoke") model.setAccess({ ...access, filePolicy: "deny" });
    if (stop === "route") model.setAccess({ ...access, route: "relay" });
    assert.equal(readSignal?.aborted, true);
    await attempt;
    resume(Uint8Array.of(9));
    assert.equal(model.hasComplete(0), true);
    assert.equal(model.hasComplete(1), false);
    assert.equal(model.hasComplete(2), false);
    assert.deepEqual(reads, [0, 1, 1]);
    const state = stop === "cancel" ? "cancelled" : "failed";
    assert.deepEqual(model.snapshot().map((row) => [row.state, row.bytes]), [
      ["complete", 1], [state, 0], [state, 0],
    ]);
    if (stop === "revoke") assert.equal(await model.approve([1, 2], "retry"), false);
    model.destroy();
    model.destroy();
    assert.equal(model.hasComplete(0), false);
    assert.deepEqual(model.snapshot(), []);
    assert.equal(await model.approve([1], "retry"), false);
  });
}
