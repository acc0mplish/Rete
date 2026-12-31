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

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function asyncOfferFixture() {
  const bytes = new Map<number, Uint8Array | undefined>([
    [0, Uint8Array.from([1])],
    [3, Uint8Array.from([2])],
  ]);
  const fixture = fakeQueue([dropRow(0, "file-1", "complete", 1)], bytes);
  const pending = deferred<boolean>();
  const offers: unknown[] = [];
  return {
    fixture,
    pending,
    offers,
    session: { offerFiles: (files: unknown) => { offers.push(files); return pending.promise; } },
  };
}

test("a delayed offer reports success only after the link resolves true", async () => {
  const { fixture, pending, offers, session } = asyncOfferFixture();
  const offering = offerCompletedDrop(fixture.queue, session, {
    loadFiles: loader(), createTransfer: () => fakeTransfer().transfer,
  });
  await Promise.resolve();
  assert.equal(offers.length, 1);
  pending.resolve(true);
  assert.equal(await offering, "sent");
});

test("a delayed false fails the current operation and allows retry, while stale false is not a failed current operation", async () => {
  const { fixture, pending, session } = asyncOfferFixture();
  const first = offerCompletedDrop(fixture.queue, session, {
    loadFiles: loader(), createTransfer: () => fakeTransfer().transfer,
  });
  await Promise.resolve();
  pending.resolve(false);
  assert.equal(await first, "failed");

  const retryPending = deferred<boolean>();
  const retry = offerCompletedDrop(fixture.queue, {
    offerFiles: () => retryPending.promise,
  }, {
    loadFiles: loader(), createTransfer: () => fakeTransfer().transfer,
  });
  await Promise.resolve();
  retryPending.resolve(true);
  assert.equal(await retry, "sent");

  const stalePending = deferred<boolean>();
  let allowed = true;
  const stale = offerCompletedDrop(fixture.queue, {
    offerFiles: () => stalePending.promise,
  }, {
    loadFiles: loader(), createTransfer: () => fakeTransfer().transfer,
    stillAllowed: () => allowed,
  });
  await Promise.resolve();
  allowed = false;
  stalePending.resolve(false);
  assert.equal(await stale, "stale");
});

test("a delayed rejection reports failure after the link rejects, not a synchronous sent", async () => {
  const { fixture, pending, session } = asyncOfferFixture();
  const offering = offerCompletedDrop(fixture.queue, session, {
    loadFiles: loader(), createTransfer: () => fakeTransfer().transfer,
  });
  await Promise.resolve();
  pending.reject(new Error("link rejected"));
  assert.equal(await offering, "failed");

  const retryPending = deferred<boolean>();
  const retry = offerCompletedDrop(fixture.queue, {
    offerFiles: () => retryPending.promise,
  }, {
    loadFiles: loader(), createTransfer: () => fakeTransfer().transfer,
  });
  await Promise.resolve();
  retryPending.resolve(true);
  assert.equal(await retry, "sent");
});

test("a revocation while the offer is pending makes even a resolved link result stale", async () => {
  const { fixture, pending, session } = asyncOfferFixture();
  let allowed = true;
  const offering = offerCompletedDrop(fixture.queue, session, {
    loadFiles: loader(), createTransfer: () => fakeTransfer().transfer,
    stillAllowed: () => allowed,
  });
  await Promise.resolve();
  allowed = false;
  pending.resolve(true);
  assert.equal(await offering, "stale");

  const { fixture: rejectedFixture, pending: rejected, session: rejecting } = asyncOfferFixture();
  let rejectedAllowed = true;
  const rejectingOffer = offerCompletedDrop(rejectedFixture.queue, rejecting, {
    loadFiles: loader(), createTransfer: () => fakeTransfer().transfer,
    stillAllowed: () => rejectedAllowed,
  });
  await Promise.resolve();
  rejectedAllowed = false;
  rejected.reject(new Error("revoked"));
  assert.equal(await rejectingOffer, "stale");
});

