import assert from "node:assert/strict";
import { test } from "node:test";
import { offerCompletedDrop, type DropOfferQueue } from "../src/lib/transfer-session-offer.ts";

type Row = ReturnType<DropOfferQueue["snapshot"]>["rows"][number];

function dropRow(id: number, name: string, state: Row["state"], size = 2) {
  return { id, state, bytes: state === "complete" ? size : 0, origin: "independent" as const, path: [name], size };
}

function fakeQueue(initial: Row[], bytes: Map<number, Uint8Array | undefined>) {
  let view = { rows: initial, bytes: 0, large: false, busy: false, reason: null };
  const queue = {
    snapshot: () => view,
    completed: (id: number) => bytes.get(id),
  } as unknown as DropOfferQueue;
  return {
    queue,
    setRows(rows: Row[]) { view = { ...view, rows }; },
  };
}

function fakeTransfer() {
  const files: File[] = [];
  return {
    files,
    transfer: {
      items: { add(file: File) { files.push(file); } },
    } as unknown as DataTransfer,
  };
}

function loader(fromDataTransfer: (transfer: DataTransfer) => unknown = (transfer) => ({ transfer })) {
  return async () => ({
    LocalFiles: {
      fromDataTransfer(transfer: DataTransfer) { return fromDataTransfer(transfer); },
    },
  }) as never;
}

test("completed drop rows are offered once after approval and stale batches offer nothing", async () => {
  const rows = [
    dropRow(0, "file-1", "complete", 2),
    dropRow(1, "file-2", "complete", 0),
  ];
  const bytes = new Map<number, Uint8Array | undefined>([
    [0, Uint8Array.from([1, 2])],
    [1, new Uint8Array()],
  ]);
  const fixture = fakeQueue(rows, bytes);
  const transfer = fakeTransfer();
  const offers: unknown[] = [];
  const session = { offerFiles(files: unknown) { offers.push(files); return true; } };
  let loads = 0;
  const outcome = await offerCompletedDrop(fixture.queue, session, {
    loadFiles: async () => { loads++; return (await loader()()) as never; },
    createTransfer: () => transfer.transfer,
  });
  assert.equal(outcome, "sent");
  assert.equal(loads, 1);
  assert.equal(offers.length, 1);
  assert.deepEqual(transfer.files.map((file) => file.name), ["file-1", "file-2"]);
  assert.deepEqual([...new Uint8Array(await transfer.files[0].arrayBuffer())], [1, 2]);
  assert.equal(transfer.files[1].size, 0);

  // Approval has not happened yet -> no module load and no offer.
  const ready = fakeQueue([dropRow(0, "file-1", "ready")], new Map());
  let readyLoads = 0;
  assert.equal(await offerCompletedDrop(ready.queue, { offerFiles: () => { throw new Error("unexpected"); } }, {
    loadFiles: async () => { readyLoads++; return (await loader()()) as never; },
    createTransfer: () => transfer.transfer,
  }), "stale");
  assert.equal(readyLoads, 0);
});

test("a context change while loading the module cancels the offer without duplication", async () => {
  const bytes = new Map<number, Uint8Array | undefined>([[0, Uint8Array.from([9])]]);
  const fixture = fakeQueue([dropRow(0, "file-1", "complete", 1)], bytes);
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const offers: unknown[] = [];
  const offering = offerCompletedDrop(fixture.queue, { offerFiles: (files: unknown) => { offers.push(files); return true; } }, {
    loadFiles: async () => { await pending; return (await loader()()) as never; },
    createTransfer: () => fakeTransfer().transfer,
  });
  fixture.setRows([dropRow(1, "other", "complete", 1)]);
  release();
  assert.equal(await offering, "stale");
  assert.equal(offers.length, 0);
});

test("failed and unavailable offers report precisely and can be retried once", async () => {
  const bytes = new Map<number, Uint8Array | undefined>([[0, Uint8Array.from([1])]]);
  const fixture = fakeQueue([dropRow(0, "file-1", "complete", 1)], bytes);
  assert.equal(await offerCompletedDrop(fixture.queue, { offerFiles: () => false }, {
    loadFiles: loader(), createTransfer: () => fakeTransfer().transfer,
  }), "failed");
  assert.equal(await offerCompletedDrop(fixture.queue, {
    offerFiles: () => { throw new Error("offline"); },
  }, {
    loadFiles: loader(), createTransfer: () => fakeTransfer().transfer,
  }), "failed");
  assert.equal(await offerCompletedDrop(fixture.queue, { offerFiles: () => true }, {
    loadFiles: async () => { throw new Error("excluded"); },
    createTransfer: () => fakeTransfer().transfer,
  }), "unavailable");
  assert.equal(await offerCompletedDrop(fixture.queue, { offerFiles: () => true }, {
    loadFiles: loader(() => null), createTransfer: () => fakeTransfer().transfer,
  }), "failed");
  // A cleared staging buffer cannot be offered.
  bytes.delete(0);
  assert.equal(await offerCompletedDrop(fixture.queue, { offerFiles: () => true }, {
    loadFiles: loader(), createTransfer: () => fakeTransfer().transfer,
  }), "failed");
});

test("a stillAllowed callback returning false aborts before offering any rows", async () => {
  const bytes = new Map<number, Uint8Array | undefined>([[0, Uint8Array.from([4])]]);
  const fixture = fakeQueue([dropRow(0, "file-1", "complete", 1)], bytes);
  const offers: unknown[] = [];
  const outcome = await offerCompletedDrop(fixture.queue, {
    offerFiles: (files: unknown) => { offers.push(files); return true; },
  }, {
    loadFiles: loader(),
    createTransfer: () => fakeTransfer().transfer,
    stillAllowed: () => false,
  });
  assert.equal(outcome, "stale");
  assert.equal(offers.length, 0);
});
