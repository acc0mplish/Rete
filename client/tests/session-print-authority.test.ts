import assert from "node:assert/strict";
import { test } from "node:test";
import { createPrintQueue, type PrintContext, type PrintGates } from "../src/lib/session-print.ts";
const base = {
  syntheticPeers: true as const,
  scope: { sessionId: "authority-session", localPeerId: "controller", remotePeerId: "host", connectionEpoch: 3 },
  gates: {
    includedInBuild: true, enabled: true, organizationAllows: true, entitled: true,
    localSupportsPrint: true, remoteSupportsPrint: true,
  },
} satisfies PrintContext;
const { scope } = base;
const pdf = () => new TextEncoder().encode("%PDF-1.7\nauthority fixture\n%%EOF\n");
const noOutput = () => assert.fail("unexpected output");
const noLoad = () => assert.fail("unexpected load");
test("same-scope renewal preserves jobs only with uninterrupted entitlement", async () => {
  for (const mode of ["same", "renew", "revoked", "reactive", "withdraw", "replace", "throw"]) {
    let outputs = 0, armed = false;
    const queue = createPrintQueue(() => { outputs++; return undefined; });
    const a = { ...base, gates: { ...base.gates, entitled: true }, scope: { ...scope, get sessionId() {
      if (armed && mode === "replace") queue.update(base);
      if (armed && mode === "throw") throw new Error("incumbent unavailable");
      return scope.sessionId;
    } } };
    const b = { ...base, gates: { ...base.gates }, scope: { ...scope, get sessionId() {
      if (mode === "reactive") a.gates.entitled = false;
      if (mode === "withdraw") queue.update(null);
      return scope.sessionId;
    } } };
    queue.update(a);
    assert.equal((await queue.enqueue(scope, true, pdf)).status, "ready");
    const source = Promise.withResolvers<Uint8Array>();
    const pending = queue.enqueue(scope, true, () => source.promise);
    await Promise.resolve();
    const jobs = queue.getSnapshot().jobs;
    armed = true;
    a.gates.entitled = mode !== "revoked";
    queue.update(mode === "same" ? a : b);
    source.resolve(pdf());
    const keep = mode === "same" || mode === "renew";
    assert.equal((await pending).status, keep ? "ready" : "permission-lost", mode);
    assert.equal(queue.getSnapshot().available, mode !== "withdraw" && mode !== "replace", mode);
    queue.update(base);
    for (const { id } of jobs) assert.equal(queue.approve(scope, id, true).status, keep ? "released" : "not-ready", mode);
    assert.equal(outputs, keep ? 2 : 0, mode);
  }
});

test("denial observes revoked entitlement before access can be restored", async () => {
  for (const action of ["approve", "enqueue", "cancel"]) {
    const mutable = { ...base, gates: { ...base.gates, entitled: true } };
    const queue = createPrintQueue(noOutput);
    queue.update(mutable);
    const ready = await queue.enqueue(scope, true, pdf);
    assert.ok(ready.status === "ready");
    mutable.gates.entitled = false;
    if (action === "approve") assert.equal(queue.approve(scope, ready.jobId, false).status, "approval-required");
    if (action === "enqueue") assert.equal((await queue.enqueue(scope, false, noLoad)).status, "consent-required");
    if (action === "cancel") queue.cancel(ready.jobId + 1);
    mutable.gates.entitled = true;
    assert.equal(queue.approve(scope, ready.jobId, true).status, "not-ready", action);
    assert.deepEqual(queue.getSnapshot().jobs, []);
  }
});

test("entitlement is an independent explicit gate and every gate fails closed when missing", async () => {
  const queue = createPrintQueue(noOutput);
  queue.update(base);
  queue.update({ syntheticPeers: true, scope } as PrintContext);
  assert.equal(queue.getSnapshot().available, false);
  assert.equal((await queue.enqueue(scope, true, noLoad)).status, "blocked");
  for (const key of Object.keys(base.gates) as (keyof PrintGates)[]) {
    for (const value of [false, undefined, 1, null] as unknown[]) {
      queue.update({ ...base, gates: { ...base.gates, [key]: value } } as unknown as PrintContext);
      assert.equal(queue.getSnapshot().available, false, `${key}=${String(value)}`);
      assert.equal((await queue.enqueue(scope, true, noLoad)).status, "blocked", `${key}=${String(value)}`);
    }
    const missing = { ...base.gates } as Record<string, unknown>;
    delete missing[key];
    queue.update({ ...base, gates: missing } as unknown as PrintContext);
    assert.equal((await queue.enqueue(scope, true, noLoad)).status, "blocked", `${key} missing`);
  }
  queue.update(base);
  assert.equal((await queue.enqueue(scope, false, noLoad)).status, "consent-required");
});

