import assert from "node:assert/strict";
import { test } from "node:test";
import { createPrintResponder, PRINT_EXCHANGE_TIMEOUT_MS, type PrintRequest } from "../src/lib/print-exchange.ts";
import { createPrintHandoff } from "../src/lib/print-handoff.ts";
import { createPrintQueue, MAX_PRINT_BYTES, type PrintContext } from "../src/lib/session-print.ts";

const controller: PrintContext = {
  syntheticPeers: true,
  scope: { sessionId: "fixture", localPeerId: "controller", remotePeerId: "host", connectionEpoch: 1 },
  gates: {
    includedInBuild: true, enabled: true, organizationAllows: true, entitled: true,
    localSupportsPrint: true, remoteSupportsPrint: true,
  },
};
const host: PrintContext = {
  ...controller, scope: { ...controller.scope, localPeerId: "host", remotePeerId: "controller" },
};
const pdf = () => new TextEncoder().encode("%PDF-1.7\nfixture\n%%EOF\n");

test("host enforces consent, peer identity, epoch, policy and one response per request", async () => {
  let authority = host;
  let calls = 0;
  const responder = createPrintResponder(() => authority, async () => {
    calls++; return pdf();
  });
  const request = { id: 1, scope: controller.scope };
  assert.equal(await responder.respond(request, false), null);
  assert.equal(await responder.respond({ ...request, scope: host.scope }, true), null);
  assert.equal(await responder.respond({
    id: 2, scope: { ...request.scope, connectionEpoch: 2 },
  }, true), null);
  authority = { ...host, gates: { ...host.gates, organizationAllows: false } };
  assert.equal(await responder.respond({ ...request, id: 3 }, true), null);
  authority = host;
  assert.equal(calls, 0);
  assert.deepEqual(await responder.respond(request, true), { request, pdf: pdf() });
  assert.equal(await responder.respond(request, true), null);
  assert.equal(calls, 1);
});

test("host discards rendering after transient withdrawal and bounds simultaneous work", async () => {
  const { promise, resolve } = Promise.withResolvers<Uint8Array>();
  const responder = createPrintResponder(() => host, () => promise);
  const pending = responder.respond({ id: 1, scope: controller.scope }, true);
  assert.equal(await responder.respond({ id: 2, scope: controller.scope }, true), null);
  responder.invalidate();
  resolve(pdf());
  assert.equal(await pending, null);
});

test("controller rejects mismatched, oversized and superseded responses", async () => {
  let reply: (request: PrintRequest) => Uint8Array = pdf;
  let offset = 1;
  const handoff = createPrintHandoff(() => controller, async request => ({
    request: { ...request, id: request.id + offset }, pdf: reply(request),
  }), () => assert.fail("unexpected output"));
  const queue = createPrintQueue(handoff.sink);
  queue.update(controller);
  const load = () => queue.enqueue(controller.scope, true, handoff.load);
  assert.equal((await load()).status, "missing-content");
  offset = 0;
  reply = () => new Uint8Array(MAX_PRINT_BYTES + 1);
  assert.equal((await load()).status, "missing-content");
  reply = pdf;
  const [pending, retry] = [load(), load()];
  assert.equal((await pending).status, "missing-content");
  assert.equal((await retry).status, "ready");
  assert.equal(queue.getSnapshot().jobs[0].byteLength, pdf().length);
});

test("queue cancels late responses and release rechecks adapter authority", async () => {
  let authority = controller;
  const { promise, resolve } = Promise.withResolvers<Uint8Array>();
  const handoff = createPrintHandoff(() => authority, async request => ({
    request, pdf: await promise,
  }), () => assert.fail("unexpected output"));
  const queue = createPrintQueue(handoff.sink);
  queue.update(controller);
  const pending = queue.enqueue(controller.scope, true, handoff.load);
  const [job] = queue.getSnapshot().jobs;
  await Promise.resolve();
  assert.equal(queue.cancel(job.id).status, "cancelled");
  resolve(pdf());
  assert.equal((await pending).status, "cancelled");
  const ready = await queue.enqueue(controller.scope, true, handoff.load);
  assert.ok(ready.status === "ready");
  authority = { ...controller, scope: { ...controller.scope, connectionEpoch: 2 } };
  assert.equal(queue.approve(controller.scope, ready.jobId, true).status, "output-failed");
  assert.deepEqual(queue.getSnapshot().jobs, []);
});

