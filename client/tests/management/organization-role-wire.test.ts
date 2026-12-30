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

test("uses canonical same-origin POSTs and returns operation-specific data", async t => {
  const replies = [response(inspection), response(receipt)];
  const calls: Array<[RequestInfo | URL, RequestInit | undefined]> = [];
  browser(t, async (input, options) => {
    calls.push([input, options]);
    return replies[calls.length - 1]!;
  });

  const inspectSignal = new AbortController().signal;
  const withdrawSignal = new AbortController().signal;
  const unordered = { memberId: binding.memberId, scopeRevision: binding.scopeRevision,
    organizationId: binding.organizationId };
  assert.deepEqual(await inspectRole(unordered, inspectSignal), inspection);
  assert.equal(calls.length, 1);
  const result = await withdrawRole({ permission, revision, ...unordered }, withdrawSignal);
  assert.deepEqual(result, receipt);

  assert.equal(calls.length, 2);
  for (const [index, action, body, signal] of [
    [0, "inspect", binding, inspectSignal],
    [1, "withdraw", command, withdrawSignal],
  ] as const) {
    const [input, options] = calls[index]!;
    assert.equal(input, path);
    assert.ok(options);
    const { headers, signal: forwarded, ...request } = options;
    assert.deepEqual(request, {
      method: "POST", credentials: "same-origin", mode: "cors", redirect: "error",
      cache: "no-store", body: JSON.stringify(body),
    });
    assert.ok(forwarded instanceof AbortSignal);
    assert.notEqual(forwarded, signal);
    assert.equal(forwarded.aborted, false);
    assert.deepEqual(Object.fromEntries(new Headers(headers)), {
      accept: "application/json", "content-type": "application/json", "x-rete-role-action": action,
    });
  }
});

test("denies a cross-origin document base before fetch", async t => {
  const fetchMock = browser(t, async () => response(inspection), "https://foreign.invalid/console/");
  await rejectsStatus(inspectRole(binding, new AbortController().signal), 503);
  assert.equal(fetchMock.mock.callCount(), 0);
});

test("rejects a valid receipt from a different origin after one fetch", async t => {
  const reply = response(receipt, 200, "application/json", false, "https://foreign.invalid" + path);
  const fetchMock = browser(t, async () => reply);
  await rejectsStatus(withdrawRole(command, new AbortController().signal), 503);
  assert.equal(fetchMock.mock.callCount(), 1);
});

test("rejects malformed and unrelated inspection responses", async t => {
  const samples = [
    ["invalid JSON", response("{", 200, "application/json", true)],
    ["wrong MIME type", response(inspection, 200, "text/plain")],
    ["withdrawal shape", response(receipt)],
    ["missing permissions", response({ ...inspection, permissions: undefined })],
    ["duplicate permissions", response({ ...inspection, permissions: ["export", "export"] })],
    ["unrelated permission", response({ ...inspection, permissions: ["export", "device.write"] })],
    ["short role revision", response({ ...inspection, revision: revision.slice(1) })],
    ["uppercase role revision", response({ ...inspection, revision: revision.toUpperCase() })],
    ["extra private field", response({ ...inspection, diagnostic: privateMarker })],
  ] as const;
  for (const [label, reply] of samples) {
    await t.test(label, async subtest => {
      const fetchMock = browser(subtest, async () => reply);
      await rejectsStatus(inspectRole(binding, new AbortController().signal), 503);
      assert.equal(fetchMock.mock.callCount(), 1);
    });
  }
});

test("rejects stale organization, member and login bindings in either response", async t => {
  for (const stale of [
    { organizationId: "previous-org" }, { memberId: "previous-member" },
    { scopeRevision: "c".repeat(32) },
  ]) {
    await t.test(Object.keys(stale)[0]!, async subtest => {
      const replies = [response({ ...inspection, ...stale }), response({ ...receipt, ...stale })];
      const fetchMock = browser(subtest, async () => replies.shift()!);
      await rejectsStatus(inspectRole(binding, new AbortController().signal), 503);
      assert.equal(fetchMock.mock.callCount(), 1);
      await rejectsStatus(withdrawRole(command, new AbortController().signal), 503);
      assert.equal(fetchMock.mock.callCount(), 2);
    });
  }
});

test("rejects receipts for another permission and invalid generations", async t => {
  const samples = [
    ["inspect shape", inspection],
    ["other eligible permission", { ...receipt, permission: "export" }],
    ["ineligible permission", { ...receipt, permission: "device.write" }],
    ["extra revision", { ...receipt, revision }],
    ["extra permissions", { ...receipt, permissions: ["export"] }],
    ...[undefined, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "4"].map((generation, index) =>
      [`invalid generation ${index + 1}`, { ...receipt, generation }] as const),
  ] as const;
  for (const [label, body] of samples) {
    await t.test(label, async subtest => {
      const fetchMock = browser(subtest, async () => response(body));
      await rejectsStatus(withdrawRole(command, new AbortController().signal), 503);
      assert.equal(fetchMock.mock.callCount(), 1);
    });
  }
});

test("preserves fixed HTTP statuses and discards private error bodies", async t => {
  for (const status of [400, 401, 403, 409, 503]) {
    await t.test(String(status), async subtest => {
      const fetchMock = browser(subtest, async () => response({ diagnostic: privateMarker }, status));
      await rejectsStatus(inspectRole(binding, new AbortController().signal), status);
      await rejectsStatus(withdrawRole(command, new AbortController().signal), status);
      assert.equal(fetchMock.mock.callCount(), 2);
    });
  }
});