test("load and pending recheck entitlement, purge pending work and ignore a late source", async () => {
  const mutable = { ...base, gates: { ...base.gates, entitled: true } };
  const outputs: Uint8Array[] = [];
  const queue = createPrintQueue(bytes => { outputs.push(bytes); return undefined; });
  queue.update(mutable);
  mutable.gates.entitled = false;
  assert.equal((await queue.enqueue(scope, true, noLoad)).status, "blocked");
  mutable.gates.entitled = true;
  const deferred = Promise.withResolvers<Uint8Array>();
  const pending = queue.enqueue(scope, true, () => deferred.promise);
  const [{ id }] = queue.getSnapshot().jobs;
  await Promise.resolve();
  mutable.gates.entitled = false;
  deferred.resolve(pdf());
  assert.equal((await pending).status, "permission-lost");
  assert.deepEqual(queue.getSnapshot().jobs, []);
  mutable.gates.entitled = true;
  queue.update(mutable);
  assert.equal((await queue.enqueue(scope, false, noLoad)).status, "consent-required");
  const retry = await queue.enqueue(scope, true, pdf);
  assert.ok(retry.status === "ready");
  assert.notEqual(retry.jobId, id);
  assert.equal(queue.approve(scope, id, true).status, "not-ready");
  assert.equal(queue.approve(scope, retry.jobId, true).status, "released");
  assert.equal(outputs.length, 1);
  assert.ok(outputs[0].every(byte => byte === 0));
});

test("confirmation and release recheck entitlement and discard old approval and bytes", async () => {
  const mutable = { ...base, gates: { ...base.gates, entitled: true } };
  let calls = 0;
  const queue = createPrintQueue(() => { calls++; return undefined; });
  queue.update(mutable);
  const ready = await queue.enqueue(scope, true, pdf);
  assert.ok(ready.status === "ready");
  assert.equal(queue.approve(scope, ready.jobId, false).status, "approval-required");
  mutable.gates.entitled = false;
  assert.equal(queue.approve(scope, ready.jobId, true).status, "blocked");
  assert.equal(calls, 0);
  mutable.gates.entitled = true;
  queue.update(mutable);
  const fresh = await queue.enqueue(scope, true, pdf);
  assert.ok(fresh.status === "ready");
  assert.equal(queue.approve(scope, ready.jobId, true).status, "not-ready");
});

for (const fault of ["withdraw", "entitlement", "proxy", "getter", "sink"] as const) {
  test(`release cleans up after ${fault} and permits a fresh job`, async () => {
    let borrowed: Uint8Array | undefined;
    let cleared = false;
    const { proxy, revoke } = Proxy.revocable(scope, {
      get(target, key) {
        if (borrowed && fault === "getter") {
          cleared = borrowed.every(byte => byte === 0);
          throw new Error("scope unavailable");
        }
        return Reflect.get(target, key);
      },
    });
    const queue: ReturnType<typeof createPrintQueue> = createPrintQueue(bytes => {
      if (borrowed) return undefined;
      borrowed = bytes;
      if (fault === "withdraw" || fault === "entitlement") {
        queue.update(fault === "withdraw" ? null : { ...base, gates: { ...base.gates, entitled: false } });
        cleared = bytes.every(byte => byte === 0);
        queue.update(base);
        bytes[0] = 1;
      } else if (fault === "proxy") revoke();
      else if (fault === "sink") throw new Error("output failed");
      return undefined;
    });
    queue.update(base);
    const first = await queue.enqueue(scope, true, pdf);
    if (first.status !== "ready") assert.fail("expected ready job");
    assert.equal(queue.approve(proxy, first.jobId, true).status, fault === "sink" ? "output-failed" : "permission-lost");
    if (fault !== "proxy" && fault !== "sink") assert.ok(cleared);
    assert.ok(borrowed?.every(byte => byte === 0));
    assert.deepEqual(queue.getSnapshot().jobs, []);
    assert.equal(queue.approve(scope, first.jobId, true).status, "not-ready");
    assert.equal((await queue.enqueue(scope, false, noLoad)).status, "consent-required");
    const retry = await queue.enqueue(scope, true, pdf);
    if (retry.status !== "ready") assert.fail("expected fresh job");
    assert.equal(queue.approve(scope, retry.jobId, true).status, "released");
  });
}

test("only own canonical entitlement survives staging and review", async () => {
  const { entitled, ...rest } = base.gates;
  const invalid = [
    Object.assign(Object.create({ entitled }), rest),
    Object.assign(Object.create({ entitlementState: "expired" }), base.gates),
    { ...base.gates, entitlementState: "expired" }, { ...base.gates, unknownEntitlement: true },
    { ...base.gates, entitled: false, entitlementGranted: true }, { ...rest, entitlement: "valid" },
    { ...rest, get entitled() { return true; } },
  ];
  for (const gates of invalid) {
    const queue = createPrintQueue(noOutput);
    queue.update(base);
    const pending = Promise.withResolvers<Uint8Array>();
    const staged = queue.enqueue(scope, true, () => pending.promise);
    await Promise.resolve();
    queue.update({ ...base, gates });
    pending.resolve(pdf());
    assert.equal((await staged).status, "permission-lost");
    assert.equal((await queue.enqueue(scope, true, noLoad)).status, "blocked");
    queue.update(base);
    const ready = await queue.enqueue(scope, true, pdf);
    assert.ok(ready.status === "ready");
    assert.equal(queue.approve(scope, ready.jobId, false).status, "approval-required");
    queue.update({ ...base, gates });
    assert.equal(queue.approve(scope, ready.jobId, true).status, "blocked");
    assert.deepEqual(queue.getSnapshot().jobs, []);
  }
});
