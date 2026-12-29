import assert from "node:assert/strict";
import { test } from "node:test";
import { inventory as currentInventory } from "./inventory.ts";

const request = { scopeRevision: "a".repeat(64), signal: new AbortController().signal };
const changeRequest = { ...request, sessionRevision: "e".repeat(32) };
const active = {
  scopeRevision: request.scopeRevision, revision: "b".repeat(64), paused: false,
  sequence: 2, approved: 3, proofs: 2, codes: 1, changedAt: "2026-12-29T01:02:03.004Z",
};
const paused = {
  ...active, revision: "c".repeat(64), paused: true,
  sequence: 3, approved: 0, proofs: 0, codes: 0, changedAt: "2026-12-29T01:02:04.005Z",
};
const resumed = {
  ...paused, revision: "d".repeat(64), paused: false,
  sequence: 4, changedAt: "2026-12-29T01:02:05.006Z",
};

// Declare the published method shapes while Phase A still targets the current module.
type Change = { action: "pause" | "resume"; revision: string; sequence: number };
const inventory = currentInventory as typeof currentInventory & {
  getEnrollmentHold(options: typeof request): Promise<{ ok: boolean }>;
  changeEnrollmentHold(change: Change, options: typeof changeRequest): Promise<{ ok: boolean }>;
};

const pause: Change = { action: "pause", revision: active.revision, sequence: active.sequence };
const resume: Change = { action: "resume", revision: paused.revision, sequence: paused.sequence };

