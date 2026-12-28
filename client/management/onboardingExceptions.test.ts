import assert from "node:assert/strict";
import { test } from "node:test";
import type { OnboardingItem, OnboardingQuery } from "../src/components/management/contracts.ts";
import { inventory, readConsoleSession } from "./inventory.ts";

const query = {
  q: "pc_", site: "site_1", stage: "planned", cursor: null, collection: "unflagged", review: "pending",
} as const satisfies OnboardingQuery;
const request = { scopeRevision: "rev-1", signal: new AbortController().signal };
const row = {
  id: "pc_01", name: "PC", siteId: "site_1", stage: "planned", generation: null,
  collectionOutage: false, reviewState: "pending",
} as const satisfies OnboardingItem;
const counts = {
  planned: { outage: 1, unflagged: 8 },
  awaiting: { outage: 0, unflagged: 1 },
  suspended: { outage: 0, unflagged: 0 },
};
const blocked = { reason: "identity", retry: "blocked", ownerId: "admin_1", mine: true } as const;
const ready = { reason: "network", retry: "ready", ownerId: "admin_2", mine: false } as const;
const scheduled = { reason: "installation", retry: "scheduled", ownerId: "admin_1", mine: true } as const;
const items = [null, blocked, ready, scheduled].map((exception, index) => ({
  ...row, id: `pc_0${index + 1}`, exception,
}));
const page = {
  scopeRevision: request.scopeRevision, total: items.length, items, nextCursor: null, counts,
  exceptionCounts: { none: 1, blocked: 1, ready: 1, scheduled: 1, mine: 2 },
};
const invalidQuery = { ok: false, error: { status: 400, code: "invalid-query" } };
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };

function onboardingUrl(input: unknown): URL {
  assert.ok(typeof input === "string");
  return new URL(input, "https://synthetic.invalid");
}

test("onboarding sends each exception filter with the review intersection and keeps aggregate counts", async t => {
  let body: unknown;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string) => Response.json(body));
  const selections = [
    ["all", items],
    ["none", items.slice(0, 1)],
    ["blocked", items.slice(1, 2)],
    ["ready", items.slice(2, 3)],
    ["scheduled", items.slice(3)],
    ["mine", [items[1], items[3]]],
  ] as const;
  for (const [index, [exception, selected]] of selections.entries()) {
    body = { ...page, total: selected.length, items: selected };
    assert.deepEqual(await inventory.listOnboarding!({ ...query, exception }, request), { ok: true, data: body });
    const url = onboardingUrl(fetch.mock.calls[index]!.arguments[0]);
    assert.equal(url.pathname, "/api/management/onboarding");
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      q: query.q, site: query.site, stage: query.stage, collection: query.collection, review: query.review, exception,
    });
    assert.equal(url.searchParams.getAll("exception").length, 1);
  }
});

