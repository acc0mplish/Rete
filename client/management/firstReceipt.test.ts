import assert from "node:assert/strict";
import { test } from "node:test";
import { inventory } from "./inventory.ts";

const request = { scopeRevision: "synthetic-revision" };
const optedIn = { ...request, includeFirstReceipt: true } as const;
const otherOptions = {
  includePolicy: true, includePolicyHistory: true, includeDesktopHistory: true,
  includePreflightHistory: true, includeFieldReturn: true, includeReportCertificate: true,
} as const;
const header = "X-Rete-First-Receipt";
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };
const id = "synthetic-first-receipt";
const firstReceipt = { generation: 3, sequence: 7, receivedAt: "2026-12-28T04:00:00.000Z" };
const lastReportAt = "2026-12-28T03:00:00.000Z";
const report = (sequence: number, receivedAt = lastReportAt) => ({
  sequence, receivedAt, os: "windows", version: "1.2.3",
});
const device = {
  id, enrollment: { generation: 3, events: [] }, lastReportAt,
  recentReports: [report(12), report(7, firstReceipt.receivedAt)],
};
const retained = Array.from({ length: 20 }, (_, index) => report(30 - index));

test("getDevice sends the first receipt opt-in alongside existing headers and accepts legacy replies", async t => {
  const signal = new AbortController().signal;
  const fetchMock = t.mock.method(globalThis, "fetch", async (_url: string, _init: RequestInit) =>
    Response.json({ ...request, device }));
  for (const [options, receiptHeader, otherHeader] of [
    [request, null, null],
    [optedIn, "1", null],
    [{ ...request, ...otherOptions }, null, "1"],
    [{ ...optedIn, ...otherOptions }, "1", "1"],
  ] as const) {
    assert.deepEqual(await inventory.getDevice(id, { ...options, signal }), {
      ok: true, data: { ...request, device },
    });
    const [url, init] = fetchMock.mock.calls.at(-1)!.arguments;
    assert.ok(init);
    assert.equal(url, "/api/management/clients/" + id);
    assert.equal(init.signal, signal);
    const headers = new Headers(init.headers);
    assert.equal(headers.get("X-Rete-Scope-Revision"), request.scopeRevision);
    assert.equal(headers.get(header), receiptHeader);
    for (const name of [
      "Policy-Observation", "Policy-History", "Desktop-History", "Preflight-History",
      "Field-Return", "Report-Certificate",
    ]) {
      assert.equal(headers.get("X-Rete-" + name), otherHeader, name);
    }
  }
});

test("getDevice accepts opt-in receipt evidence across clock rollback and retention", async t => {
  let detail: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json({ ...request, device: detail }));
  for (const fixture of [
    { ...device, firstReceipt },
    { ...device, firstReceipt, recentReports: retained },
    { ...device, firstReceipt, recentReports: [...retained.slice(0, 19), report(7, firstReceipt.receivedAt)] },
    { ...device, firstReceipt: null },
    { ...device, firstReceipt: null, lastReportAt: null, recentReports: [] },
  ]) {
    detail = fixture;
    assert.deepEqual(await inventory.getDevice(id, optedIn), {
      ok: true, data: { ...request, device: fixture },
    });
    assert.deepEqual(await inventory.getDevice(id, request), unavailable);
  }
});

test("getDevice rejects malformed or inconsistent first receipt evidence", async t => {
  let detail: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json({ ...request, device: detail }));
  for (const [label, value] of Object.entries({
    array: [],
    scalar: "synthetic",
    "missing key": { ...firstReceipt, receivedAt: undefined },
    "extra key": { ...firstReceipt, binding: "synthetic" },
    "stale generation": { ...firstReceipt, generation: 2 },
    "string generation": { ...firstReceipt, generation: "3" },
    "not the oldest sequence": { ...firstReceipt, sequence: 12, receivedAt: lastReportAt },
    "above the latest sequence": { ...firstReceipt, sequence: 13 },
    "wrong timestamp for the oldest sequence": { ...firstReceipt, receivedAt: lastReportAt },
    "invalid calendar date": { ...firstReceipt, receivedAt: "2026-02-30T04:00:00.000Z" },
    "noncanonical timestamp": { ...firstReceipt, receivedAt: "2026-12-28T04:00:00Z" },
  })) {
    detail = { ...device, firstReceipt: value };
    assert.deepEqual(await inventory.getDevice(id, optedIn), unavailable, label);
  }
  for (const value of [0, -1, 0.5, "7", Number.MAX_SAFE_INTEGER + 1]) {
    for (const field of ["generation", "sequence"] as const) {
      detail = {
        ...device,
        enrollment: { ...device.enrollment, generation: field === "generation" ? value : 3 },
        recentReports: [{
          ...report(7, firstReceipt.receivedAt),
          sequence: field === "sequence" ? value : 7,
        }],
        firstReceipt: { ...firstReceipt, [field]: value },
      };
      assert.deepEqual(await inventory.getDevice(id, optedIn), unavailable, field + "=" + value);
    }
  }
  for (const [label, fields] of Object.entries({
    "unreported": { lastReportAt: null },
    "missing enrollment": { enrollment: undefined },
    "missing reports": { recentReports: undefined },
    "missing below a partial window": { recentReports: retained.slice(0, 19) },
    "missing inside a full window": { recentReports: [...retained.slice(0, 19), report(6)] },
    "wrong time at the full window boundary": { recentReports: [...retained.slice(0, 19), report(7)] },
  })) {
    detail = { ...device, firstReceipt, ...fields };
    assert.deepEqual(await inventory.getDevice(id, optedIn), unavailable, label);
  }
});

test("getDevice preserves HTTP errors and response scope checks for first receipt requests", async t => {
  let response: Response;
  t.mock.method(globalThis, "fetch", async () => response);
  for (const [status, code] of [
    [400, "invalid-query"], [401, "unauthenticated"], [403, "forbidden"],
    [404, "not-found"], [503, "unavailable"],
  ] as const) {
    response = Response.json({ code }, { status });
    assert.deepEqual(await inventory.getDevice(id, optedIn), { ok: false, error: { status, code } });
  }
  response = Response.json({ scopeRevision: "stale-revision", device: { ...device, firstReceipt } });
  assert.deepEqual(await inventory.getDevice(id, optedIn), {
    ok: false, error: { status: 403, code: "forbidden" },
  });
});
