import assert from "node:assert/strict";
import { test } from "node:test";
import { inventory } from "./inventory.ts";

const request = { scopeRevision: "rev-1", signal: new AbortController().signal };
const optedIn = { ...request, includePolicy: true } as const;
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };
const receivedAt = "2099-01-01T00:00:00.000Z";
const entry = { version: 1, local: "allow", effective: "approval_required", receivedAt };
const evidence = { terminal: entry, "clipboard.text-image": null };
const device = { id: "pc_1", reportState: "normal", lastReportAt: receivedAt, collectionOutage: null };

test("only opted-in detail requests send the policy header and receive policy evidence", async t => {
  let body: unknown;
  let headers = new Headers();
  t.mock.method(globalThis, "fetch", async (path: string, init: RequestInit) => {
    assert.equal(path, "/api/management/clients/pc_1");
    headers = new Headers(init.headers);
    return Response.json(body);
  });
  body = { scopeRevision: request.scopeRevision, device };
  assert.deepEqual(await inventory.getDevice(device.id, request), { ok: true, data: body });
  assert.equal(headers.has("X-Rete-Policy-Observation"), false);
  assert.deepEqual(await inventory.getDevice(device.id, optedIn), { ok: true, data: body });
  assert.equal(headers.get("X-Rete-Policy-Observation"), "1");
  assert.equal(headers.get("X-Rete-Scope-Revision"), request.scopeRevision);

  body = { scopeRevision: request.scopeRevision, device: { ...device, policyEvidence: evidence } };
  assert.deepEqual(await inventory.getDevice(device.id, request), unavailable);
  assert.deepEqual(await inventory.getDevice(device.id, optedIn), { ok: true, data: body });

  body = { scopeRevision: request.scopeRevision, device: {
    ...device, reportState: "delayed", lastReportAt: null,
    policyEvidence: { terminal: null, "clipboard.text-image": null },
  } };
  assert.deepEqual(await inventory.getDevice(device.id, optedIn), { ok: true, data: body });
  assert.deepEqual(await inventory.getDevice(device.id, request), unavailable);
});

test("device detail rejects malformed or ineligible policy evidence", async t => {
  let body: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  const detail = { ...device, policyEvidence: evidence };
  for (const invalid of [
    { ...detail, policyEvidence: null },
    { ...detail, policyEvidence: [] },
    { ...detail, policyEvidence: { terminal: entry } },
    { ...detail, policyEvidence: { ...evidence, extra: null } },
    ...[
      [], {}, { ...entry, extra: true }, { ...entry, version: 0 }, { ...entry, version: 1.5 },
      { ...entry, version: Number.MAX_SAFE_INTEGER + 1 }, { ...entry, version: "1" },
      { ...entry, local: "deny" }, { ...entry, local: "approval_required" },
      { ...entry, effective: "unknown" }, { ...entry, receivedAt: "2099-01-01T00:00:00.001Z" },
    ].map(terminal => ({ ...detail, policyEvidence: { ...evidence, terminal } })),
    { ...detail, lastReportAt: null },
    { ...detail, lastReportAt: "2099-02-30T00:00:00.000Z", policyEvidence: {
      ...evidence, terminal: { ...entry, receivedAt: "2099-02-30T00:00:00.000Z" },
    } },
    { ...detail, reportState: "delayed" },
    { ...detail, reportSuspended: true },
    { ...detail, collectionOutage: {} },
  ]) {
    body = { scopeRevision: request.scopeRevision, device: invalid };
    assert.deepEqual(await inventory.getDevice(device.id, optedIn), unavailable, JSON.stringify(invalid));
  }
});

test("policy opt-in preserves existing access errors and scope checks", async t => {
  let response = Response.json({}, { status: 401 });
  t.mock.method(globalThis, "fetch", async () => response);
  assert.deepEqual(await inventory.getDevice(device.id, optedIn),
    { ok: false, error: { status: 401, code: "unauthenticated" } });
  response = Response.json({ code: "no-membership" }, { status: 403 });
  assert.deepEqual(await inventory.getDevice(device.id, optedIn),
    { ok: false, error: { status: 403, code: "no-membership" } });
  response = Response.json({ scopeRevision: "old", device: { ...device, policyEvidence: null } });
  assert.deepEqual(await inventory.getDevice(device.id, optedIn),
    { ok: false, error: { status: 403, code: "forbidden" } });
});
