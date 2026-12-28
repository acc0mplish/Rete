import assert from "node:assert/strict";
import { test } from "node:test";
import { inventory } from "./inventory.ts";

const request = { scopeRevision: "synthetic-revision" };
const optedIn = { ...request, includeFieldReturn: true } as const;
const preflight = { ...request, includePreflightHistory: true } as const;
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };
const id = "synthetic-field-return";
const requestedAt = "2099-01-03T00:00:00.000Z";
const confirmedAt = "2099-01-02T00:00:00.000Z";
const resumedAt = "2099-01-01T00:00:00.000Z";
const receivedAt = "2098-12-31T00:00:00.000Z";
const actor = "synthetic-admin";
const resume = { action: "resume", actor, recordedAt: resumedAt };
const suspend = { action: "suspend", actor, recordedAt: requestedAt };
const reportControl = { id, generation: 2, suspended: false, revision: "a".repeat(64), events: [resume, suspend] };
const report = (sequence: number, time = receivedAt) => ({ sequence, receivedAt: time, os: "linux", version: "1.0.0" });
const firstReport = { sequence: 7, receivedAt };
const fieldReturn = { requestedAt, confirmedAt, resumedAt, firstReport };
const device = {
  id,
  enrollment: { generation: 2 },
  reportControl,
  lastReportAt: receivedAt,
  recentReports: [report(12), report(7), report(2, requestedAt)],
  fieldReturn,
};
const newerReports = Array.from({ length: 20 }, (_, index) => report(48 - 2 * index));

test("getDevice sends the field return opt-in independently of preflight history", async t => {
  const signal = new AbortController().signal;
  const legacy = { id };
  const fetchMock = t.mock.method(globalThis, "fetch", async (_url: string, _init: RequestInit) => Response.json({
    ...request, device: legacy,
  }));
  for (const [options, fieldHeader, preflightHeader] of [
    [request, null, null],
    [optedIn, "1", null],
    [preflight, null, "1"],
    [{ ...preflight, ...optedIn }, "1", "1"],
  ] as const) {
    assert.deepEqual(await inventory.getDevice(id, { ...options, signal }), {
      ok: true, data: { ...request, device: legacy },
    });
    const [url, init] = fetchMock.mock.calls.at(-1)!.arguments;
    assert.equal(url, "/api/management/clients/" + id);
    assert.equal(init?.signal, signal);
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("X-Rete-Scope-Revision"), request.scopeRevision);
    assert.equal(headers.get("X-Rete-Field-Return"), fieldHeader);
    assert.equal(headers.get("X-Rete-Preflight-History"), preflightHeader);
  }
});

test("getDevice rejects unsolicited field return objects and nulls", async t => {
  let detail: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json({ ...request, device: detail }));
  for (const value of [fieldReturn, null]) {
    detail = { ...device, fieldReturn: value };
    assert.deepEqual(await inventory.getDevice(id, preflight), unavailable);
  }
});

test("getDevice accepts waiting and first receipts across clock rollback and the retention boundary", async t => {
  let detail: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json({ ...request, device: detail }));

  const waiting = { ...fieldReturn, confirmedAt: null, firstReport: null };
  const maxSequence = Number.MAX_SAFE_INTEGER;
  for (const fixture of [
    { ...device, fieldReturn: null },
    { ...device, reportSuspended: true, reportControl: {
      ...reportControl, suspended: true, events: [suspend, resume],
    }, fieldReturn: null },
    { ...device, lastReportAt: null, recentReports: [], fieldReturn: waiting },
    { ...device, lastReportAt: requestedAt, recentReports: [report(2, requestedAt)], fieldReturn: waiting },
    { ...device, recentReports: [report(7)], fieldReturn: { ...fieldReturn, confirmedAt: null } },
    device,
    { ...device, recentReports: [...newerReports.slice(0, 19), report(7)] },
    { ...device, recentReports: newerReports, fieldReturn: {
      ...fieldReturn, firstReport: { ...firstReport, sequence: 9 },
    } },
    { ...device, recentReports: [report(maxSequence)], fieldReturn: {
      ...fieldReturn, firstReport: { ...firstReport, sequence: maxSequence },
    } },
  ]) {
    detail = fixture;
    assert.deepEqual(await inventory.getDevice(id, optedIn), {
      ok: true, data: { ...request, device: fixture },
    });
  }
});

