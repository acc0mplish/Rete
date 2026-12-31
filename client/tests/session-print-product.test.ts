import assert from "node:assert/strict";
import test from "node:test";
import { createSessionPrintToolProvider } from "../src/lib/session-print-product.ts";
import { createPrintQueue, type PrintContext, type PrintSink } from "../src/lib/session-print.ts";
import type { PrintBridge } from "../src/lib/print-exchange.ts";

const controller: PrintContext = {
  syntheticPeers: true,
  scope: { sessionId: "session", localPeerId: "controller", remotePeerId: "host", connectionEpoch: 1 },
  gates: {
    includedInBuild: true, enabled: true, organizationAllows: true, entitled: true,
    localSupportsPrint: true, remoteSupportsPrint: true,
  },
};
const scope = controller.scope;
const pdf = () => new TextEncoder().encode("%PDF-1.7\nproduct print fixture\n%%EOF\n");

function makeSession() {
  const listeners = new Set<() => void>();
  return {
    id: "session",
    kind: "desktop",
    state: "live",
    mode: "desktop",
    viewOnly: false,
    viewOnlyPending: false,
    viewOnlyLocked: false,
    closedReason: null,
    qualityConnection: 3,
    transportEpoch: 2,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit() {
      for (const listener of [...listeners]) listener();
    },
    listenerCount: () => listeners.size,
  };
}

function fixture(options: {
  context?: PrintContext | null;
  transport?: ((request: Parameters<PrintBridge>[0], signal: AbortSignal) => ReturnType<PrintBridge>) | null;
  output?: PrintSink | null;
  missing?: Partial<Record<"authority" | "transport" | "output", boolean>>;
} = {}) {
  let context: PrintContext | null = options.context === undefined ? null : options.context;
  let outputs = 0;
  let retained: Uint8Array | undefined;
  let released: Uint8Array | undefined;
  let transportCalls = 0;
  let lastTransportSignal: AbortSignal | undefined;
  const transport: PrintBridge = options.transport ?? (async (request, signal) => {
    transportCalls++;
    lastTransportSignal = signal;
    return { request, pdf: pdf() };
  });
  const sink: PrintSink = options.output ?? ((bytes) => {
    outputs++;
    retained = bytes;
    released = bytes.slice();
    return undefined;
  });
  const host = {
    ...(options.missing?.authority ? {} : { authority: () => context }),
    ...(options.missing?.transport ? {} : { transport: options.transport === null ? null : transport }),
    ...(options.missing?.output ? {} : { output: options.output === null ? null : sink }),
  };
  const session = makeSession();
  const provider = createSessionPrintToolProvider({ session, host });
  let notifications = 0;
  const off = provider.subscribe(() => { notifications++; });
  return {
    provider, session, off,
    get context() { return context; },
    setContext(next: PrintContext | null) { context = next; },
    get transportCalls() { return transportCalls; },
    get outputs() { return outputs; },
    get retained() { return retained; },
    get released() { return released; },
    get signal() { return lastTransportSignal; },
    get notifications() { return notifications; },
    transport,
    sink,
  };
}

test("no approved print context or missing host pieces stays unavailable without claiming output", async () => {
  const empty = fixture();
  assert.equal(empty.provider.getSnapshot()?.print, undefined);
  assert.equal(empty.transportCalls, 0);
  assert.equal(empty.outputs, 0);
  empty.provider.dispose();
  empty.off();

  for (const options of [
    { context: controller, missing: { authority: true } },
    { context: controller, missing: { transport: true } },
    { context: controller, missing: { output: true } },
    { context: controller, transport: null },
    { context: controller, output: null },
    { context: { ...controller, scope: { ...scope, sessionId: "other" } } },
    { context: { ...controller, gates: { ...controller.gates, entitled: false } } },
  ]) {
    const f = fixture(options);
    assert.equal(f.provider.getSnapshot()?.print, undefined);
    f.provider.dispose();
    f.off();
  }
});

test("host context exposes the binding and releases a copy only after review and confirmation", async () => {
  const f = fixture({ context: controller });
  const snapshot = f.provider.getSnapshot();
  assert.ok(snapshot?.print);
  const binding = snapshot.print;
  assert.equal(binding.context?.scope.sessionId, scope.sessionId);
  assert.ok(binding.sink);
  const queue = createPrintQueue(binding.sink);
  queue.update(binding.context);
  assert.equal((await queue.enqueue(scope, false, binding.load)).status, "consent-required");
  assert.equal(f.transportCalls, 0);
  const ready = await queue.enqueue(scope, true, binding.load);
  assert.equal(ready.status, "ready");
  assert.equal(f.transportCalls, 1);
  assert.equal(f.outputs, 0);
  assert.equal(queue.getSnapshot().jobs[0]!.byteLength, pdf().length);
  assert.equal(queue.approve(scope, ready.jobId, false).status, "approval-required");
  assert.equal(f.outputs, 0);
  assert.equal(queue.approve(scope, ready.jobId, true).status, "released");
  assert.equal(f.outputs, 1);
  assert.ok(f.retained?.every((byte) => byte === 0));
  assert.deepEqual(f.released, pdf());
  f.provider.dispose();
  f.off();
});