test("onboarding rejects invalid exception filters before fetch", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(page));
  for (const [label, overrides] of Object.entries({
    "missing stage": { stage: null },
    "wrong stage": { stage: "awaiting" },
    "missing collection": { collection: undefined },
    "empty collection": { collection: "" },
    "age mixed in": { age: "all" },
    "empty exception": { exception: "" },
    "null exception": { exception: null },
    "unknown exception": { exception: "unknown" },
    "duplicate exception": { exception: "mine&exception=none" },
    "array exception": { exception: ["mine", "none"] },
  })) {
    assert.deepEqual(
      await inventory.listOnboarding!({ ...query, exception: "all", ...overrides } as OnboardingQuery, request),
      invalidQuery, label,
    );
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("onboarding checks exception aggregates, row membership and exact fields", async t => {
  let body: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  const aggregate = page.exceptionCounts;
  const selected = (exception: unknown) => ({ ...page, total: 1, items: [{ ...items[1], exception }] });
  const blockedQuery = { ...query, exception: "blocked" } as const;
  for (const [label, invalid] of Object.entries({
    "missing counts": { ...selected(blocked), exceptionCounts: undefined },
    "extra count": { ...selected(blocked), exceptionCounts: { ...aggregate, all: 4 } },
    "negative count": { ...selected(blocked), exceptionCounts: { ...aggregate, none: -1 } },
    "fractional count": { ...selected(blocked), exceptionCounts: { ...aggregate, ready: 1.5 } },
    "string count": { ...selected(blocked), exceptionCounts: { ...aggregate, ready: "1" } },
    "unsafe count": { ...selected(blocked), exceptionCounts: { ...aggregate, none: Number.MAX_SAFE_INTEGER + 1 } },
    "unsafe sum": { ...selected(blocked), exceptionCounts: { ...aggregate, none: Number.MAX_SAFE_INTEGER } },
    "collection bound": { ...selected(blocked), exceptionCounts: { ...aggregate, none: 6 } },
    "mine exceeds active": { ...selected(blocked), exceptionCounts: { ...aggregate, mine: 4 } },
    "mine below page": { ...selected(blocked), exceptionCounts: { ...aggregate, mine: 0 } },
    "total disagrees with bucket": { ...selected(blocked), exceptionCounts: { ...aggregate, blocked: 2 } },
    "missing exception": selected(undefined),
    "wrong bucket": selected(ready),
    "bad reason": selected({ ...blocked, reason: "unknown" }),
    "bad retry": selected({ ...blocked, retry: "none" }),
    "bad owner": selected({ ...blocked, ownerId: "" }),
    "bad mine": selected({ ...blocked, mine: "true" }),
    "private field": selected({ ...blocked, revision: "a".repeat(64) }),
    "wrong review": { ...selected(blocked), items: [{ ...items[1], reviewState: "approved" }] },
  })) {
    body = invalid;
    assert.deepEqual(await inventory.listOnboarding!(blockedQuery, request), unavailable, label);
  }

  body = { ...page, exceptionCounts: { ...aggregate, blocked: 0, ready: 2 } };
  assert.deepEqual(await inventory.listOnboarding!({ ...query, exception: "all" }, request), unavailable);
  body = { ...selected({ ...blocked, mine: false }), exceptionCounts: { ...aggregate, mine: 1 } };
  assert.deepEqual(await inventory.listOnboarding!({ ...query, exception: "mine" }, request), unavailable);
});

test("onboarding applies the exception aggregate to a synthetic 20+1 cursor", async t => {
  const cursor = "synthetic-next";
  const first = {
    ...page, total: 21, nextCursor: cursor,
    items: Array.from({ length: 20 }, (_, index) => ({
      ...row, id: `pc_${String(index + 1).padStart(2, "0")}`, exception: blocked,
    })),
    counts: { ...counts, planned: { outage: 0, unflagged: 23 } },
    exceptionCounts: { none: 2, blocked: 21, ready: 0, scheduled: 0, mine: 21 },
  };
  const last = { ...first, items: [{ ...row, id: "pc_21", exception: blocked }], nextCursor: null };
  let body: unknown = first;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string) => Response.json(body));
  const filters = { ...query, exception: "mine" } as const;
  assert.deepEqual(await inventory.listOnboarding!(filters, request), { ok: true, data: first });
  body = last;
  assert.deepEqual(await inventory.listOnboarding!({ ...filters, cursor }, request), { ok: true, data: last });
  const url = onboardingUrl(fetch.mock.calls[1]!.arguments[0]);
  assert.equal(url.searchParams.get("cursor"), cursor);
  assert.equal(url.searchParams.get("exception"), "mine");
  body = { ...last, nextCursor: cursor };
  assert.deepEqual(await inventory.listOnboarding!({ ...filters, cursor }, request), unavailable);
});

test("onboarding keeps legacy replies and rejects mixed legacy and exception fields", async t => {
  const legacy = { scopeRevision: request.scopeRevision, total: 1, items: [row], nextCursor: null, counts };
  let body: unknown = legacy;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string) => Response.json(body));
  assert.deepEqual(await inventory.listOnboarding!(query, request), { ok: true, data: legacy });
  assert.equal(onboardingUrl(fetch.mock.calls[0]!.arguments[0]).searchParams.has("exception"), false);
  assert.deepEqual(await inventory.listOnboarding!({ ...query, exception: "all" }, request), unavailable);
  body = { ...legacy, exceptionCounts: page.exceptionCounts };
  assert.deepEqual(await inventory.listOnboarding!(query, request), unavailable);
  body = { ...legacy, items: [{ ...row, exception: null }] };
  assert.deepEqual(await inventory.listOnboarding!(query, request), unavailable);
});

test("console session keeps the queue capability separate from the legacy detail capability", async t => {
  const revision = "d".repeat(32);
  const headers = { "X-Rete-Session-Revision": revision, "X-Rete-Session-Remaining-Ms": "1800000" };
  const admin = {
    scopeRevision: request.scopeRevision, principal: { id: "admin_1", role: "admin" },
    enrollmentExceptionSupported: true,
  };
  let body: unknown;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string) => Response.json(body, { headers }));
  for (const fixture of [admin, { ...admin, onboardingExceptionSupported: true }]) {
    body = fixture;
    const session = await readConsoleSession(request.signal);
    assert.deepEqual(session.result, { ok: true, data: fixture });
    assert.equal(session.revision, revision);
    assert.equal(fetch.mock.calls.at(-1)!.arguments[0], "/api/management/me");
  }
});
