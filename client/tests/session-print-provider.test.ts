import assert from "node:assert/strict";
import { test } from "node:test";
import { createSessionPrintProvider, type SessionPrintTransport } from "../src/lib/session-print-provider.ts";
import { createPrintQueue, type PrintContext } from "../src/lib/session-print.ts";

const controller: PrintContext = {
  syntheticPeers: true,
  scope: { sessionId: "provider-session", localPeerId: "controller", remotePeerId: "host", connectionEpoch: 1 },
  gates: {
    includedInBuild: true, enabled: true, organizationAllows: true, entitled: true,
    localSupportsPrint: true, remoteSupportsPrint: true,
  },
};
const scope = controller.scope;
const pdf = () => new TextEncoder().encode("%PDF-1.7\nprovider fixture\n%%EOF\n");
const noOutput = () => assert.fail("unexpected output");

test("releases only after explicit confirmation and destroys retained bytes", async () => {
  let transportCalls = 0;
  let outputs = 0;
  let retained: Uint8Array | undefined;
  let released: Uint8Array | undefined;
  const expected = pdf();
  const provider = createSessionPrintProvider(
    () => controller,
    async (request) => {
      transportCalls++;
      return { request, pdf: expected };
    },
    (bytes) => {
      outputs++;
      retained = bytes;
      released = bytes.slice();
      return undefined;
    },
  );
  const binding = provider.binding;
  assert.ok(binding.sink);
  const queue = createPrintQueue(binding.sink);
  queue.update(binding.context);
  assert.equal((await queue.enqueue(scope, false, binding.load)).status, "consent-required");
  assert.equal(transportCalls, 0);

  const ready = await queue.enqueue(scope, true, binding.load);
  assert.ok(ready.status === "ready");
  assert.equal(transportCalls, 1);
  assert.equal(outputs, 0);
  assert.equal(queue.getSnapshot().jobs[0].byteLength, expected.length);
  assert.equal(queue.approve(scope, ready.jobId, false).status, "approval-required");
  assert.equal(outputs, 0);
  assert.equal(queue.approve(scope, ready.jobId, true).status, "released");
  assert.equal(outputs, 1);
  assert.deepEqual(released, expected);
  assert.ok(retained?.every((byte) => byte === 0));
  assert.equal(queue.approve(scope, ready.jobId, true).status, "not-ready");
  assert.equal(outputs, 1);
});

test("revocation, change and transient grants invalidate ready work", async () => {
  for (const mode of ["revoke", "transient", "scope", "gate"] as const) {
    let authority: PrintContext | null = controller;
    let outputs = 0;
    const provider = createSessionPrintProvider(
      () => authority,
      async (request) => ({ request, pdf: pdf() }),
      () => {
        outputs++;
        return undefined;
      },
    );
    const binding = provider.binding;
    assert.ok(binding.sink);
    const queue = createPrintQueue(binding.sink);
    queue.update(binding.context);
    const first = await queue.enqueue(scope, true, binding.load);
    assert.ok(first.status === "ready", mode);

    if (mode === "revoke") {
      authority = null;
      assert.equal(provider.update(), null);
      assert.equal(binding.context, null);
    } else if (mode === "transient") {
      authority = null;
      assert.equal(provider.update(), null);
      authority = controller;
      assert.equal(provider.update(), controller);
      assert.equal(binding.context, controller);
    } else if (mode === "scope") {
      authority = { ...controller, scope: { ...scope, connectionEpoch: 2 } };
      assert.equal(provider.update()?.scope.connectionEpoch, 2);
    } else {
      authority = { ...controller, gates: { ...controller.gates, entitled: false } };
      assert.equal(provider.update(), null);
      authority = { ...controller };
      assert.equal(provider.update()?.scope.sessionId, scope.sessionId);
    }

    assert.equal(queue.approve(scope, first.jobId, true).status, "output-failed", mode);
    assert.equal(outputs, 0, mode);
    if (mode === "revoke") {
      queue.update(provider.update());
      assert.equal((await queue.enqueue(scope, true, binding.load)).status, "blocked", mode);
      authority = controller;
      assert.equal(provider.update(), controller, mode);
    }
    const nextScope = mode === "scope" ? { ...scope, connectionEpoch: 2 } : scope;
    queue.update(provider.update());
    const retry = await queue.enqueue(nextScope, true, binding.load);
    assert.ok(retry.status === "ready", mode);
    assert.equal(queue.approve(nextScope, retry.jobId, true).status, "released", mode);
    assert.equal(outputs, 1, mode);
  }
});

