import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
  inspectRole, withdrawRole, type RoleBinding, type RolePermission,
} from "../../management/roleWithdrawal/transport.ts";

const origin = "https://127.0.0.1:18443";
const path = "/synthetic/organization/roles";
const binding: RoleBinding = {
  organizationId: "synthetic-org", memberId: "synthetic-member", scopeRevision: "a".repeat(32),
};
const revision = "b".repeat(64);
const permission: RolePermission = "device.read";
const command = { ...binding, revision, permission };
const inspection = { ...binding, revision, permissions: ["device.read", "export"] };
const receipt = { ...binding, permission, generation: 4 };
const privateMarker = "synthetic-private-diagnostic";

function browser(t: TestContext, handler: typeof fetch, baseURI = origin + "/console/") {
  const fetchMock = t.mock.method(globalThis, "fetch", handler);
  const location = new URL("/console/", origin);
  const window = { location, origin, isSecureContext: true, fetch: fetchMock, get top() { return this; } };
  for (const [name, value] of Object.entries({ window, document: { baseURI } })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  return fetchMock;
}

function response(body: unknown, status = 200, type = "application/json", raw = false, url = origin + path) {
  const reply = new Response(raw ? String(body) : JSON.stringify(body), {
    status, headers: { "Content-Type": type, "Cache-Control": "no-store" },
  });
  Object.defineProperty(reply, "url", { value: url });
  return reply;
}

async function rejectsStatus(pending: Promise<unknown>, status: number) {
  await assert.rejects(pending, (error: unknown) => {
    assert.deepEqual(error, { status });
    assert.deepEqual(Reflect.ownKeys(error as object), ["status"]);
    return true;
  });
}

test("rejects a cancelled inspect before fetching", async t => {
  const fetchMock = browser(t, async () => response(inspection));
  const controller = new AbortController();
  controller.abort(new Error(privateMarker));
  await rejectsStatus(inspectRole(binding, controller.signal), 503);
  assert.equal(fetchMock.mock.callCount(), 0);
});

test("rejects malformed commands as 400 before fetch", async t => {
  const fetchMock = browser(t, async () => response(inspection));
  const { signal } = new AbortController();
  await rejectsStatus(inspectRole({ ...binding, scopeRevision: "" }, signal), 400);
  await rejectsStatus(withdrawRole({ ...command, revision: "" }, signal), 400);
  assert.equal(fetchMock.mock.callCount(), 0);
});

test("discards a late withdraw receipt after caller or timeout cancellation without retry", async t => {
  for (const source of ["caller", "timeout"] as const) {
    await t.test(source, async subtest => {
      const caller = new AbortController();
      const timeout = new AbortController();
      const timeoutMock = subtest.mock.method(AbortSignal, "timeout", (_delay: number) => timeout.signal);
      const reason = new Error(privateMarker);
      let abortEvents = 0;
      const fetchMock = browser(subtest, async (_input, options) => {
        options?.signal?.addEventListener("abort", () => { abortEvents++; }, { once: true });
        (source === "caller" ? caller : timeout).abort(reason);
        return response(receipt);
      });
      await rejectsStatus(withdrawRole(command, caller.signal), 503);
      assert.equal(fetchMock.mock.callCount(), 1);
      assert.deepEqual(timeoutMock.mock.calls.map(call => call.arguments), [[10_000]]);
      const forwarded = fetchMock.mock.calls[0]!.arguments[1]?.signal;
      assert.ok(forwarded instanceof AbortSignal);
      assert.notEqual(forwarded, caller.signal);
      assert.notEqual(forwarded, timeout.signal);
      assert.equal(forwarded.aborted, true);
      assert.equal(forwarded.reason, reason);
      assert.equal(abortEvents, 1);
    });
  }
});

test("normalizes fetch failures without exposing raw details or retrying withdrawal", async t => {
  const fetchMock = browser(t, async () => { throw new Error(privateMarker); });
  await rejectsStatus(withdrawRole(command, new AbortController().signal), 503);
  assert.equal(fetchMock.mock.callCount(), 1);
});