test("getDevice rejects malformed field return evidence and mismatched report controls", async t => {
  let detail: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json({ ...request, device: detail }));
  const invalidEvidence = {
    array: [],
    scalar: "synthetic",
    "missing confirmation": { ...fieldReturn, confirmedAt: undefined },
    "missing first report": { ...fieldReturn, firstReport: undefined },
    "internal key": { ...fieldReturn, binding: "synthetic-binding" },
    "nonexistent date": { ...fieldReturn, requestedAt: "2099-02-29T00:00:00.000Z" },
    "missing milliseconds": { ...fieldReturn, confirmedAt: "2099-01-02T00:00:00Z" },
    "UTC offset": { ...fieldReturn, confirmedAt: "2099-01-02T00:00:00.000+00:00" },
    "different resume": { ...fieldReturn, resumedAt: confirmedAt },
    "nested extra key": { ...fieldReturn, firstReport: { ...firstReport, binding: "synthetic" } },
    "nested missing timestamp": { ...fieldReturn, firstReport: { sequence: 7 } },
    "nested invalid timestamp": { ...fieldReturn, firstReport: { sequence: 7, receivedAt: receivedAt + "\n" } },
  };
  for (const [label, value] of Object.entries(invalidEvidence)) {
    detail = { ...device, fieldReturn: value };
    assert.deepEqual(await inventory.getDevice(id, optedIn), unavailable, label);
  }
  for (const sequence of [0, -1, 7.5, "7", Number.MAX_SAFE_INTEGER + 1]) {
    detail = { ...device, fieldReturn: { ...fieldReturn, firstReport: { ...firstReport, sequence } } };
    assert.deepEqual(await inventory.getDevice(id, optedIn), unavailable, String(sequence));
  }
  for (const [label, change] of Object.entries({
    "missing control": { reportControl: undefined },
    "wrong control id": { reportControl: { ...reportControl, id: "synthetic-other" } },
    "wrong generation": { reportControl: { ...reportControl, generation: 1 } },
    "suspended control": { reportSuspended: true, reportControl: { ...reportControl, suspended: true } },
    "no resume": { reportControl: { ...reportControl, events: [] } },
    "superseded resume": { reportControl: { ...reportControl, events: [suspend, resume] } },
    "different latest resume": { reportControl: { ...reportControl, events: [
      { ...resume, recordedAt: confirmedAt }, suspend, resume,
    ] } },
  })) {
    detail = { ...device, ...change };
    assert.deepEqual(await inventory.getDevice(id, optedIn), unavailable, label);
  }
});

test("getDevice only accepts a missing first receipt below a full 20-report window", async t => {
  let recentReports: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json({
    ...request, device: { ...device, recentReports },
  }));
  for (const [label, reports] of Object.entries({
    "missing window": undefined,
    "empty window": [],
    "mismatched receipt time": [report(12), report(7, requestedAt)],
    "missing below partial window": newerReports.slice(0, 19),
    "missing inside full window": [...newerReports.slice(0, 19), report(6)],
    "overlong window": [...newerReports, report(8)],
  })) {
    recentReports = reports;
    assert.deepEqual(await inventory.getDevice(id, optedIn), unavailable, label);
  }
});

test("getDevice preserves HTTP errors and response scope and identity checks", async t => {
  let response: Response;
  t.mock.method(globalThis, "fetch", async () => response);
  for (const [status, code] of [
    [400, "invalid-query"], [401, "unauthenticated"], [403, "forbidden"],
    [404, "not-found"], [503, "unavailable"],
  ] as const) {
    response = Response.json({ code }, { status });
    assert.deepEqual(await inventory.getDevice(id, optedIn), { ok: false, error: { status, code } });
  }
  response = Response.json({ scopeRevision: "stale-revision", device });
  assert.deepEqual(await inventory.getDevice(id, optedIn), {
    ok: false, error: { status: 403, code: "forbidden" },
  });
  response = Response.json({ ...request, device: { ...device, id: "synthetic-other" } });
  assert.deepEqual(await inventory.getDevice(id, optedIn), {
    ok: false, error: { status: 404, code: "not-found" },
  });
});