test("dispose aborts a pending transport request and rejects late bytes", async () => {
  const { promise, resolve } = Promise.withResolvers<Uint8Array>();
  let signal: AbortSignal | undefined;
  let outputs = 0;
  const provider = createSessionPrintProvider(
    () => controller,
    (_request, abortSignal) => {
      signal = abortSignal;
      return promise.then((bytes) => ({ request: { id: 1, scope }, pdf: bytes }));
    },
    () => {
      outputs++;
      return undefined;
    },
  );
  const binding = provider.binding;
  const sink = binding.sink;
  assert.ok(sink);
  const queue = createPrintQueue(sink);
  queue.update(binding.context);
  const pending = queue.enqueue(scope, true, binding.load);
  await Promise.resolve();
  assert.ok(signal);
  provider.dispose();
  assert.equal(signal.aborted, true);
  assert.equal(binding.context, null);
  assert.equal(binding.sink, undefined);
  assert.equal(provider.update(), null);
  assert.equal(binding.load({}), null);
  assert.throws(() => sink(pdf()), /permission lost/);
  queue.update(null);
  assert.equal((await pending).status, "permission-lost");
  resolve(pdf());
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(queue.getSnapshot().jobs, []);
  assert.equal(outputs, 0);
});

test("cancel discards late transport bytes while a retry succeeds", async () => {
  const first = Promise.withResolvers<Uint8Array>();
  let calls = 0;
  let outputs = 0;
  const transport: SessionPrintTransport = async (request) => {
    calls++;
    return calls === 1
      ? { request, pdf: await first.promise }
      : { request, pdf: pdf() };
  };
  const provider = createSessionPrintProvider(() => controller, transport, () => {
    outputs++;
    return undefined;
  });
  const binding = provider.binding;
  assert.ok(binding.sink);
  const queue = createPrintQueue(binding.sink);
  queue.update(binding.context);
  const stale = queue.enqueue(scope, true, binding.load);
  await Promise.resolve();
  const [{ id }] = queue.getSnapshot().jobs;
  assert.equal(queue.cancel(id).status, "cancelled");
  first.resolve(pdf());
  assert.equal((await stale).status, "cancelled");
  const fresh = await queue.enqueue(scope, true, binding.load);
  assert.ok(fresh.status === "ready");
  assert.equal(queue.approve(scope, fresh.jobId, true).status, "released");
  assert.equal(outputs, 1);
  assert.notEqual(fresh.jobId, id);
});

test("revocation aborts and discards an in-flight request before a fresh grant", async () => {
  let authority: PrintContext | null = controller;
  const first = Promise.withResolvers<Uint8Array>();
  let calls = 0;
  let signal: AbortSignal | undefined;
  let outputs = 0;
  const provider = createSessionPrintProvider(
    () => authority,
    async (request, abortSignal) => {
      calls++;
      if (calls === 1) {
        signal = abortSignal;
        return { request, pdf: await first.promise };
      }
      return { request, pdf: pdf() };
    },
    () => {
      outputs++;
      return undefined;
    },
  );
  const binding = provider.binding;
  assert.ok(binding.sink);
  const queue = createPrintQueue(binding.sink);
  queue.update(binding.context);
  const pending = queue.enqueue(scope, true, binding.load);
  await Promise.resolve();
  authority = null;
  provider.update();
  assert.equal(signal?.aborted, true);
  queue.update(binding.context);
  assert.equal((await pending).status, "permission-lost");
  authority = controller;
  provider.update();
  queue.update(binding.context);
  first.resolve(pdf());
  await Promise.resolve();
  const fresh = await queue.enqueue(scope, true, binding.load);
  assert.ok(fresh.status === "ready");
  assert.equal(queue.approve(scope, fresh.jobId, true).status, "released");
  assert.equal(outputs, 1);
});

