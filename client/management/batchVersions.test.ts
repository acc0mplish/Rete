import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { compareRecheck } from "../src/components/management/batchRecheck.ts";
import type { BatchWatchPage } from "../src/components/management/contracts.ts";
import { inventory } from "./inventory.ts";

const get = inventory.getWatchBatch!;
const start = inventory.startWatchBatch!;
const endpoint = "/api/management/report-watch-batches";
const operationId = "10000000-0000-4000-8000-000000000000";
const watchId = "20000000-0000-4000-8000-000000000000";
const scope = { scopeRevision: "synthetic-scope" };
const request = { ...scope, includeVersions: true };
const startedAt = "2026-12-27T00:00:00.000Z";
const finishedAt = "2026-12-27T00:00:01.000Z";
const asOf = "2026-12-27T00:00:03.000Z";
const id = "synthetic-received";
const excluded = { id: "synthetic-busy", baselineSequence: null, baseline: null, latest: null };
const items = [
  { id, generation: 1, state: "received", watchId, finishedAt, sequence: 7 },
  { id: excluded.id, generation: 1, state: "busy", watchId: null, finishedAt: null, sequence: null },
] as const;
const snapshotHash = createHash("sha256").update(JSON.stringify(
  items.map(({ id, generation }) => [id, generation]),
)).digest("hex");
const base = { ...scope, operationId, startedAt, snapshotHash, items };
const report = { id, status: "normal", lastReportAt: finishedAt, lastSequence: 7 } as const;
const noReport = { id: excluded.id, status: "never-reported", lastReportAt: null, lastSequence: null } as const;
const followUp = { ...base, asOf, followUp: [report, noReport] };
const baseline = { sequence: 6, receivedAt: startedAt, os: "linux", version: "1.2.3" } as const;
const latest = { ...baseline, sequence: 7, receivedAt: finishedAt, version: "1.2.4" };
const row = { id, baselineSequence: 6, baseline, latest };
const page = { ...followUp, versions: [row, excluded] };
const waiting = {
  ...page,
  items: [{ ...items[0], state: "waiting", finishedAt: null, sequence: null }, items[1]],
  followUp: [{ ...report, lastReportAt: startedAt, lastSequence: 6 }, noReport],
} as const;
const waitingRow = { ...row, latest: baseline };
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };
const invalid = { ok: false, error: { status: 400, code: "invalid-watch-batch" } };
const forbidden = { ok: false, error: { status: 403, code: "forbidden" } };
const success = (data: unknown) => ({ ok: true, data });

test("versions uses a single scoped GET header and is exclusive with existing modes", async t => {
  let data: unknown = page;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _init: RequestInit) => Response.json(data));
  const modes = [
    { includeAttempts: true }, { includeFollowUp: true }, { includeBuilds: true }, { includeLinks: true },
  ];
  for (const mode of modes) {
    assert.deepEqual(await get(operationId, { ...request, ...mode }), invalid);
  }
  assert.deepEqual(await get("../invalid", request), { ok: false, error: { status: 404, code: "not-found" } });
  assert.equal(fetch.mock.callCount(), 0);

  const signal = new AbortController().signal;
  assert.deepEqual(await get(operationId, { ...request, signal }), success(page));
  const [url, init] = fetch.mock.calls[0]!.arguments;
  assert.equal(url, endpoint + "/" + operationId);
  assert.ok(init);
  assert.equal(init.method, "GET");
  assert.equal(init.body, undefined);
  assert.equal(init.signal, signal);
  assert.deepEqual(Object.fromEntries(new Headers(init.headers)), {
    accept: "application/json",
    "x-rete-scope-revision": scope.scopeRevision,
    "x-rete-watch-versions": "1",
  });

  for (const flags of [{ includeVersions: false }, ...modes]) {
    assert.deepEqual(await get(operationId, { ...scope, ...flags }), unavailable);
    const [, call] = fetch.mock.calls.at(-1)!.arguments;
    assert.ok(call);
    assert.equal(new Headers(call.headers).has("X-Rete-Watch-Versions"), false);
  }
  data = base;
  assert.deepEqual(await get(operationId, { ...scope, includeVersions: false }), success(base));
  data = followUp;
  assert.deepEqual(await get(operationId, { ...scope, includeFollowUp: true }), success(followUp));
  assert.deepEqual(await get(operationId, request), unavailable);

  const command = { operationId, targets: items.map(({ id }) => ({ id, editVersion: "a".repeat(64) })) };
  data = page;
  assert.deepEqual(await start(command, request), unavailable);
  data = base;
  assert.deepEqual(await start(command, request), success(base));
  for (const { arguments: [url, init] } of fetch.mock.calls.slice(-2)) {
    assert.equal(url, endpoint);
    assert.ok(init);
    assert.equal(init.method, "POST");
    assert.equal(new Headers(init.headers).has("X-Rete-Watch-Versions"), false);
  }
});

