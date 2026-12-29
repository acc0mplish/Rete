import assert from "node:assert/strict";
import { test } from "node:test";
import type { EnrollmentHoldHistory } from "../src/components/management/enrollmentHoldTypes.ts";
import { inventory } from "./inventory.ts";

const scopeRevision = "a".repeat(64);
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };
const forbidden = { ok: false, error: { status: 403, code: "forbidden" } };
const changedAt = "2026-12-29T01:02:03.004Z";

function history(sequence: number): EnrollmentHoldHistory {
  return {
    scopeRevision,
    sequence,
    events: Array.from({ length: Math.min(sequence, 20) }, (_, index) => {
      const eventSequence = sequence - index;
      return {
        sequence: eventSequence,
        action: eventSequence % 2 === 1 ? "pause" : "resume",
        changedAt,
        approved: 3,
        proofs: 2,
        codes: 1,
      };
    }),
  };
}

test("enrollment hold history uses a scoped GET and accepts empty and capped history", async t => {
  const request = { scopeRevision, signal: new AbortController().signal };
  let data = history(0);
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _init: RequestInit) =>
    Response.json(data));

  for (const sequence of [0, 1, 20, 21, Number.MAX_SAFE_INTEGER]) {
    data = history(sequence);
    assert.deepEqual(await inventory.getEnrollmentHoldHistory!(request), { ok: true, data });
  }
  assert.equal(fetch.mock.callCount(), 5);
  for (const { arguments: [url, init] } of fetch.mock.calls) {
    assert.equal(url, "/api/management/enrollment-hold/history");
    assert.equal(init.method ?? "GET", "GET");
    assert.equal(init.body, undefined);
    assert.equal(init.credentials, "same-origin");
    assert.equal(init.cache, "no-store");
    assert.equal(init.redirect, "error");
    assert.equal(init.mode, "same-origin");
    assert.equal(init.signal, request.signal);
    assert.deepEqual([...new Headers(init.headers)], [
      ["accept", "application/json"],
      ["x-rete-scope-revision", scopeRevision],
    ]);
  }

  for (const invalidScope of ["", scopeRevision.toUpperCase(), scopeRevision + "\n", scopeRevision.slice(1)]) {
    assert.deepEqual(await inventory.getEnrollmentHoldHistory!({ ...request, scopeRevision: invalidScope }),
      { ok: false, error: { status: 400, code: "invalid-query" } });
  }
  assert.equal(fetch.mock.callCount(), 5);
});

test("enrollment hold history rejects malformed or out-of-order evidence", async t => {
  const request = { scopeRevision, signal: new AbortController().signal };
  const data = history(2);
  const [latest, older] = data.events;
  let raw = "";
  t.mock.method(globalThis, "fetch", async () => new Response(raw));

  const withEvent = (fields: object) => ({ ...data, events: [{ ...latest, ...fields }, older] });
  const malformed = {
    missingField: { scopeRevision, sequence: 0 },
    extraField: { ...data, revision: "hidden" },
    malformedScope: { ...data, scopeRevision: scopeRevision.toUpperCase() },
    negativeSequence: { ...data, sequence: -1 },
    unsafeSequence: { ...data, sequence: Number.MAX_SAFE_INTEGER + 1 },
    nonArrayEvents: { ...data, events: {} },
    incompleteEvents: { ...data, events: [latest] },
    excessiveEvents: { ...history(21), events: [...history(21).events, older] },
    wrongOrder: { ...data, events: [older, latest] },
    duplicateSequence: { ...data, events: [latest, latest] },
    gap: { ...history(3), events: [history(3).events[0], older, older] },
    zeroEventSequence: withEvent({ sequence: 0 }),
    wrongAction: withEvent({ action: "pause" }),
    missingEventField: { ...data, events: [{ ...latest, changedAt: undefined }, older] },
    privateEventField: withEvent({ actorHash: "hidden" }),
    nonCanonicalTimestamp: withEvent({ changedAt: "2026-12-29T01:02:03Z" }),
    impossibleDate: withEvent({ changedAt: "2026-02-30T01:02:03.004Z" }),
    negativeCount: withEvent({ approved: -1 }),
    fractionalCount: withEvent({ proofs: 0.5 }),
    unsafeCount: withEvent({ codes: Number.MAX_SAFE_INTEGER + 1 }),
    stringCount: withEvent({ approved: "3" }),
  };
  for (const [label, payload] of Object.entries(malformed)) {
    raw = JSON.stringify(payload);
    assert.deepEqual(await inventory.getEnrollmentHoldHistory!(request), unavailable, label);
  }

  const json = JSON.stringify(data);
  for (const payload of [
    json.slice(0, -1), "null",
    json.replace('"events":', '"ev\\u0065nts":[],"events":'),
    json.replace('"codes":1', '"codes":0,"c\\u006fdes":1'),
  ]) {
    raw = payload;
    assert.deepEqual(await inventory.getEnrollmentHoldHistory!(request), unavailable);
  }

  raw = JSON.stringify({ ...data, scopeRevision: "b".repeat(64) });
  assert.deepEqual(await inventory.getEnrollmentHoldHistory!(request), forbidden);
});

test("enrollment hold history follows existing GET errors and drops a late successful response", async t => {
  const request = { scopeRevision, signal: new AbortController().signal };
  const controller = new AbortController();
  let status = 401;
  t.mock.method(globalThis, "fetch", async () => {
    if (status === 200) {
      return {
        ok: true,
        text: async () => {
          await Promise.resolve();
          controller.abort();
          return JSON.stringify(history(1));
        },
      };
    }
    return new Response("unpublished error details", { status });
  });
  for (const [httpStatus, code] of [
    [400, "invalid-query"], [401, "unauthenticated"], [403, "forbidden"], [404, "not-found"],
  ] as const) {
    status = httpStatus;
    assert.deepEqual(await inventory.getEnrollmentHoldHistory!(request),
      { ok: false, error: { status, code } });
  }
  status = 500;
  assert.deepEqual(await inventory.getEnrollmentHoldHistory!(request), unavailable);

  status = 200;
  await assert.rejects(inventory.getEnrollmentHoldHistory!({ scopeRevision, signal: controller.signal }),
    { name: "AbortError" });
});
