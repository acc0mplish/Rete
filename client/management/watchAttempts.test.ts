import assert from "node:assert/strict";
import { test } from "node:test";
import { inventory } from "./inventory.ts";
import { validReportWatch } from "./reportWatch.ts";

const claimedAt = "2026-12-27T00:00:01.000Z";
const startedAt = "2026-12-27T00:00:02.000Z";
const asOf = "2026-12-27T00:00:03.000Z";
const expiresAt = "2026-12-27T00:01:01.000Z";
const waiting = {
  operationId: "12345678-abcd-4abc-8abc-123456789abc",
  state: "waiting", canCancel: true, sequence: null, finishedAt: null,
  startedAt: "2026-12-27T00:00:00.000Z", expiresAt: "2026-12-27T00:15:00.000Z",
};
const received = { ...waiting, state: "received", canCancel: false, finishedAt: asOf, sequence: 7 };
const base = { id: "pc1", generation: 1, revision: "a".repeat(64), watch: waiting };
const leased = { attempt: 1, state: "leased", sequence: 7, claimedAt, startedAt: null, expiresAt };
const started = { ...leased, state: "started", startedAt };
const expired = { ...leased, state: "expired" };
const checking = { ...started, state: "checking" };
const view = { ...base, attempts: [leased], asOf };
const validate = (value: unknown) => validReportWatch(value, "pc1", null, true);

test("watch attempts accept matching receipt, independent reports, retries and clock reversals", () => {
  for (const value of [
    view,
    { ...view, attempts: [started] },
    { ...view, watch: null, attempts: [] },
    { ...view, watch: received, attempts: [{ ...started, state: "received" }] },
    { ...view, watch: received, attempts: [{ ...checking, sequence: 8 }] },
    { ...view, watch: received, attempts: [{ ...leased, state: "closed" }] },
    { ...view, attempts: [{ ...checking, startedAt: null }], asOf: waiting.startedAt },
    { ...view, attempts: [checking], asOf: waiting.startedAt },
    {
      ...view, asOf: "2026-12-27T00:02:03.000Z",
      attempts: [
        { ...expired, sequence: 8 },
        { ...expired, attempt: 2, sequence: 8, claimedAt: expiresAt, expiresAt: "2026-12-27T00:02:01.000Z" },
        { ...leased, attempt: 3, claimedAt: "2026-12-27T00:02:02.000Z", expiresAt: "2026-12-27T00:03:02.000Z" },
      ],
    },
    {
      ...view, asOf: "2026-12-27T00:14:30.000Z",
      attempts: [{ ...leased, claimedAt: "2026-12-27T00:14:20.000Z", expiresAt: waiting.expiresAt }],
    },
  ]) assert.equal(validate(value), true, JSON.stringify(value));
});

test("retry claims cannot overlap even by one millisecond", () => {
  const retry = { ...leased, attempt: 2, claimedAt: expiresAt, expiresAt: "2026-12-27T00:02:01.000Z" };
  assert.equal(validate({ ...view, asOf: expiresAt, attempts: [expired, retry] }), true);
  const overlap = { ...retry, claimedAt: "2026-12-27T00:01:00.999Z", expiresAt: "2026-12-27T00:02:00.999Z" };
  assert.equal(validate({ ...view, asOf: expiresAt, attempts: [expired, overlap] }), false);
  assert.equal(validate({ ...view, attempts: [expired, { ...retry, state: "checking" }] }), true);
});

test("opt-in waiting snapshots include watch start and exclude expiry even without attempts", () => {
  const empty = { ...view, attempts: [] };
  assert.equal(validate({ ...empty, asOf: waiting.startedAt }), true);
  assert.equal(validate({ ...empty, asOf: "2026-12-26T23:59:59.999Z" }), false);
  assert.equal(validate({ ...empty, asOf: waiting.expiresAt }), false);
  assert.equal(validReportWatch(base, "pc1", null), true);
});

test("only waiting watches require the latest expired lease to have elapsed", () => {
  const snapshot = { ...view, attempts: [expired] };
  assert.equal(validate(snapshot), false);
  assert.equal(validate({ ...snapshot, asOf: expiresAt }), true);
  assert.equal(validate({ ...snapshot, watch: { ...received, finishedAt: expiresAt } }), true);
});

test("watch attempts reject malformed shapes, ordering, dates and state combinations", () => {
  for (const value of [
    base, { ...view, asOf: undefined }, { ...view, attempts: undefined },
    { ...view, extra: true }, { ...view, asOf: "2026-02-30T00:00:00.000Z" },
    { ...view, watch: null }, { ...view, asOf: expiresAt },
    { ...view, attempts: [expired, expired] },
    { ...view, attempts: [leased, { ...leased, attempt: 2 }] },
    { ...view, attempts: [1, 2, 3, 4].map(attempt => ({ ...expired, attempt })) },
    { ...view, watch: received, attempts: [started] },
    { ...view, watch: { ...received, finishedAt: expiresAt }, attempts: [{ ...started, state: "received" }] },
    { ...view, watch: received, attempts: [{ ...started, state: "received", sequence: 8 }] },
    ...[
      { attempt: 2 }, { sequence: 0 }, { sequence: 1.5 }, { state: "unknown" },
      { requestId: "private" }, { claimedAt: "2026-12-27T00:00:01Z" }, { expiresAt: asOf },
      { state: "started" }, { startedAt }, { ...started, startedAt: expiresAt },
      { state: "closed" }, { ...started, state: "received" },
    ].map(change => ({ ...view, attempts: [{ ...leased, ...change }] })),
  ]) assert.equal(validate(value), false, JSON.stringify(value));
});

test("watch attempts use a scoped opt-in GET and reject fallback and mutation", async t => {
  const request = { scopeRevision: "scope", signal: new AbortController().signal };
  const optIn = { ...request, includeAttempts: true };
  let data: unknown = view;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _init: RequestInit) => Response.json(data));
  const reportWatch = inventory.reportWatch!;

  assert.deepEqual(await reportWatch("pc1", null, optIn), { ok: true, data });
  const [url, init] = fetch.mock.calls[0].arguments;
  const headers = new Headers(init.headers);
  assert.equal(url, "/api/management/report-watches/pc1");
  assert.equal(init.method, "GET");
  assert.equal(init.body, undefined);
  assert.equal(init.signal, request.signal);
  assert.equal(headers.get("X-Rete-Watch-Attempts"), "1");
  assert.equal(headers.get("X-Rete-Scope-Revision"), "scope");

  const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };
  assert.deepEqual(await reportWatch("pc1", null, request), unavailable);
  assert.equal(new Headers(fetch.mock.calls[1].arguments[1].headers).has("X-Rete-Watch-Attempts"), false);
  data = base;
  assert.deepEqual(await reportWatch("pc1", null, optIn), unavailable);
  for (const action of ["start", "cancel"] as const) {
    const command = { action, operationId: waiting.operationId, revision: base.revision };
    assert.deepEqual(await reportWatch("pc1", command, optIn), {
      ok: false, error: { status: 400, code: "invalid-watch" },
    });
  }
  assert.equal(fetch.mock.callCount(), 3);
});