test("versions accepts retained, missing and unchanged baseline evidence", async t => {
  let data: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(data));
  for (const payload of [
    page,
    { ...page, versions: [{ ...row, baseline: null }, excluded] },
    { ...page, versions: [{ ...row, baselineSequence: 0, baseline: null }, excluded] },
    { ...page, versions: [{ ...row, baseline: { ...baseline, receivedAt: finishedAt } }, excluded] },
    { ...waiting, versions: [waitingRow, excluded] },
    {
      ...waiting,
      followUp: [{ ...noReport, id }, noReport],
      versions: [{ id, baselineSequence: 0, baseline: null, latest: null }, excluded],
    },
    {
      ...page,
      followUp: [{ ...report, lastSequence: 8, lastReportAt: asOf }, noReport],
      versions: [{ ...row, latest: { ...latest, sequence: 8, receivedAt: asOf } }, excluded],
    },
    {
      ...page,
      followUp: [report, { ...report, id: excluded.id }],
      versions: [row, { ...excluded, latest }],
    },
  ]) {
    data = payload;
    assert.deepEqual(await get(operationId, request), success(payload));
  }
});

test("versions rejects missing, misaligned or mixed response fields", async t => {
  let data: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(data));
  const cases: [string, unknown][] = [
    ["missing versions", followUp],
    ["missing follow-up", { ...base, asOf, versions: page.versions }],
    ["null versions", { ...page, versions: null }],
    ["short versions", { ...page, versions: [row] }],
    ["long versions", { ...page, versions: [row, excluded, excluded] }],
    ["reordered versions", { ...page, versions: [excluded, row] }],
    ["duplicate IDs", { ...page, versions: [row, { ...excluded, id }] }],
    ["misordered follow-up", { ...page, followUp: [noReport, report] }],
    ["wrong snapshot hash", { ...page, snapshotHash: "0".repeat(64) }],
    ...["attempts", "builds", "links"].map(key => [key, { ...page, [key]: [] }] as [string, unknown]),
  ];
  for (const [label, payload] of cases) {
    data = payload;
    assert.deepEqual(await get(operationId, request), unavailable, label);
  }
});