test("cancel aborts ready work, ignores late bytes and allows a fresh retry", async () => {
  const first = Promise.withResolvers<Uint8Array>();
  let calls = 0;
  const transport: PrintBridge = async (request, signal) => {
    calls++;
    if (calls === 1) return { request, pdf: await first.promise };
    return { request, pdf: pdf() };
  };
  const f = fixture({ context: controller, transport });
  const binding = f.provider.getSnapshot()!.print!;
  assert.ok(binding.sink);
  const queue = createPrintQueue(binding.sink);
  queue.update(binding.context);
  const stale = queue.enqueue(scope, true, binding.load);
  await Promise.resolve();
  const [job] = queue.getSnapshot().jobs;
  assert.ok(job);
  assert.equal(queue.cancel(job.id).status, "cancelled");
  first.resolve(pdf());
  assert.equal((await stale).status, "cancelled");
  assert.equal(f.outputs, 0);
  const fresh = await queue.enqueue(scope, true, binding.load);
  assert.equal(fresh.status, "ready");
  assert.equal(queue.approve(scope, fresh.jobId, true).status, "released");
  assert.equal(f.outputs, 1);
  f.provider.dispose();
  f.off();
});

test("authority revocation and session disconnect clear the slot and invalidate pending jobs", async () => {
  const pending = Promise.withResolvers<Uint8Array>();
  let calls = 0;
  let signal: AbortSignal | undefined;
  const transport: PrintBridge = async (request, abortSignal) => {
    calls++;
    if (calls === 1) {
      signal = abortSignal;
      return { request, pdf: await pending.promise };
    }
    return { request, pdf: pdf() };
  };
  const f = fixture({ context: controller, transport });
  const binding = f.provider.getSnapshot()!.print!;
  assert.ok(binding.sink);
  const queue = createPrintQueue(binding.sink);
  queue.update(binding.context);
  const pendingJob = queue.enqueue(scope, true, binding.load);
  await Promise.resolve();
  assert.ok(signal);
  f.setContext(null);
  f.session.emit();
  assert.equal(f.provider.getSnapshot()?.print, undefined);
  assert.equal(signal.aborted, true);
  queue.update(binding.context);
  assert.equal((await pendingJob).status, "permission-lost");
  assert.equal(f.outputs, 0);

  f.setContext(controller);
  f.session.emit();
  assert.ok(f.provider.getSnapshot()?.print);
  pending.resolve(pdf());
  await Promise.resolve();
  queue.update(binding.context);
  const retry = await queue.enqueue(scope, true, binding.load);
  assert.equal(retry.status, "ready");
  assert.equal(queue.approve(scope, retry.jobId, true).status, "released");
  assert.equal(f.outputs, 1);

  f.setContext(null);
  f.session.state = "reconnecting";
  f.session.emit();
  assert.equal(f.provider.getSnapshot(), null);
  f.provider.dispose();
  f.off();
  assert.equal(f.session.listenerCount(), 0);
});

test("gate revocation and host configuration failures fail closed", async () => {
  const f = fixture({ context: controller });
  const binding = f.provider.getSnapshot()!.print!;
  assert.ok(binding.sink);
  const queue = createPrintQueue(binding.sink);
  queue.update(binding.context);
  const ready = await queue.enqueue(scope, true, binding.load);
  assert.equal(ready.status, "ready");
  f.setContext({ ...controller, gates: { ...controller.gates, organizationAllows: false } });
  f.session.emit();
  assert.equal(f.provider.getSnapshot()?.print, undefined);
  assert.equal(queue.approve(scope, ready.jobId, true).status, "output-failed");
  assert.equal(f.outputs, 0);
  f.provider.dispose();
  f.off();

  let throwingContext = true;
  const throwing = createSessionPrintToolProvider({
    session: makeSession(),
    host: {
      authority: () => { if (throwingContext) throw new Error("authority unavailable"); return controller; },
      transport: async (request) => ({ request, pdf: pdf() }),
      output: () => undefined,
    },
  });
  assert.equal(throwing.getSnapshot()?.print, undefined);
  throwingContext = false;
  assert.ok(throwing.getSnapshot()?.print);
  throwing.dispose();
});

test("dispose aborts in-flight transport work and clears retained bytes", async () => {
  const pending = Promise.withResolvers<Uint8Array>();
  let signal: AbortSignal | undefined;
  const f = fixture({
    context: controller,
    transport: (request, abortSignal) => {
      signal = abortSignal;
      return pending.promise.then((bytes) => ({ request, pdf: bytes }));
    },
  });
  const binding = f.provider.getSnapshot()!.print!;
  const sink = binding.sink;
  assert.ok(sink);
  const queue = createPrintQueue(sink);
  queue.update(binding.context);
  const job = queue.enqueue(scope, true, binding.load);
  await Promise.resolve();
  assert.ok(signal);
  f.provider.dispose();
  assert.equal(signal.aborted, true);
  assert.equal(f.provider.getSnapshot(), null);
  assert.equal(binding.context, null);
  assert.equal(binding.sink, undefined);
  queue.update(null);
  assert.equal((await job).status, "permission-lost");
  pending.resolve(pdf());
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(f.outputs, 0);
  f.off();
});

test("print context scope changes publish a new snapshot to subscribers", () => {
  const f = fixture({ context: controller });
  const first = f.provider.getSnapshot();
  assert.ok(first?.print);
  let changes = 0;
  const off = f.provider.subscribe(() => { changes++; });
  f.setContext({ ...controller, scope: { ...scope, connectionEpoch: 2 } });
  f.session.emit();
  const second = f.provider.getSnapshot();
  assert.ok(second?.print);
  assert.notEqual(second, first);
  assert.ok(changes > 0);
  off();
  f.provider.dispose();
  f.off();
});

test("print provider reports only the exact session scope and ignores malformed contexts", async () => {
  const f = fixture({ context: { ...controller, scope: { ...scope, sessionId: "other" } } });
  assert.equal(f.provider.getSnapshot()?.print, undefined);
  f.setContext(controller);
  f.session.emit();
  assert.ok(f.provider.getSnapshot()?.print);
  f.setContext({ ...controller, syntheticPeers: false } as PrintContext);
  f.session.emit();
  assert.equal(f.provider.getSnapshot()?.print, undefined);
  f.provider.dispose();
  f.off();
});
