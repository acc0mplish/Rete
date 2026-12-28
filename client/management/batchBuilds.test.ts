import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { inventory } from "./inventory.ts";

const get = inventory.getWatchBatch!;
const start = inventory.startWatchBatch!;
const endpoint = "/api/management/report-watch-batches";
const operationId = "12345678-abcd-4abc-8abc-123456789abc";
const watchId = "23456789-abcd-4abc-8abc-123456789abc";
const scope = { scopeRevision: "scope" };
const optIn = { ...scope, includeBuilds: true };
const startedAt = "2026-12-27T00:00:00.000Z";
const finishedAt = "2026-12-27T00:00:01.000Z";
const later = "2026-12-27T00:00:02.000Z";
const asOf = "2026-12-27T00:00:03.000Z";
const base = {
  ...scope, operationId, startedAt,
  items: [
    { id: "pc1", generation: 1, state: "received", watchId, finishedAt, sequence: 7 },
    { id: "pc2", generation: 1, state: "busy", watchId: null, finishedAt: null, sequence: null },
  ],
  snapshotHash: createHash("sha256").update('[["pc1",1],["pc2",1]]').digest("hex"),
};
const report = { id: "pc1", status: "normal", lastReportAt: finishedAt, lastSequence: 7 };
const outage = { id: "pc2", status: "outage", lastReportAt: null, lastSequence: null };
const followUp = { ...base, asOf, followUp: [report, outage] };
const attempts = { ...base, asOf, attempts: base.items.map(({ id, watchId }) => ({ id, watchId, attempts: [] })) };
const build = {
  schemaVersion: 1, version: "2.3.4-rc.1+local", os: "linux", profile: "agent",
  terminalExcluded: false, microphoneExcluded: true, receivedAt: finishedAt,
};
const evidence = { id: report.id, build };
const missing = { id: outage.id, build: null };
const page = { ...followUp, builds: [evidence, missing] };
const invalid = { ok: false, error: { status: 400, code: "invalid-watch-batch" } };
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };
const forbidden = { ok: false, error: { status: 403, code: "forbidden" } };

test("batch modes send only their GET opt-in header and require their own response shape", async t => {
  let data: unknown;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _init: RequestInit) => Response.json(data));
  for (const flags of [
    { includeAttempts: true }, { includeFollowUp: true }, { includeAttempts: true, includeFollowUp: true },
  ]) {
    assert.deepEqual(await get(operationId, { ...optIn, ...flags }), invalid);
  }
  assert.equal(fetch.mock.callCount(), 0);

  const modes = [
    [{ ...scope, includeBuilds: false }, base, [null, null, null]],
    [{ ...scope, includeAttempts: true }, attempts, [null, "1", null]],
    [{ ...scope, includeFollowUp: true }, followUp, [null, null, "1"]],
    [optIn, page, ["1", null, null]],
  ] as const;
  for (const [request, expected, flags] of modes) {
    for (const [, payload] of modes) {
      data = payload;
      assert.deepEqual(await get(operationId, request),
        payload === expected ? { ok: true, data: expected } : unavailable);
      const { arguments: [url, init] } = fetch.mock.calls.at(-1)!;
      assert.ok(init);
      const headers = new Headers(init.headers);
      assert.equal(url, endpoint + "/" + operationId);
      assert.equal(init.method, "GET");
      assert.equal(headers.get("X-Rete-Scope-Revision"), scope.scopeRevision);
      assert.deepEqual([
        headers.get("X-Rete-Watch-Builds"), headers.get("X-Rete-Watch-Attempts"),
        headers.get("X-Rete-Watch-Follow-Up"),
      ], flags);
    }
  }

  const command = { operationId, targets: base.items.map(({ id }) => ({ id, editVersion: "a".repeat(64) })) };
  data = page;
  assert.deepEqual(await start(command, optIn), unavailable);
  data = base;
  assert.deepEqual(await start(command, optIn), { ok: true, data: base });
  for (const { arguments: [url, init] } of fetch.mock.calls.slice(-2)) {
    assert.equal(url, endpoint);
    assert.ok(init);
    assert.equal(init.method, "POST");
    assert.equal(new Headers(init.headers).has("X-Rete-Watch-Builds"), false);
  }
});