test("synthetic-only authority, transport validation and subscribers fail closed", async () => {
  let authority: PrintContext | null = { ...controller, syntheticPeers: false } as PrintContext;
  let badRequest = true;
  const provider = createSessionPrintProvider(
    () => authority,
    async (request) => badRequest
      ? { request: { ...request, id: request.id + 1 }, pdf: pdf() }
      : { request, pdf: pdf() },
    noOutput,
  );
  const binding = provider.binding;
  assert.ok(binding.sink);
  const queue = createPrintQueue(binding.sink);
  queue.update(binding.context);
  assert.equal(binding.context, null);
  assert.equal((await queue.enqueue(scope, true, binding.load)).status, "blocked");
  authority = controller;
  provider.update();
  queue.update(binding.context);
  assert.equal((await queue.enqueue(scope, true, binding.load)).status, "missing-content");
  badRequest = false;
  const ready = await queue.enqueue(scope, true, binding.load);
  assert.ok(ready.status === "ready");

  const calls: string[] = [];
  provider.subscribe(() => {
    calls.push("throws");
    throw new Error("listener failure");
  });
  const stop = provider.subscribe(() => calls.push("observed"));
  authority = null;
  provider.update();
  assert.deepEqual(calls, ["throws", "observed"]);
  stop();
  provider.dispose();
  assert.deepEqual(calls, ["throws", "observed", "throws"]);
});

test("changes seen by guardedRead, load and sink invalidate and notify once", async () => {
  let authority: PrintContext | null = controller, notified = 0, calls = 0;
  const pending = Promise.withResolvers<Uint8Array>();
  const provider = createSessionPrintProvider(
    () => authority,
    async (request) => {
      calls++;
      return { request, pdf: await pending.promise };
    },
    noOutput,
  );
  const binding = provider.binding, sink = binding.sink;
  assert.ok(sink);
  const queue = createPrintQueue(sink); queue.update(binding.context);
  provider.subscribe(() => { notified++; queue.update(binding.context); });
  const job = queue.enqueue(scope, true, binding.load); await Promise.resolve();
  authority = null; pending.resolve(pdf());
  assert.equal((await job).status, "permission-lost");
  assert.equal(notified, 1);
  assert.equal(provider.update(), null); assert.equal(notified, 1);
  authority = controller;
  assert.equal(provider.update(), controller);
  assert.equal(notified, 2);
  authority = { ...controller, scope: { ...scope, connectionEpoch: 2 } };
  assert.equal(binding.load({}), null);
  assert.equal(calls, 1);
  assert.equal(notified, 3);
  assert.equal(provider.update()?.scope.connectionEpoch, 2); assert.equal(notified, 3);
  authority = controller; assert.throws(() => sink(pdf()), /permission lost/);
  assert.equal(notified, 4);
  assert.equal(provider.update()?.scope.connectionEpoch, 1); assert.equal(notified, 4);
});

test("context getter observes revocation without a prior update and notifies once", () => {
  let authority: PrintContext | null = controller;
  let notified = 0;
  const provider = createSessionPrintProvider(
    () => authority,
    async (request) => ({ request, pdf: pdf() }),
    noOutput,
  );
  provider.subscribe(() => { notified++; });
  authority = null;
  assert.equal(provider.binding.context, null);
  assert.equal(notified, 1);
});