test("enrollment hold inventory accepts only published scoped responses and real state transitions", async t => {
  assert.equal(typeof inventory.changeEnrollmentHold, 'function');
  assert.equal(typeof inventory.getEnrollmentHold, "function");

  let raw = "";
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _init: RequestInit) =>
    new Response(raw, { headers: { "Content-Type": "application/json" } }));

  async function read(payload: string, change?: Change) {
    raw = payload;
    const before = fetch.mock.callCount();
    const result = change
      ? await inventory.changeEnrollmentHold(change, changeRequest)
      : await inventory.getEnrollmentHold(request);
    assert.equal(fetch.mock.callCount(), before + 1);
    const [url, init] = fetch.mock.calls[before].arguments;
    assert.equal(url, "/api/management/enrollment-hold");
    assert.equal(init.method ?? "GET", change ? "POST" : "GET");
    assert.equal(init.signal, request.signal);
    assert.equal(new Headers(init.headers).get("X-Rete-Scope-Revision"), request.scopeRevision);
    if (change) {
      assert.deepEqual(JSON.parse(String(init.body)), { action: change.action, revision: change.revision });
    } else {
      assert.equal(init.body, undefined);
    }
    return result;
  }

  const initial = { ...active, sequence: 0, changedAt: null };
  for (const data of [initial, active, paused]) {
    assert.deepEqual(await read(JSON.stringify(data)), { ok: true, data });
  }
  assert.deepEqual(await read(JSON.stringify(paused), pause), { ok: true, data: paused });
  assert.deepEqual(await read(JSON.stringify(resumed), resume), { ok: true, data: resumed });

  const malformed = (data: typeof active): [string, string][] => {
    const json = JSON.stringify(data);
    const withFields = (fields: object) => JSON.stringify({ ...data, ...fields });
    const { revision: _revision, ...withoutRevision } = data;
    const cases: [string, string][] = [
      ["null body", "null"],
      ["array body", "[" + json + "]"],
      ["invalid JSON", json.slice(0, -1)],
      ["missing revision", JSON.stringify(withoutRevision)],
      ["unpublished extra", withFields({ status: "ok" })],
      ["duplicate revision", json.slice(0, -1) + ',"revision":"' + data.revision + '"}'],
      ["escaped duplicate revision", json.slice(0, -1) + ',"revi\\u0073ion":"' + data.revision + '"}'],
      ["escaped duplicate scope", json.slice(0, -1) + ',"scope\\u0052evision":"' + data.scopeRevision + '"}'],
      ["uppercase revision", withFields({ revision: data.revision.toUpperCase() })],
      ["short revision", withFields({ revision: data.revision.slice(1) })],
      ["nonhex revision", withFields({ revision: "g".repeat(64) })],
      ["malformed scope", withFields({ scopeRevision: "A".repeat(64) })],
      ["wrong valid scope", withFields({ scopeRevision: "e".repeat(64) })],
      ["nonboolean paused", withFields({ paused: String(data.paused) })],
      ["positive sequence without timestamp", withFields({ changedAt: null })],
      ["timestamp without milliseconds", withFields({ changedAt: "2026-12-29T01:02:04Z" })],
      ["timestamp with offset", withFields({ changedAt: "2026-12-29T01:02:04.005+00:00" })],
      ["impossible date", withFields({ changedAt: "2026-02-30T01:02:04.005Z" })],
    ];
    for (const field of ["sequence", "approved", "proofs", "codes"] as const) {
      for (const value of [-1, 1.5, "3", null, Number.MAX_SAFE_INTEGER + 1]) {
        cases.push([field + " = " + JSON.stringify(value), withFields({ [field]: value })]);
      }
      cases.push([field + " overflow exponent",
        json.replace('"' + field + '":' + data[field], '"' + field + '":1e309')]);
    }
    return cases;
  };

  for (const [label, payload] of malformed(active)) {
    assert.equal((await read(payload)).ok, false, "GET " + label);
  }
  for (const [label, payload] of malformed(paused)) {
    assert.equal((await read(payload, pause)).ok, false, "POST " + label);
  }

  for (const [label, data] of Object.entries({
    timestampAtZero: { ...initial, changedAt: active.changedAt },
    pausedAtZero: { ...initial, paused: true, approved: 0, proofs: 0, codes: 0 },
    pausedEven: { ...paused, sequence: 4 },
    unpausedOdd: { ...paused, paused: false },
    pausedWithApprovals: { ...paused, approved: 1 },
    pausedWithProofs: { ...paused, proofs: 1 },
    pausedWithCodes: { ...paused, codes: 1 },
  })) {
    assert.equal((await read(JSON.stringify(data))).ok, false, "GET " + label);
  }

  for (const [label, data] of Object.entries({
    unchangedRevision: { ...resumed, revision: resume.revision },
    noopState: { ...paused, revision: resumed.revision },
    unchangedSequence: { ...resumed, sequence: resume.sequence },
    backwardsSequence: { ...resumed, sequence: active.sequence },
    skippedSequence: { ...resumed, sequence: 6 },
    wrongStateAtNextSequence: { ...resumed, paused: true },
  })) {
    assert.equal((await read(JSON.stringify(data), resume)).ok, false, "POST " + label);
  }
  const overflow = { ...resumed, sequence: Number.MAX_SAFE_INTEGER + 1 };
  assert.equal((await read(JSON.stringify(overflow), {
    ...resume, sequence: Number.MAX_SAFE_INTEGER,
  })).ok, false, "POST sequence increment exceeds safe integer range");
});

test("enrollment hold distinguishes exact stale-session conflicts from stale-review", async t => {
  let body = "";
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    new Response(body, { status: 409, headers: { "Content-Type": "application/json" } }));

  for (const [payload, code] of [
    ['{"code":"stale-session"}', "stale-session"],
    ['{"code":"stale-review"}', "stale-review"],
    ['{"code":"stale-session","extra":true}', "stale-review"],
    ['[{"code":"stale-session"}]', "stale-review"],
    ['{"code":"stale-session"', "stale-review"],
    ['{"code":"stale-review","code":"stale-session"}', "stale-review"],
    ['{"code":"stale-session","co\\u0064e":"stale-session"}', "stale-review"],
    ["", "stale-review"],
  ]) {
    body = payload;
    const before = fetch.mock.callCount();
    assert.deepEqual(await inventory.changeEnrollmentHold(pause, changeRequest),
      { ok: false, error: { status: 409, code } }, payload);
    assert.equal(fetch.mock.callCount(), before + 1);
  }
});
