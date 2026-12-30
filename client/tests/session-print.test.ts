import assert from "node:assert/strict";
import { test } from "node:test";
import { createPrintQueue, MAX_PRINT_BYTES, type PrintContext } from "../src/lib/session-print.ts";

const context = {
  syntheticPeers: true,
  scope: { sessionId: "synthetic-session", localPeerId: "controller", remotePeerId: "host", connectionEpoch: 1 },
  gates: {
    includedInBuild: true,
    enabled: true,
    organizationAllows: true,
    entitled: true,
    localSupportsPrint: true,
    remoteSupportsPrint: true,
  },
} satisfies PrintContext;

const { scope } = context;
const pdf = () => new TextEncoder().encode("%PDF-1.7\nsynthetic fixture\n%%EOF\n");
const noOutput = () => assert.fail("unexpected output");

test("revoked gates cannot prevent clearing ready bytes or replacing authority", async (t) => {
  const { proxy, revoke } = Proxy.revocable(context.gates, {});
  const queue = createPrintQueue(noOutput);
  queue.update({ ...context, gates: proxy });
  const ready = await queue.enqueue(scope, true, pdf);
  assert.equal(ready.status, "ready");
  if (ready.status !== "ready") return;

  const fill = t.mock.method(Uint8Array.prototype, "fill");
  revoke();
  queue.update(null);
  fill.mock.restore();
  const cleared = fill.mock.calls[0]?.this as Uint8Array;
  assert.equal(cleared.length, pdf().length);
  assert.ok(cleared.every(byte => byte === 0));
  assert.deepEqual(queue.getSnapshot(), { available: false, jobs: [] });

  queue.update(context);
  assert.equal(queue.approve(scope, ready.jobId, true).status, "not-ready");
  const fresh = await queue.enqueue(scope, true, pdf);
  assert.equal(fresh.status, "ready");
  if (fresh.status === "ready") assert.equal(queue.cancel(fresh.jobId).status, "cancelled");
});

test("defaults closed and requires every gate, synthetic peers and matching scope", async () => {
  const queue = createPrintQueue(noOutput);
  const load = () => assert.fail("unexpected load");
  assert.equal((await queue.enqueue(scope, true, load)).status, "blocked");
  for (const key of Object.keys(context.gates) as (keyof PrintContext["gates"])[]) {
    for (const value of [false, undefined, 1]) {
      queue.update({ ...context, gates: { ...context.gates, [key]: value } } as PrintContext);
      assert.equal(queue.getSnapshot().available, false, key);
      assert.equal((await queue.enqueue(scope, true, load)).status, "blocked", key);
    }
  }
  queue.update({ ...context, syntheticPeers: false } as unknown as PrintContext);
  assert.equal((await queue.enqueue(scope, true, load)).status, "blocked");
  queue.update(context);
  for (const change of [
    { connectionEpoch: 2 }, { sessionId: "other" }, { localPeerId: "other" }, { remotePeerId: "other" },
  ]) {
    assert.equal((await queue.enqueue({ ...scope, ...change }, true, load)).status, "blocked");
  }
  assert.equal((await queue.enqueue(scope, false, load)).status, "consent-required");
});

test("separate approval releases only the selected ready head and clears the borrowed copy", async () => {
  const source = pdf();
  let borrowed: Uint8Array | undefined;
  let calls = 0;
  const queue = createPrintQueue((bytes) => {
    calls++;
    assert.notEqual(bytes, source);
    assert.deepEqual(bytes, pdf());
    borrowed = bytes;
    return undefined;
  });
  queue.update(context);
  const first = queue.enqueue(scope, true, () => source);
  const second = await queue.enqueue(scope, true, pdf);
  const ready = await first;
  assert.equal(ready.status, "ready");
  assert.equal(second.status, "ready");
  if (ready.status !== "ready" || second.status !== "ready") return;
  assert.equal(calls, 0);
  assert.equal(queue.getSnapshot().jobs[0].byteLength, source.length);
  assert.equal(queue.approve(scope, ready.jobId, false).status, "approval-required");
  assert.equal(queue.approve(scope, second.jobId, true).status, "not-ready");
  assert.equal(queue.approve({ ...scope, connectionEpoch: 2 }, ready.jobId, true).status, "blocked");
  source.fill(255);
  assert.equal(queue.approve(scope, ready.jobId, true).status, "released");
  assert.ok(borrowed?.every((byte) => byte === 0));
  assert.ok(source.every((byte) => byte === 255));
  assert.equal(queue.approve(scope, ready.jobId, true).status, "not-ready");
  assert.equal(queue.approve(scope, second.jobId, true).status, "released");
  assert.equal(calls, 2);
});

