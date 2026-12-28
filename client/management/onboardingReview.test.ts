import assert from "node:assert/strict";
import { test } from "node:test";
import type { OnboardingItem, OnboardingQuery } from "../src/components/management/contracts.ts";
import { inventory } from "./inventory.ts";

const query = {
  q: "", site: null, stage: "planned", cursor: null, collection: "unflagged", review: "pending",
} as const satisfies OnboardingQuery;
const request = { scopeRevision: "rev-1", signal: new AbortController().signal };
const row = {
  id: "pc_01", name: "PC", siteId: "site", stage: "planned", generation: null,
  collectionOutage: false, reviewState: "pending",
} as const satisfies OnboardingItem;
const page = {
  scopeRevision: request.scopeRevision, total: 1, items: [row], nextCursor: null,
  counts: {
    planned: { outage: 1, unflagged: 4 },
    awaiting: { outage: 0, unflagged: 1 },
    suspended: { outage: 0, unflagged: 0 },
  },
};
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };

test("onboarding sends explicit review and rejects invalid combinations before fetch", async t => {
  const filters: OnboardingQuery = { ...query };
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string) => Response.json(page));
  assert.deepEqual(await inventory.listOnboarding!(filters, request), { ok: true, data: page });
  assert.equal(fetch.mock.calls[0].arguments[0],
    "/api/management/onboarding?stage=planned&collection=unflagged&review=pending");
  for (const invalid of [
    { ...query, stage: null }, { ...query, stage: "awaiting" }, { ...query, collection: undefined },
    { ...query, collection: "" }, { ...query, age: "all" },
    { ...query, review: "" }, { ...query, review: "pending&review=approved" }, { ...query, review: null },
  ]) {
    assert.deepEqual(await inventory.listOnboarding!(invalid as OnboardingQuery, request),
      { ok: false, error: { status: 400, code: "invalid-query" } });
  }
  assert.equal(fetch.mock.callCount(), 1);
});

test("onboarding validates review membership, exact fields and collection count bounds", async t => {
  let body: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  const states = ["missing", "pending", "approved", "revoked"] as const;
  const rows = states.map((reviewState, index) => ({ ...row, id: `pc_0${index + 1}`, reviewState }));
  body = { ...page, total: rows.length, items: rows };
  assert.deepEqual(await inventory.listOnboarding!({ ...query, review: "all" }, request), { ok: true, data: body });
  body = { ...page, total: 0, items: [] };
  assert.deepEqual(await inventory.listOnboarding!(query, request), { ok: true, data: body });

  for (const invalid of [
    { ...page, counts: undefined }, { ...page, candidate: true },
    { ...page, counts: { ...page.counts, planned: { outage: 5, unflagged: 0 } } },
    { ...page, total: 5, items: Array.from({ length: 5 }, (_, index) => ({ ...row, id: `pc_0${index + 1}` })) },
    ...[undefined, null, "", "all", "approved", "unknown"].map(reviewState =>
      ({ ...page, items: [{ ...row, reviewState }] })),
    { ...page, items: [{ ...row, fingerprint: "synthetic" }] },
    { ...page, items: [{ ...row, collectionOutage: true }] },
  ]) {
    body = invalid;
    assert.deepEqual(await inventory.listOnboarding!(query, request), unavailable);
  }
  body = page;
  assert.deepEqual(await inventory.listOnboarding!({ ...query, review: "all" }, request), unavailable);
});

test("legacy onboarding omits review and only accepts legacy row fields", async t => {
  const legacyQuery = { ...query, review: undefined };
  const { reviewState, ...legacyRow } = row;
  const legacyPage = { ...page, total: 4, items: Array.from({ length: 4 }, (_, index) =>
    ({ ...legacyRow, id: `pc_0${index + 1}` })),
  };
  let body: unknown = legacyPage;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string) => Response.json(body));
  assert.deepEqual(await inventory.listOnboarding!(legacyQuery, request), { ok: true, data: legacyPage });
  assert.equal(fetch.mock.calls[0].arguments[0], "/api/management/onboarding?stage=planned&collection=unflagged");
  body = { ...legacyPage, items: legacyPage.items.map(item => ({ ...item, reviewState })) };
  assert.deepEqual(await inventory.listOnboarding!(legacyQuery, request), unavailable);
});
