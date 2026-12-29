import assert from "node:assert/strict";
import { test } from "node:test";
import { createSoftwarePreviewReader } from "../../management/softwarePreviewReader.ts";

const deviceId = "fixture-device";
const productId = "fixture-editor";
const version = "1.2.0";
const sessionRevision = "a".repeat(32);
const scopeRevision = "actual-organization-scope";
const row = { deviceId, status: "reported" };
const report = {
  deviceId, generation: 1, observedAt: 123, os: "linux", arch: "x64", memoryBand: "8-to-16-gib",
  software: [{ productId, version }],
};
const approved = {
  deviceId, productId, organizationId: "fixture-org", scopeRevision: "fixture-scope",
  approvalRevision: "fixture-baseline", status: "compliant", reason: "approved-version", version,
  observedAt: report.observedAt, failure: null, recheck: "unknown", reboot: "unknown", activity: "unknown",
};

test("software preview sends cookie-only scoped POSTs and validates all three fixture responses", async t => {
  const calls = [
    { path: "software-list", body: {}, response: { scopeRevision: 1, items: [row] } },
    { path: "software-list", body: { productId, version }, response: { scopeRevision: 1, items: [row] } },
    { path: "software-detail", body: { deviceId }, response: { scopeRevision: 1, row: { ...row, snapshot: report } } },
    { path: "software-posture", body: { deviceId, productId }, response: approved },
  ];
  const { signal } = new AbortController();
  const fetchMock = t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, options?: RequestInit) => {
    const call = calls.shift();
    assert.ok(call);
    assert.equal(input, "/api/management/" + call.path);
    assert.equal(options?.method, "POST");
    assert.equal(options?.mode, "same-origin");
    assert.equal(options?.credentials, "same-origin");
    assert.equal(options?.redirect, "error");
    assert.equal(options?.cache, "no-store");
    assert.equal(options?.signal, signal);
    const headers = new Headers(options?.headers);
    assert.equal(headers.get("X-Rete-Scope-Revision"), scopeRevision);
    assert.equal(headers.get("X-Rete-Session-Revision"), sessionRevision);
    assert.equal(headers.get("Content-Type"), "application/json");
    assert.equal(headers.get("Authorization"), null);
    assert.deepEqual(JSON.parse(String(options?.body)), call.body);
    return Response.json(call.response);
  });
  const reader = createSoftwarePreviewReader(scopeRevision, sessionRevision, () => assert.fail("Unexpected access invalidation"));
  assert.deepEqual((await reader.inventory.list({}, signal)).items, [row]);
  assert.deepEqual((await reader.inventory.list({ productId, version }, signal)).items, [row]);
  assert.deepEqual((await reader.inventory.detail(deviceId, signal)).row?.snapshot, report);
  assert.deepEqual(await reader.posture(deviceId, productId, signal), approved);
  assert.equal(fetchMock.mock.callCount(), 4);
  assert.equal(calls.length, 0);
});

test("rejects wrong fixture scope, device, detail state, and patch approval binding", async t => {
  const response = [
    { scopeRevision: 2, items: [row] },
    { scopeRevision: 1, row: { ...row, deviceId: "fixture-other", snapshot: report } },
    { scopeRevision: 1, row: { ...row, status: "unreported", snapshot: report } },
    { scopeRevision: 1, row: { ...row, snapshot: { ...report, generation: 0 } } },
    { ...approved, approvalRevision: "fixture-other" },
  ];
  t.mock.method(globalThis, "fetch", async () => Response.json(response.shift()));
  const reader = createSoftwarePreviewReader(scopeRevision, sessionRevision, () => assert.fail("Unexpected access invalidation"));
  const { signal } = new AbortController();
  await assert.rejects(reader.inventory.list({}, signal), /invalid-software-list/);
  for (let index = 0; index < 3; index++) {
    await assert.rejects(reader.inventory.detail(deviceId, signal), /invalid-software-detail/);
  }
  await assert.rejects(reader.posture(deviceId, productId, signal), /invalid-software-posture/);
});

test("access loss retires the reader, while an aborted response cannot invalidate the current session", async t => {
  let status = 401;
  let abort: AbortController | undefined;
  const fetchMock = t.mock.method(globalThis, "fetch", async () => {
    abort?.abort();
    return new Response(null, { status });
  });
  for (const [code, message] of [[401, "unauthenticated"], [403, "forbidden"],
    [404, "not-found"], [409, "stale-session"]] as const) {
    status = code;
    const invalidations: unknown[] = [];
    const reader = createSoftwarePreviewReader(scopeRevision, sessionRevision, error => invalidations.push(error));
    const { signal } = new AbortController();
    const earlierCalls = fetchMock.mock.callCount();
    await assert.rejects(reader.inventory.list({}, signal), /software-preview-unavailable/);
    await assert.rejects(reader.inventory.list({}, signal), /software-preview-unavailable/);
    assert.deepEqual(invalidations, [{ status: code, code: message }]);
    assert.equal(fetchMock.mock.callCount(), earlierCalls + 1);
  }
  abort = new AbortController();
  const reader = createSoftwarePreviewReader(scopeRevision, sessionRevision, () => assert.fail("Unexpected access invalidation"));
  await assert.rejects(reader.inventory.list({}, abort.signal), { name: "AbortError" });
});

test("literal login placeholders never reach fetch", async t => {
  const fetchMock = t.mock.method(globalThis, "fetch", async () => Response.json({}));
  for (const login of ["", "fixture-login", "A".repeat(32)]) {
    const reader = createSoftwarePreviewReader(scopeRevision, login, () => assert.fail());
    await assert.rejects(reader.inventory.list({}, new AbortController().signal), /software-preview-unavailable/);
  }
  assert.equal(fetchMock.mock.callCount(), 0);
});
