import assert from "node:assert/strict";
import { test } from "node:test";
import type { OnboardingPage, OnboardingQuery } from "../src/components/management/contracts.ts";
import { inventory } from "./inventory.ts";

const query = {
  q: "", site: "site", stage: "planned", cursor: null, collection: "unflagged",
  exception: "blocked", reason: "identity", ownership: "mine",
} as const satisfies OnboardingQuery;
const request = { scopeRevision: "revision", signal: new AbortController().signal };
const row = {
  id: "pc_1", name: "PC", siteId: "site", stage: "planned", generation: null,
  collectionOutage: false,
  exception: { reason: "identity", retry: "blocked", ownerId: "admin", mine: true },
} as const;
const page = {
  scopeRevision: request.scopeRevision, total: 1, items: [row], nextCursor: null,
  ownership: query.ownership, reason: query.reason,
  counts: {
    planned: { outage: 0, unflagged: 7 },
    awaiting: { outage: 0, unflagged: 0 },
    suspended: { outage: 0, unflagged: 0 },
  },
  exceptionCounts: { none: 0, blocked: 1, ready: 1, scheduled: 1, mine: 3 },
} as const satisfies OnboardingPage;
const otherRow = { ...row, exception: { ...row.exception, ownerId: "other", mine: false } };
const otherPage = {
  ...page, ownership: "others", items: [otherRow], exceptionCounts: { ...page.exceptionCounts, mine: 0 },
} as const satisfies OnboardingPage;
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };

test("onboarding sends one ownership parameter and retains counts across reason and status filters", async t => {
  let body: OnboardingPage;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string) => Response.json(body));
  for (const candidate of [page, otherPage]) {
    body = candidate;
    const filters = { ...query, ownership: candidate.ownership };
    assert.deepEqual(await inventory.listOnboarding!(filters, request), { ok: true, data: candidate });
    const url = new URL(fetch.mock.calls.at(-1)!.arguments[0], "https://synthetic.invalid");
    assert.equal(url.pathname, "/api/management/onboarding");
    assert.deepEqual(url.searchParams.getAll("ownership"), [candidate.ownership]);
    assert.equal(url.searchParams.get("reason"), query.reason);
    assert.equal(url.searchParams.get("exception"), query.exception);
  }
});

test("onboarding rejects invalid ownership combinations before fetch", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(page));
  const { reason: _reason, ...filters } = query;
  for (const [label, overrides] of Object.entries({
    undefined: { ownership: undefined },
    null: { ownership: null },
    empty: { ownership: "" },
    whitespace: { ownership: " mine " },
    unknown: { ownership: "all" },
    duplicate: { ownership: "mine&ownership=others" },
    array: { ownership: ["mine", "others"] },
    "missing exception": { exception: undefined },
    "mine exception": { exception: "mine" },
    "none exception": { exception: "none" },
    "missing collection": { collection: undefined },
    "wrong stage": { stage: "awaiting" },
  })) {
    assert.deepEqual(
      await inventory.listOnboarding!({ ...filters, ...overrides } as OnboardingQuery, request),
      { ok: false, error: { status: 400, code: "invalid-query" } }, label,
    );
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("onboarding rejects invalid ownership echoes, rows and aggregates", async t => {
  let body: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  for (const [label, candidate] of Object.entries({
    "missing echo": { ...page, ownership: undefined },
    "null echo": { ...page, ownership: null },
    "wrong echo": { ...page, ownership: "others" },
    "missing row exception": { ...page, items: [{ ...row, exception: undefined }] },
    "unconfigured row": { ...page, items: [{ ...row, exception: null }] },
    "other owner's row": { ...page, items: [otherRow] },
    "positive none": { ...page, exceptionCounts: { ...page.exceptionCounts, none: 1 } },
    "mine below active": { ...page, exceptionCounts: { ...page.exceptionCounts, mine: 2 } },
    "collection bound": { ...page, exceptionCounts: { ...page.exceptionCounts, ready: 6, mine: 8 } },
  })) {
    body = candidate;
    assert.deepEqual(await inventory.listOnboarding!(query, request), unavailable, label);
  }
  const others = { ...query, ownership: "others" } as const;
  body = { ...otherPage, items: [row] };
  assert.deepEqual(await inventory.listOnboarding!(others, request), unavailable);
  body = { ...otherPage, exceptionCounts: { ...otherPage.exceptionCounts, mine: 1 } };
  assert.deepEqual(await inventory.listOnboarding!(others, request), unavailable);
});

test("onboarding preserves legacy mine filtering and rejects unsolicited ownership", async t => {
  const { ownership: _queryOwnership, ...filters } = query;
  const { ownership: _pageOwnership, ...legacy } = page;
  const legacyReply = { ...legacy, exceptionCounts: { none: 0, blocked: 1, ready: 0, scheduled: 0, mine: 1 } };
  let body: unknown = legacyReply;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string) => Response.json(body));
  const legacyQuery = { ...filters, exception: "mine" } as const;
  assert.deepEqual(await inventory.listOnboarding!(legacyQuery, request), { ok: true, data: legacyReply });
  assert.equal(new URL(fetch.mock.calls[0]!.arguments[0], "https://synthetic.invalid").searchParams.has("ownership"), false);
  body = { ...legacyReply, ownership: "mine" };
  assert.deepEqual(await inventory.listOnboarding!(legacyQuery, request), unavailable);
});
