import assert from "node:assert/strict";
import { test } from "node:test";
import { TRANSFER_CHUNK, TransferStage } from "../src/lib/transfer-stage.ts";

test("only complete files are observable and published bytes are isolated", async () => {
  const stage = new TransferStage();
  const signal = new AbortController().signal;
  const offsets: number[] = [];
  const progress: number[] = [];
  await stage.receive(7, TRANSFER_CHUNK + 1, async (offset, length) => {
    assert.equal(stage.completed(7), undefined);
    offsets.push(offset);
    return new Uint8Array(length).fill(7);
  }, signal, (bytes) => {
    assert.equal(stage.has(7), false);
    progress.push(bytes);
  });
  assert.deepEqual(offsets, [0, TRANSFER_CHUNK]);
  assert.deepEqual(progress, [TRANSFER_CHUNK]);
  const complete = stage.completed(7);
  assert.ok(complete);
  assert.deepEqual(complete, new Uint8Array(TRANSFER_CHUNK + 1).fill(7));
  complete.fill(0);
  assert.equal(stage.completed(7)?.[0], 7);
  await assert.rejects(stage.receive(7, 0, async () => new Uint8Array(), signal, assert.fail));
  await stage.receive(8, 0, async () => assert.fail("empty file read"), signal, assert.fail);
  assert.deepEqual(stage.completed(8), new Uint8Array());
});

test("abort detaches a stalled read and drops staging before late bytes arrive", async () => {
  const stage = new TransferStage();
  const active = new AbortController();
  let finish!: (chunk: Uint8Array) => void;
  let reading!: () => void;
  const started = new Promise<void>((resolve) => { reading = resolve; });
  const attempt = stage.receive(1, TRANSFER_CHUNK + 1, async (offset, length) => {
    if (!offset) return new Uint8Array(length);
    return new Promise((resolve) => {
      finish = resolve;
      reading();
    });
  }, active.signal, () => {});
  await started;
  assert.equal(stage.completed(1), undefined);
  active.abort();
  await assert.rejects(attempt);
  assert.equal(stage.completed(1), undefined);
  await stage.receive(1, 1, async () => Uint8Array.of(3), new AbortController().signal, assert.fail);
  finish(Uint8Array.of(9));
  assert.deepEqual(stage.completed(1), Uint8Array.of(3));
});

test("short, oversized, or exceptional chunks after progress never commit", async () => {
  const stage = new TransferStage();
  for (const readLast of [
    async () => new Uint8Array(), async () => new Uint8Array(2),
    async () => { throw new Error("synthetic private detail"); },
  ]) {
    await assert.rejects(stage.receive(1, TRANSFER_CHUNK + 1,
      async (offset, length) => offset ? readLast() : new Uint8Array(length),
      new AbortController().signal, () => {}));
    assert.equal(stage.has(1), false);
  }
});
