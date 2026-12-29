import assert from "node:assert/strict";
import { test } from "node:test";
import { clipboardDecision, type ClipboardAccessState } from "../src/lib/clipboard-access.ts";
import { createClipboardTransfer, type ClipboardItem } from "../src/lib/clipboard-transfer.ts";
import type { TransferAccess, TransferOrigin } from "../src/lib/transfer-eligibility.ts";
import { TransferQueueModel } from "../src/lib/transfer-queue.ts";
import { TRANSFER_CHUNK } from "../src/lib/transfer-stage.ts";

const access: TransferAccess = {
  filePolicy: "allow", negotiated: { independent: true, clipboard: true }, direction: "download", route: "direct",
};
const file = (origin: TransferOrigin, size = 1) => ({ path: [origin], origin, size });

for (const allowed of ["independent", "clipboard"] as const) {
  const denied = allowed === "independent" ? "clipboard" : "independent";
  test(`only ${allowed} negotiated: unsupported selection performs no reads`, async () => {
    const reads: number[] = [];
    const model = new TransferQueueModel([file(allowed), file(denied)],
      { ...access, negotiated: { ...access.negotiated, [denied]: false } }, async (id) => {
        reads.push(id);
        return Uint8Array.of(77);
      });
    assert.equal(model.block([1], "start"), "unsupported");
    assert.equal(await model.approve([1], "start"), false);
    assert.equal(await model.approve([0, 1], "start"), false);
    assert.deepEqual(reads, []);
    assert.equal(await model.approve([0], "start"), true);
    assert.deepEqual(reads, [0]);
    assert.deepEqual(model.snapshot().map(({ state, bytes }) => [state, bytes]), [["complete", 1], ["ready", 0]]);
  });
}

for (const lost of ["clipboard", "independent"] as const) {
  test(`loss of ${lost} during a read revokes only that class`, async () => {
    const reads: number[] = [];
    const { promise: paused, resolve: notify } = Promise.withResolvers<AbortSignal>();
    const { promise: tail, resolve: release } = Promise.withResolvers<Uint8Array>();
    let stall = true;
    const model = new TransferQueueModel([
      file("independent"), file("clipboard", TRANSFER_CHUNK + 1), file("clipboard"), file("independent"),
    ], access, async (id, _route, offset, length, signal) => {
      reads.push(id);
      if (stall && offset > 0) {
        notify(signal);
        return tail;
      }
      return new Uint8Array(length).fill(77);
    });
    const attempt = model.approve([0, 1, 2, 3], "start");
    const signal = await paused;
    assert.equal(model.snapshot()[1].bytes, TRANSFER_CHUNK);
    model.setAccess({ ...access, negotiated: { ...access.negotiated, [lost]: false } });
    assert.equal(signal.aborted, lost === "clipboard");
    release(Uint8Array.of(77));
    await attempt;
    assert.equal(model.hasComplete(0), true);
    assert.equal(model.hasComplete(1), lost === "independent");
    assert.deepEqual(reads, lost === "clipboard" ? [0, 1, 1, 3] : [0, 1, 1, 2]);
    assert.deepEqual(model.snapshot().map(({ state, bytes }) => [state, bytes]), lost === "clipboard"
      ? [["complete", 1], ["failed", 0], ["failed", 0], ["complete", 1]]
      : [["complete", 1], ["complete", TRANSFER_CHUNK + 1], ["complete", 1], ["failed", 0]]);
    assert.deepEqual(model.auditSummaries()[0].revoked, lost === "clipboard"
      ? { count: 2, bytes: TRANSFER_CHUNK } : { count: 1, bytes: 0 });
    const retry = lost === "clipboard" ? [1, 2] : [3];
    assert.equal(await model.approve(retry, "retry"), false);
    model.setAccess(access);
    assert.deepEqual(model.snapshot().filter(({ id, state }) => retry.includes(id) && state === "failed")
      .map(({ id }) => id), retry);
    stall = false;
    assert.equal(await model.approve(retry, "retry"), true);
    assert.ok(model.snapshot().every(({ state, bytes, size }) => state === "complete" && bytes === size));
  });
}

test("file negotiation preserves text dispatch and current image availability", async () => {
  const scope = { sessionId: "synthetic", targetId: "target", generation: 1 };
  const cells = { text: { "to-host": true }, image: { "to-host": true }, file: { "to-host": true } } as const;
  const state: ClipboardAccessState = {
    scope, platform: "web", active: true, consent: true, capabilities: cells, policy: cells,
  };
  const sent: ClipboardItem[] = [];
  const transfer = createClipboardTransfer({
    prepare: async () => (item) => { sent.push(item); return undefined; },
    audit: () => {},
  });
  const model = new TransferQueueModel([file("clipboard")], access, async () => assert.fail("unexpected read"));
  transfer.update(state);
  const route = { scope, type: "text", direction: "to-host" } as const;
  const body = { type: "text", body: "synthetic clipboard text" } as const;
  const ticket = transfer.queue(route, body);
  assert.ok(ticket);
  assert.equal(await transfer.confirm(ticket, route), "sent");
  model.setAccess({ ...access, negotiated: { independent: true, clipboard: false } });
  const next = { ...state, capabilities: { ...cells, file: { "to-host": false } } };
  transfer.update(next);
  assert.equal(await model.approve([0], "start"), false);
  const nextTicket = transfer.queue(route, body);
  assert.ok(nextTicket);
  assert.equal(await transfer.confirm(nextTicket, route), "sent");
  assert.deepEqual(sent, [body, body]);
  const imageRoute = { ...route, type: "image" } as const;
  assert.deepEqual(clipboardDecision(state, "image", "to-host"), { status: "unavailable" });
  assert.deepEqual(clipboardDecision(next, "image", "to-host"), { status: "unavailable" });
  assert.equal(transfer.queue(imageRoute, { type: "image", body: new Blob(["synthetic image"]) }), undefined);
});