for (const invalidation of ["cancel", "revoke", "reconnect", "disconnect"] as const) {
  test(`late source after ${invalidation} cannot replace a fresh retry`, async () => {
    let complete!: (bytes: Uint8Array) => void;
    const delayed = new Promise<Uint8Array>((resolve) => { complete = resolve; });
    const queue = createPrintQueue(noOutput);
    queue.update(context);
    const pending = queue.enqueue(scope, true, () => delayed);
    const [{ id }] = queue.getSnapshot().jobs;
    await Promise.resolve();
    if (invalidation === "cancel") queue.cancel(id);
    if (invalidation === "revoke") queue.update({ ...context, gates: { ...context.gates, organizationAllows: false } });
    if (invalidation === "reconnect") queue.update({ ...context, scope: { ...scope, connectionEpoch: 2 } });
    if (invalidation === "disconnect") queue.update(null);

    assert.equal((await pending).status, invalidation === "cancel" ? "cancelled" : "permission-lost");
    assert.deepEqual(queue.getSnapshot().jobs, []);
    const retryScope = { ...scope, connectionEpoch: invalidation === "reconnect" ? 2 : 1 };
    queue.update({ ...context, scope: retryScope });
    assert.equal((await queue.enqueue(retryScope, false, () => assert.fail("unexpected load"))).status, "consent-required");
    const retry = await queue.enqueue(retryScope, true, pdf);
    assert.equal(retry.status, "ready");
    assert.notEqual(retry.jobId, id);
    complete(pdf());
    await delayed;
    await Promise.resolve();
    assert.deepEqual(queue.getSnapshot().jobs.map((job) => job.id), [retry.jobId]);
    assert.equal(queue.approve(retryScope, id, true).status, "not-ready");
  });
}

test("missing, invalid, oversized and rejected source requests release their slots", async () => {
  const queue = createPrintQueue(noOutput);
  queue.update(context);
  assert.equal((await queue.enqueue(scope, true, () => undefined)).status, "missing-content");
  assert.equal((await queue.enqueue(scope, true, () => new Uint8Array())).status, "invalid-content");
  assert.equal((await queue.enqueue(scope, true, () => pdf().subarray(0, 12))).status, "invalid-content");
  assert.equal((await queue.enqueue(scope, true, () => new Uint8Array(MAX_PRINT_BYTES + 1))).status, "too-large");
  assert.equal((await queue.enqueue(scope, true, () => Promise.reject(new Error("synthetic")))).status, "load-failed");
  assert.deepEqual(queue.getSnapshot().jobs, []);
});

test("sink failure clears bytes, and permission loss drops ready work", async () => {
  let borrowed: Uint8Array | undefined;
  const queue = createPrintQueue((bytes) => {
    borrowed = bytes;
    throw new Error("synthetic sink failure");
  });
  queue.update(context);
  const first = await queue.enqueue(scope, true, pdf);
  assert.equal(first.status, "ready");
  if (first.status !== "ready") return;
  assert.equal(queue.approve(scope, first.jobId, true).status, "output-failed");
  assert.ok(borrowed?.every((byte) => byte === 0));
  const retry = await queue.enqueue(scope, true, pdf);
  assert.equal(retry.status, "ready");
  if (retry.status !== "ready") return;
  borrowed = undefined;
  queue.update(null);
  queue.update(context);
  assert.deepEqual(queue.getSnapshot().jobs, []);
  assert.equal(queue.approve(scope, retry.jobId, true).status, "not-ready");
  assert.equal(borrowed, undefined);
});

test("queue capacity is bounded, and a late rejection leaves the replacement intact", async () => {
  const queue = createPrintQueue(noOutput);
  queue.update(context);
  let fail!: (error: Error) => void;
  const delayed = new Promise<Uint8Array>((_, reject) => { fail = reject; });
  const pending = queue.enqueue(scope, true, () => delayed);
  const [{ id }] = queue.getSnapshot().jobs;
  const admitted = await Promise.all(Array.from({ length: 7 }, () => queue.enqueue(scope, true, pdf)));
  assert.ok(admitted.every((receipt) => receipt.status === "ready"));
  assert.equal((await queue.enqueue(scope, true, pdf)).status, "queue-full");
  queue.cancel(id);
  assert.equal((await pending).status, "cancelled");
  const replacement = await queue.enqueue(scope, true, pdf);
  assert.equal(replacement.status, "ready");
  fail(new Error("late failure"));
  await delayed.catch(() => undefined);
  await Promise.resolve();
  assert.equal(queue.getSnapshot().jobs.length, 8);
  assert.equal(queue.getSnapshot().jobs.at(-1)?.id, replacement.jobId);
});

test("reentrant permission loss clears the borrowed bytes before returning to the sink", async () => {
  let cleared = false;
  const queue: ReturnType<typeof createPrintQueue> = createPrintQueue((bytes) => {
    queue.update(null);
    cleared = bytes.every((byte) => byte === 0);
    return undefined;
  });
  queue.update(context);
  const ready = await queue.enqueue(scope, true, pdf);
  if (ready.status !== "ready") assert.fail("synthetic job did not become ready");
  assert.equal(queue.approve(scope, ready.jobId, true).status, "permission-lost");
  assert.equal(cleared, true);
  assert.deepEqual(queue.getSnapshot().jobs, []);
});
