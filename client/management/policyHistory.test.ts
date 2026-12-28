import assert from "node:assert/strict";
import { test } from "node:test";
import { inventory } from "./inventory.ts";

const request = { scopeRevision: "synthetic-rev", signal: new AbortController().signal };
const evidenceRequest = { ...request, includePolicy: true } as const;
const historyRequest = { ...evidenceRequest, includePolicyHistory: true } as const;
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };
const receivedAt = "2025-01-01T00:01:00.000Z";
const terminal = { version: 3, local: "allow", effective: "approval_required" };
const prior = { version: 8, local: "deny", effective: "deny" };
const clipboard = "clipboard.text-image";
const recentReports = [
  { sequence: 5, receivedAt, os: "linux", version: "1.0.0" },
  { sequence: 2, receivedAt: "2025-01-01T00:00:00.000Z", os: "linux", version: "1.0.0" },
];
const policyEvidence = { terminal: { ...terminal, receivedAt }, [clipboard]: null };
const latest = { sequence: 5, observation: { terminal } };
const older = { sequence: 2, observation: { [clipboard]: prior } };
const base = { id: "synthetic_pc", reportState: "normal", lastReportAt: receivedAt, collectionOutage: null, recentReports };
const detail = { ...base, policyEvidence, policyHistory: [latest, older] };

test("policy history is opt-in and allows omission or a null latest row without backfilling", async t => {
  let device: unknown = base;
  let headers = new Headers();
  t.mock.method(globalThis, "fetch", async (path: string, init: RequestInit) => {
    assert.equal(path, "/api/management/clients/synthetic_pc");
    headers = new Headers(init.headers);
    return Response.json({ scopeRevision: request.scopeRevision, device });
  });
  assert.equal((await inventory.getDevice(base.id, request)).ok, true);
  assert.equal(headers.has("X-Rete-Policy-Observation"), false);
  assert.equal(headers.has("X-Rete-Policy-History"), false);
  assert.equal((await inventory.getDevice(base.id, evidenceRequest)).ok, true);
  assert.equal(headers.get("X-Rete-Policy-Observation"), "1");
  assert.equal(headers.has("X-Rete-Policy-History"), false);
  assert.equal((await inventory.getDevice(base.id, historyRequest)).ok, true);
  assert.equal(headers.get("X-Rete-Policy-Observation"), "1");
  assert.equal(headers.get("X-Rete-Policy-History"), "1");
  assert.equal(headers.get("X-Rete-Scope-Revision"), request.scopeRevision);

  for (const policyHistory of [
    detail.policyHistory, [latest, { ...older, observation: null }], [{ ...latest, observation: null }, older],
  ]) {
    device = { ...detail, policyHistory };
    assert.deepEqual(await inventory.getDevice(base.id, historyRequest),
      { ok: true, data: { scopeRevision: request.scopeRevision, device } });
  }
  assert.deepEqual(await inventory.getDevice(base.id, request), unavailable);
  assert.deepEqual(await inventory.getDevice(base.id, evidenceRequest), unavailable);
});

test("policy history rejects malformed, misaligned, inconsistent or ineligible detail", async t => {
  let device: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json({ scopeRevision: request.scopeRevision, device }));
  const withoutEvidence = { ...base, policyHistory: detail.policyHistory };
  const missingEvidence = { terminal: null, [clipboard]: null };
  for (const invalid of [
    withoutEvidence,
    { ...detail, policyEvidence: missingEvidence },
    { ...detail, policyEvidence: { ...policyEvidence, [clipboard]: { ...prior, receivedAt } } },
    { ...detail, policyHistory: null },
    { ...detail, policyHistory: [] },
    { ...detail, policyHistory: [latest] },
    { ...detail, policyHistory: [older, latest] },
    { ...detail, policyHistory: [{ ...latest, receivedAt }, older] },
    { ...detail, policyHistory: [latest, { ...older, sequence: 1 }] },
    { ...detail, policyHistory: [latest, { ...older, sequence: 5 }], recentReports: [recentReports[0], recentReports[0]] },
    { ...detail, recentReports: undefined },
    { ...detail, recentReports: [{ ...recentReports[0], receivedAt: recentReports[1].receivedAt }, recentReports[1]] },
    { ...detail, reportState: "delayed" },
    { ...detail, reportSuspended: true },
    { ...detail, collectionOutage: {} },
    ...[{ reportState: "never-reported" }, { collectionOutage: {} }, { reportSuspended: true },
      { lastReportAt: null }, { lastReportAt: "2025-02-30T00:00:00.000Z" }].map(change => ({
      ...detail, policyEvidence: missingEvidence, policyHistory: [{ ...latest, observation: null }, older], ...change,
    })),
    ...[
      {}, [], { other: terminal }, { terminal: null }, { terminal: { ...terminal, receivedAt } },
      { terminal: { ...terminal, version: 0 } }, { terminal: { ...terminal, local: "deny" } },
      { terminal: { ...terminal, effective: "unknown" } },
    ].map(observation => ({ ...detail, policyHistory: [latest, { ...older, observation }] })),
    ...[
      { ...terminal, version: 2 }, { ...terminal, local: "allow", effective: "deny" },
    ].map(terminal => ({ ...detail, policyHistory: [{ ...latest, observation: { terminal } }, older] })),
  ]) {
    device = invalid;
    assert.deepEqual(await inventory.getDevice(base.id, historyRequest), unavailable, JSON.stringify(device));
  }
});

test("policy history preserves access responses and propagates cancellation", async t => {
  let response = Response.json({}, { status: 401 });
  t.mock.method(globalThis, "fetch", async () => response);
  assert.deepEqual(await inventory.getDevice(base.id, historyRequest),
    { ok: false, error: { status: 401, code: "unauthenticated" } });
  response = Response.json({ code: "no-membership" }, { status: 403 });
  assert.deepEqual(await inventory.getDevice(base.id, historyRequest),
    { ok: false, error: { status: 403, code: "no-membership" } });
  response = Response.json({ scopeRevision: "old", device: detail });
  assert.deepEqual(await inventory.getDevice(base.id, historyRequest),
    { ok: false, error: { status: 403, code: "forbidden" } });
  response = Response.json({ scopeRevision: request.scopeRevision, device: detail });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(inventory.getDevice(base.id, { ...historyRequest, signal: controller.signal }),
    { name: "AbortError" });
});