test("replaced rows while the offer is pending make the result stale for both success and failure", async () => {
  const { fixture, pending, session } = asyncOfferFixture();
  const offering = offerCompletedDrop(fixture.queue, session, {
    loadFiles: loader(), createTransfer: () => fakeTransfer().transfer,
  });
  await Promise.resolve();
  fixture.setRows([dropRow(2, "new-file", "complete", 1)]);
  pending.resolve(true);
  assert.equal(await offering, "stale");

  const { fixture: failedFixture, pending: failedPending, session: failing } = asyncOfferFixture();
  const failingOffer = offerCompletedDrop(failedFixture.queue, failing, {
    loadFiles: loader(), createTransfer: () => fakeTransfer().transfer,
  });
  await Promise.resolve();
  failedFixture.setRows([dropRow(3, "replacement", "complete", 1)]);
  failedPending.resolve(false);
  assert.equal(await failingOffer, "stale");

  // The replacement batch itself can be offered afterwards.
  const nextPending = deferred<boolean>();
  const next = offerCompletedDrop(failedFixture.queue, {
    offerFiles: () => nextPending.promise,
  }, {
    loadFiles: loader(), createTransfer: () => fakeTransfer().transfer,
  });
  await Promise.resolve();
  nextPending.resolve(true);
  assert.equal(await next, "sent");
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

test("concurrent offers of identical rows deliver once and the second is immediately stale", async () => {
  const { fixture, pending, offers, session } = asyncOfferFixture();
  const options = {
    loadFiles: loader(),
    createTransfer: () => fakeTransfer().transfer,
    stillAllowed: () => true,
  };
  const first = offerCompletedDrop(fixture.queue, session, options);
  const second = offerCompletedDrop(fixture.queue, session, options);
  let secondOutcome: string | undefined;
  void second.then((outcome) => { secondOutcome = outcome; });
  await new Promise<void>((resolve) => { setTimeout(resolve, 0); });
  const immediateSecond = secondOutcome;
  pending.resolve(true);
  const [firstOutcome, settledSecond] = await Promise.all([first, second]);
  assert.equal(immediateSecond, "stale");
  assert.equal(firstOutcome, "sent");
  assert.equal(settledSecond, "stale");
  assert.equal(offers.length, 1);
});

test("acknowledged rows are stale on a repeat offer while replacement rows are allowed", async () => {
  const { fixture, pending, offers, session } = asyncOfferFixture();
  const first = offerCompletedDrop(fixture.queue, session, {
    loadFiles: loader(),
    createTransfer: () => fakeTransfer().transfer,
    stillAllowed: () => true,
  });
  await Promise.resolve();
  pending.resolve(true);
  assert.equal(await first, "sent");
  assert.equal(offers.length, 1);

  assert.equal(await offerCompletedDrop(fixture.queue, session, {
    loadFiles: loader(),
    createTransfer: () => fakeTransfer().transfer,
    stillAllowed: () => true,
  }), "stale");
  assert.equal(offers.length, 1);

  fixture.setRows([dropRow(3, "file-2", "complete", 1)]);
  assert.equal(await offerCompletedDrop(fixture.queue, session, {
    loadFiles: loader(),
    createTransfer: () => fakeTransfer().transfer,
    stillAllowed: () => true,
  }), "sent");
  assert.equal(offers.length, 2);
});

test("a refused second file on the transfer fails the batch without offering a partial set", async () => {
  const bytes = new Map<number, Uint8Array | undefined>([
    [0, Uint8Array.from([1])],
    [1, Uint8Array.from([2])],
  ]);
  const fixture = fakeQueue([
    dropRow(0, "file-1", "complete", 1),
    dropRow(1, "file-2", "complete", 1),
  ], bytes);
  let adds = 0;
  const transfer = {
    items: {
      add() {
        adds++;
        return adds === 2 ? null : {};
      },
    },
  } as unknown as DataTransfer;
  const offers: unknown[] = [];
  assert.equal(await offerCompletedDrop(fixture.queue, {
    offerFiles: (offered: unknown) => { offers.push(offered); return true; },
  }, {
    loadFiles: loader(),
    createTransfer: () => transfer,
  }), "failed");
  assert.equal(adds, 2);
  assert.equal(offers.length, 0);
});

test("a completed byte length that differs from its row size fails without offering a partial set", async () => {
  const bytes = new Map<number, Uint8Array | undefined>([
    [0, Uint8Array.from([1])],
    [1, Uint8Array.from([2])],
  ]);
  const fixture = fakeQueue([
    dropRow(0, "file-1", "complete", 1),
    dropRow(1, "file-2", "complete", 3),
  ], bytes);
  const offers: unknown[] = [];
  assert.equal(await offerCompletedDrop(fixture.queue, {
    offerFiles: (offered: unknown) => { offers.push(offered); return true; },
  }, {
    loadFiles: loader(),
    createTransfer: () => fakeTransfer().transfer,
  }), "failed");
  assert.equal(offers.length, 0);
});
