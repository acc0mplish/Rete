import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  RetiredInstallation, RetiredPage, RetiredQuery,
} from "../src/components/management/contracts.ts";
import { inventory } from "./inventory.ts";

const request = { scopeRevision: "rev-1", signal: new AbortController().signal };
const query = { q: "pc", site: null, cursor: "next+/=", recovery: true, recoverySites: true } as const;
const retiredAt = "2026-12-27T00:00:00Z";
const row = {
  id: "pc_21",
  generation: 2,
  siteId: "Z",
  retiredAt,
  events: [{ kind: "retired", generation: 2, siteId: "Z", recordedAt: retiredAt }],
  recoveryAtRetirement: "pending",
} satisfies RetiredInstallation;
const site = { siteId: "Z", pending: 1, confirmed: 0, unknown: 0 };
const secondSite = { siteId: "a", pending: 20, confirmed: 0, unknown: 0 };
const page = {
  scopeRevision: request.scopeRevision,
  total: 21,
  nextCursor: null,
  items: [row],
  recovery: true,
  recoverySites: [site, secondSite],
} satisfies RetiredPage;
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };

test("listRetired sends the aggregate option with existing filters on a later page", async t => {
  const filters = {
    ...query,
    site: "Z",
    generation: 2,
    retiredFrom: "2026-12-26",
    retiredTo: "2026-12-27",
    recoveryState: "pending",
  } as const;
  const body = {
    ...page,
    generation: 2,
    recoveryState: "pending",
    recoverySites: [{ ...site, pending: 21, confirmed: 3, unknown: 2 }],
  } satisfies RetiredPage;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _init: RequestInit) =>
    Response.json(body));

  assert.deepEqual(await inventory.listRetired!(filters, request), { ok: true, data: body });
  assert.equal(fetch.mock.callCount(), 1);
  const [input, init] = fetch.mock.calls[0].arguments;
  const url = new URL(input, "https://rete.invalid");
  assert.equal(url.pathname, "/api/management/retired");
  const expected = { ...filters, generation: "2", recovery: "1", recoverySites: "1" };
  assert.equal(url.searchParams.size, Object.keys(expected).length);
  assert.deepEqual(Object.fromEntries(url.searchParams), expected);
  assert.equal(new Headers(init.headers).get("X-Rete-Scope-Revision"), request.scopeRevision);
  assert.equal(init.signal, request.signal);
});

test("listRetired rejects invalid aggregate requests before fetching", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(page));
  const invalid = [
    ...[undefined, false, null, "1", 1].map(recovery => ({ ...query, recovery })),
    ...[false, null, "1", 1, []].map(recoverySites => ({ ...query, recoverySites })),
  ];

  for (const filters of invalid) {
    assert.deepEqual(await inventory.listRetired!(filters as RetiredQuery, request), {
      ok: false, error: { status: 400, code: "invalid-query" },
    }, JSON.stringify(filters));
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("listRetired requires the aggregate field exactly when requested", async t => {
  const filters = { q: query.q, site: query.site, cursor: query.cursor, recovery: true } as const;
  const legacyPage = {
    scopeRevision: page.scopeRevision,
    total: page.total,
    nextCursor: page.nextCursor,
    items: page.items,
    recovery: page.recovery,
  };
  let body: unknown = legacyPage;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string) => Response.json(body));

  assert.deepEqual(await inventory.listRetired!(filters, request), { ok: true, data: legacyPage });
  assert.equal(new URL(fetch.mock.calls[0].arguments[0], "https://rete.invalid")
    .searchParams.has("recoverySites"), false);
  assert.deepEqual(await inventory.listRetired!(query, request), unavailable);
  body = page;
  assert.deepEqual(await inventory.listRetired!(filters, request), unavailable);
  assert.deepEqual(await inventory.listRetired!(query, request), { ok: true, data: page });
});

test("listRetired preserves candidates with no matches for the state filter and accepts no candidates", async t => {
  const filters = { ...query, cursor: null, recoveryState: "confirmed" } as const;
  const empty = { ...page, total: 0, items: [], recoveryState: "confirmed" } satisfies RetiredPage;
  let body: RetiredPage = empty;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));

  assert.deepEqual(await inventory.listRetired!(filters, request), { ok: true, data: empty });
  body = { ...empty, recoverySites: [] };
  assert.deepEqual(await inventory.listRetired!(filters, request), { ok: true, data: body });
  body = { ...empty, recoverySites: [{ ...secondSite, confirmed: 1 }] };
  assert.deepEqual(await inventory.listRetired!(filters, request), unavailable);
});

test("listRetired rejects malformed or inconsistent site aggregates", async t => {
  let body: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  const invalid = {
    nullAggregate: null,
    objectAggregate: { Z: site, a: secondSite },
    nullRow: [site, null],
    missingKey: [site, { siteId: "a", pending: 20, confirmed: 0 }],
    extraKey: [site, { ...secondSite, total: 20 }],
    blankSite: [{ ...site, siteId: " " }, secondSite],
    numericSite: [site, { ...secondSite, siteId: 1 }],
    wrongOrder: [secondSite, site],
    duplicateSite: [site, { ...secondSite, siteId: site.siteId }],
    negative: [site, { ...secondSite, pending: 21, confirmed: -1 }],
    fractional: [site, { ...secondSite, pending: 19.5, confirmed: 0.5 }],
    stringCount: [site, { ...secondSite, unknown: "0" }],
    unsafeCount: [site, { ...secondSite, pending: Number.MAX_SAFE_INTEGER + 1 }],
    zeroRow: [site, { ...secondSite, pending: 0 }, { ...secondSite, siteId: "b" }],
    wrongTotal: [site, { ...secondSite, pending: 19 }],
    missingPageSite: [{ ...secondSite, pending: 21 }],
    wrongPageState: [{ ...site, pending: 0, confirmed: 1 }, secondSite],
  };

  for (const [label, recoverySites] of Object.entries(invalid)) {
    body = { ...page, recoverySites };
    assert.deepEqual(await inventory.listRetired!(query, request), unavailable, label);
  }

  body = page;
  assert.deepEqual(await inventory.listRetired!({ ...query, site: "Z" }, request), unavailable);

  const secondRow = { ...row, id: "pc_22" };
  body = {
    ...page,
    total: 22,
    items: [row, secondRow],
    recoverySites: [site, { ...secondSite, pending: 21 }],
  };
  assert.deepEqual(await inventory.listRetired!(query, request), unavailable);
});

test("listRetired rejects unsafe sums even when the selected-state sum is valid", async t => {
  const filters = { ...query, recoveryState: "pending" } as const;
  let body: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  const max = Number.MAX_SAFE_INTEGER;

  for (const [label, recoverySites] of [
    ["row sum", [{ ...site, confirmed: max }, secondSite]],
    ["aggregate sum", [site, { ...secondSite, confirmed: max - secondSite.pending }]],
  ] as const) {
    body = { ...page, recoveryState: "pending", recoverySites };
    assert.deepEqual(await inventory.listRetired!(filters, request), unavailable, label);
  }
});