test("batch builds accept equal and later report sequences, retained evidence and null builds", async t => {
  let data: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(data));
  for (const payload of [
    page,
    { ...page, builds: [{ ...evidence, build: null }, missing] },
    {
      ...page,
      followUp: [{ ...report, lastReportAt: later, lastSequence: 8 }, outage],
      builds: [{ ...evidence, build: { ...build, receivedAt: later } }, missing],
    },
    ...["suspended", "outage"].map(status => ({
      ...page, followUp: [{ ...report, status }, outage],
    })),
  ]) {
    data = payload;
    assert.deepEqual(await get(operationId, optIn), { ok: true, data: payload });
  }
});

test("batch builds reject mixed, malformed, misaligned and stale evidence", async t => {
  let data: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(data));
  const { microphoneExcluded: _omitted, ...incompleteBuild } = build;
  const { followUp: _omittedFollowUp, ...withoutFollowUp } = page;
  const malformedBuilds = [
    incompleteBuild, [], { ...build, sequence: 7 }, { ...build, schemaVersion: 2 },
    { ...build, version: "02.3.4" }, { ...build, os: "android" }, { ...build, profile: "unknown" },
    { ...build, terminalExcluded: 0 }, { ...build, microphoneExcluded: "true" },
    { ...build, receivedAt: later }, { ...build, receivedAt: finishedAt.replace(".000", "") },
  ];
  for (const [label, payload] of [
    ["missing follow-up", withoutFollowUp],
    ["mixed modes", { ...page, attempts: attempts.attempts }],
    ["invalid snapshot", { ...page, snapshotHash: "0".repeat(64) }],
    ["invalid asOf", { ...page, asOf: "2026-02-30T00:00:03.000Z" }],
    ["non-array builds", { ...page, builds: null }],
    ["short builds", { ...page, builds: [evidence] }],
    ["long builds", { ...page, builds: [evidence, missing, missing] }],
    ["reordered builds", { ...page, builds: [missing, evidence] }],
    ["duplicate build ID", { ...page, builds: [evidence, { ...missing, id: evidence.id }] }],
    ["foreign build ID", { ...page, builds: [evidence, { ...missing, id: "pc3" }] }],
    ["extra build row key", { ...page, builds: [{ ...evidence, extra: true }, missing] }],
    ["missing build row key", { ...page, builds: [{ id: evidence.id }, missing] }],
    ["misaligned follow-up", { ...page, followUp: [outage, report] }],
    ["invalid report status", { ...page, followUp: [{ ...report, status: "delayed" }, outage] }],
    ["missing last sequence", { ...page, followUp: [{ ...report, lastSequence: null }, outage] }],
    ["last sequence below receipt", { ...page, followUp: [{ ...report, lastSequence: 6 }, outage] }],
    ["older build", { ...page, followUp: [{ ...report, lastReportAt: later, lastSequence: 8 }, outage] }],
    ["build for unreported device", { ...page, builds: [evidence, { ...missing, build }] }],
    ...malformedBuilds.map(value => [
      "malformed build " + JSON.stringify(value), { ...page, builds: [{ ...evidence, build: value }, missing] },
    ] as const),
  ] as const) {
    data = payload;
    assert.deepEqual(await get(operationId, optIn), unavailable, label);
  }
});

test("batch builds preserve scope and HTTP authorization failures", async t => {
  let status = 200;
  t.mock.method(globalThis, "fetch", async () => Response.json({ ...page, scopeRevision: "other" }, { status }));
  assert.deepEqual(await get(operationId, optIn), forbidden);
  status = 403;
  assert.deepEqual(await get(operationId, optIn), forbidden);
  status = 401;
  assert.deepEqual(await get(operationId, optIn), { ok: false, error: { status: 401, code: "unauthenticated" } });
});

test("batch builds honor cancellation before fetch and during response decoding", async t => {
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
  await assert.rejects(get(operationId, { ...optIn, signal: beforeFetch.signal }), { name: "AbortError" });
  assert.equal(fetch.mock.callCount(), 0);
  await assert.rejects(get(operationId, { ...optIn, signal: duringDecode.signal }), { name: "AbortError" });
  assert.equal(fetch.mock.callCount(), 1);
  const init = fetch.mock.calls[0]!.arguments[1];
  assert.ok(init);
  assert.equal(init.signal, duringDecode.signal);
});