test("a stalled bridge times out and its late completion cannot authorize release", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { promise, resolve } = Promise.withResolvers<null>();
  let signal: AbortSignal | undefined;
  const handoff = createPrintHandoff(() => controller, (_request, abortSignal) => {
    signal = abortSignal;
    return promise;
  }, () => assert.fail("unexpected output"));
  const queue = createPrintQueue(handoff.sink);
  queue.update(controller);
  const pending = queue.enqueue(controller.scope, true, handoff.load);
  await Promise.resolve();
  t.mock.timers.tick(PRINT_EXCHANGE_TIMEOUT_MS);
  assert.equal((await pending).status, "missing-content");
  assert.equal(signal?.aborted, true);
  resolve(null);
  assert.throws(() => handoff.sink(pdf()), /permission lost/);
});

test("unauthorized or malformed high IDs cannot advance the responder", async () => {
  let renders = 0;
  const hostPrint = createPrintResponder(() => host, async () => { renders++; return pdf(); });
  const id = Number.MAX_SAFE_INTEGER;
  const scope = controller.scope;
  for (const bad of [
    null, {}, { id, scope: null }, { id, scope, extra: true },
    { id, scope: { ...scope, localPeerId: "intruder" } },
    { id, scope: { ...scope, connectionEpoch: 42 } },
    { id, scope: { ...scope, sessionId: "other" } },
    { id, get scope() { throw new Error("malformed"); } },
  ]) assert.equal(await hostPrint.respond(bad as PrintRequest, true), null);
  assert.equal(renders, 0);
  assert.ok(await hostPrint.respond({ id: 1, scope }, true));
  assert.equal(renders, 1);
});

test("revoked ready A cannot consume B even with identical bytes and scope", async () => {
  for (const identical of [true, false]) {
    const released: Uint8Array[] = [];
    const next = pdf();
    const handoff = createPrintHandoff(() => controller, async request => ({
      request, pdf: next,
    }), bytes => { released.push(bytes.slice()); return undefined; });
    const queue = createPrintQueue(handoff.sink);
    queue.update(controller);
    const first = await queue.enqueue(controller.scope, true, handoff.load);
    assert.ok(first.status === "ready");
    handoff.invalidate();
    if (!identical) next[9] = 65;
    const second = await queue.enqueue(controller.scope, true, handoff.load);
    assert.ok(second.status === "ready");
    const expected = next.slice();
    next.fill(0);
    assert.equal(queue.approve(controller.scope, first.jobId, true).status, "output-failed");
    assert.equal(released.length, 0);
    assert.equal(queue.approve(controller.scope, second.jobId, true).status, "released");
    assert.deepEqual(released, [expected]);
  }
});

test("only the current owner can release exact bytes once during approval", async () => {
  let outputs = 0;
  const owner = () => createPrintHandoff(() => controller, async request => ({
    request, pdf: pdf(),
  }), () => { outputs++; return undefined; });
  const b = owner(), old = createPrintQueue(b.sink);
  old.update(controller);
  const first = await old.enqueue(controller.scope, true, owner().load);
  assert.ok(first.status === "ready");
  const queue = createPrintQueue((bytes, token) => {
    assert.ok(token);
    assert.throws(() => b.sink(bytes), /mismatch/);
    assert.throws(() => b.sink(bytes, {}), /mismatch/);
    const altered = bytes.slice();
    altered[9] ^= 1;
    assert.throws(() => b.sink(altered, token), /mismatch/);
    b.sink(bytes, token);
    assert.throws(() => b.sink(bytes, token), /permission lost/);
    return undefined;
  });
  queue.update(controller);
  const second = await queue.enqueue(controller.scope, true, b.load);
  assert.ok(second.status === "ready");
  assert.equal(old.approve(controller.scope, first.jobId, true).status, "output-failed");
  assert.equal(outputs, 0);
  assert.equal(queue.approve(controller.scope, second.jobId, true).status, "released");
  assert.equal(outputs, 1);
});

test("full 8 MiB PDF is reviewed and released unchanged", async () => {
  const source = new Uint8Array(MAX_PRINT_BYTES);
  source.set(pdf().subarray(0, 9));
  source.set(pdf().slice(-7), source.length - 7);
  const handoff = createPrintHandoff(() => controller, async request => ({ request, pdf: source }), bytes => {
    assert.deepEqual(bytes, source);
    return undefined;
  });
  const queue = createPrintQueue(handoff.sink);
  queue.update(controller);
  const ready = await queue.enqueue(controller.scope, true, async token => {
    const review = await handoff.load(token);
    assert.deepEqual(review, source);
    assert.throws(() => handoff.sink(source, token), /mismatch/);
    return review;
  });
  assert.ok(ready.status === "ready");
  assert.equal(queue.getSnapshot().jobs[0].byteLength, MAX_PRINT_BYTES);
  assert.equal(queue.approve(controller.scope, ready.jobId, true).status, "released");
});
