import assert from "node:assert/strict";
import { test } from "node:test";
import type { OnboardingQuery } from "../src/components/management/contracts.ts";
import { inventory } from "./inventory.ts";

const query = {
  q: "", site: null, stage: "awaiting", cursor: null, collection: "all", age: "day",
} as const satisfies OnboardingQuery;
const request = { scopeRevision: "rev-1", signal: new AbortController().signal };
const asOf = "2026-12-28T12:00:00.000Z";
const since = { kind: "registered", recordedAt: "2026-12-27T12:00:00.000Z" };
const row = {
  id: "pc_01", name: "PC", siteId: "site", stage: "awaiting", generation: 1, collectionOutage: false, since,
};
const page = {
  scopeRevision: request.scopeRevision, asOf, total: 1, items: [row], nextCursor: null,
  counts: {
    planned: { outage: 1, unflagged: 0 },
    awaiting: { outage: 1, unflagged: 1 },
    suspended: { outage: 0, unflagged: 1 },
  },
};
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };

test("onboarding sends age and validates against the query snapshot", async t => {
  const filters = { ...query, age: query.age as OnboardingQuery["age"] };
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string) => {
    await Promise.resolve();
    filters.age = "unknown";
    return Response.json(page);
  });
  assert.deepEqual(await inventory.listOnboarding!(filters, request), { ok: true, data: page });
  assert.equal(fetch.mock.calls[0].arguments[0], "/api/management/onboarding?stage=awaiting&collection=all&age=day");

  for (const invalid of [
    { ...query, stage: null }, { ...query, stage: "planned" as const }, { ...query, collection: undefined },
    { ...query, age: "" as OnboardingQuery["age"] },
  ]) {
    assert.deepEqual(await inventory.listOnboarding!(invalid, request),
      { ok: false, error: { status: 400, code: "invalid-query" } });
  }
  assert.equal(fetch.mock.callCount(), 1);
});

test("onboarding checks age membership, collection counts and the exact one-day boundary", async t => {
  let body: unknown = page;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  for (const kind of ["registered", "moved", "replaced", "reactivated"]) {
    body = { ...page, items: [{ ...row, since: { ...since, kind } }] };
    assert.deepEqual(await inventory.listOnboarding!(query, request), { ok: true, data: body });
  }

  body = { ...page, items: [{ ...row, since: null }] };
  assert.deepEqual(await inventory.listOnboarding!({ ...query, age: "unknown" }, request), { ok: true, data: body });
  assert.deepEqual(await inventory.listOnboarding!(query, request), unavailable);
  assert.deepEqual(await inventory.listOnboarding!({ ...query, age: "all" }, request), unavailable);

  body = { ...page, total: 2, items: [row, { ...row, id: "pc_02", collectionOutage: true, since: null }] };
  assert.deepEqual(await inventory.listOnboarding!({ ...query, age: "all" }, request), { ok: true, data: body });
  body = { ...page, items: [{ ...row, since: { ...since, recordedAt: "2026-12-27T12:00:00.001Z" } }] };
  assert.deepEqual(await inventory.listOnboarding!(query, request), unavailable);

  body = { ...page, total: 2, items: [row, { ...row, id: "pc_02" }] };
  assert.deepEqual(await inventory.listOnboarding!(query, request), unavailable);
  assert.deepEqual(await inventory.listOnboarding!({ ...query, collection: "unflagged" }, request), unavailable);
  body = page;
  assert.deepEqual(await inventory.listOnboarding!({ ...query, age: "unknown" }, request), unavailable);
  assert.deepEqual(await inventory.listOnboarding!({ ...query, age: undefined }, request), unavailable);
});

test("onboarding rejects malformed age fields and timestamps", async t => {
  let body: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  for (const invalid of [
    { ...page, asOf: undefined }, { ...page, asOf: asOf.replace(".000", "") },
    { ...page, counts: undefined }, { ...page, extra: true },
    ...[
      undefined, [], { ...since, private: true }, { ...since, kind: "baseline" },
      { ...since, recordedAt: "2026-02-30T12:00:00.000Z" },
      { ...since, recordedAt: "2026-12-27T12:00:00.000+00:00" },
      { ...since, recordedAt: "2026-12-28T12:00:00.001Z" },
    ].map(value => ({ ...page, items: [{ ...row, since: value }] })),
  ]) {
    body = invalid;
    assert.deepEqual(await inventory.listOnboarding!(query, request), unavailable);
  }
});