test("versions rejects malformed reports and contradictory sequence evidence", async t => {
  let data: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(data));
  const invalidRows: [string, unknown][] = [
    ["missing row field", { id, baselineSequence: 6, latest }],
    ["extra row field", { ...row, extra: true }],
    ["missing active baseline sequence", { ...row, baselineSequence: null, baseline: null }],
    ["zero baseline with report", { ...row, baselineSequence: 0 }],
    ["baseline sequence mismatch", { ...row, baselineSequence: 5 }],
    ["receipt equals baseline sequence", { ...row, baselineSequence: 7, baseline: latest }],
    ["baseline exceeds latest", { ...row, baselineSequence: 8, baseline: null }],
    ["missing latest report", { ...row, latest: null }],
    ["latest sequence mismatch", { ...row, latest: { ...latest, sequence: 8 } }],
    ["latest date mismatch", { ...row, latest: { ...latest, receivedAt: asOf } }],
  ];
  for (const baselineSequence of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, "6"]) {
    invalidRows.push(["invalid baseline sequence " + baselineSequence, { ...row, baselineSequence, baseline: null }]);
  }
  for (const [label, changes] of [
    ["extra key", { extra: true }],
    ["missing version", { version: undefined }],
    ["invalid sequence", { sequence: Number.MAX_SAFE_INTEGER + 1 }],
    ["noncanonical timestamp", { receivedAt: "2026-12-27T00:00:00Z" }],
    ["impossible timestamp", { receivedAt: "2026-02-30T00:00:00.000Z" }],
    ["invalid OS", { os: "android" }],
    ["invalid version", { version: "" }],
    ["noncanonical version", { version: "01.2.3" }],
  ] as const) {
    invalidRows.push(["baseline " + label, { ...row, baseline: { ...baseline, ...changes } }]);
    invalidRows.push(["latest " + label, { ...row, latest: { ...latest, ...changes } }]);
  }
  for (const [label, entry] of invalidRows) {
    data = { ...page, versions: [entry, excluded] };
    assert.deepEqual(await get(operationId, request), unavailable, label);
  }
  for (const [label, entry] of [
    ["excluded baseline sequence", { ...excluded, baselineSequence: 0 }],
    ["excluded baseline report", { ...excluded, baseline }],
    ["unreported latest", { ...excluded, latest }],
  ] as const) {
    data = { ...page, versions: [row, entry] };
    assert.deepEqual(await get(operationId, request), unavailable, label);
  }

  for (const [label, entry] of [
    ["waiting baseline below latest", { ...waitingRow, baselineSequence: 5, baseline: null }],
    ["waiting baseline above latest", { ...waitingRow, baselineSequence: 7, baseline: null }],
    ["missing same-sequence baseline", { ...waitingRow, baseline: null }],
    ["conflicting same-sequence date", { ...waitingRow, baseline: { ...baseline, receivedAt: finishedAt } }],
    ["conflicting same-sequence OS", { ...waitingRow, baseline: { ...baseline, os: "windows" } }],
    ["conflicting same-sequence version", { ...waitingRow, baseline: { ...baseline, version: latest.version } }],
  ] as const) {
    data = { ...waiting, versions: [entry, excluded] };
    assert.deepEqual(await get(operationId, request), unavailable, label);
  }

  data = {
    ...page,
    followUp: [{ ...report, lastSequence: 9, lastReportAt: asOf }, noReport],
    versions: [{ ...row, baselineSequence: 8, baseline: null, latest: { ...latest, sequence: 9, receivedAt: asOf } }, excluded],
  };
  assert.deepEqual(await get(operationId, request), unavailable, "original receipt below baseline despite later report");
});

test("versions preserves scope mismatch and HTTP error results", async t => {
  let status = 200;
  let data: unknown = { ...page, scopeRevision: "synthetic-other" };
  t.mock.method(globalThis, "fetch", async () => Response.json(data, { status }));
  assert.deepEqual(await get(operationId, request), forbidden);
  for (const [httpStatus, code] of [
    [400, "invalid-watch-batch"], [401, "unauthenticated"], [403, "forbidden"],
    [404, "not-found"], [409, "stale-watch-batch"], [503, "unavailable"],
  ] as const) {
    status = httpStatus;
    data = { code: httpStatus === 400 || httpStatus === 409 ? code : "ignored" };
    assert.deepEqual(await get(operationId, request), { ok: false, error: { status, code } });
  }
});

test("versions honors cancellation before fetch and during response decoding", async t => {
  const beforeFetch = new AbortController();
  const duringDecode = new AbortController();
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _init: RequestInit) => {
    const response = Response.json(page);
    const decode = response.json.bind(response);
    response.json = async () => {
      duringDecode.abort();
      return decode();
    };
    return response;
  });
  beforeFetch.abort();
  await assert.rejects(get(operationId, { ...request, signal: beforeFetch.signal }), { name: "AbortError" });
  assert.equal(fetch.mock.callCount(), 0);
  await assert.rejects(get(operationId, { ...request, signal: duringDecode.signal }), { name: "AbortError" });
  assert.equal(fetch.mock.callCount(), 1);
  const [, init] = fetch.mock.calls[0]!.arguments;
  assert.ok(init);
  assert.equal(init.signal, duringDecode.signal);
});

test("recheck rejects versions on either side while accepting ordinary follow-up", () => {
  const before: BatchWatchPage = {
    ...followUp,
    asOf: "2026-12-27T00:15:01.000Z",
    items: [{
      ...items[0], state: "expired", finishedAt: "2026-12-27T00:15:00.000Z", sequence: null,
    }, items[1]],
    followUp: [{ ...noReport, id }, noReport],
  };
  const after = { ...before, asOf: "2026-12-27T00:15:02.000Z" };
  const versions = [{ id, baselineSequence: 0, baseline: null, latest: null }, excluded];
  assert.deepEqual(compareRecheck(before, after, [id]), [{ id, changed: false, beforeStatus: "never-reported", afterStatus: "never-reported", fields: [] }]);
  assert.equal(compareRecheck({ ...before, versions }, after, [id]), null);
  assert.equal(compareRecheck(before, { ...after, versions }, [id]), null);
});
