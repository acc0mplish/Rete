import assert from "node:assert/strict";
import { test } from "node:test";
import { inventory } from "./inventory.ts";
import { validRetiredDates, validRetiredPage } from "./retired.ts";
import type { RetiredPage } from "../src/components/management/contracts.ts";

const request = { scopeRevision: "rev-1", signal: new AbortController().signal };
const query = { q: "PC", site: "site 1", cursor: null };
const day = "2024-02-29";
const bounds = { ...query, retiredFrom: day, retiredTo: day };
const first = "2024-02-28T15:00:00.000Z";
const last = "2024-02-29T14:59:59.999Z";

function page(retiredAt: string): RetiredPage {
  return {
    scopeRevision: request.scopeRevision, total: 1, nextCursor: null,
    items: [{
      id: "pc_1", generation: 2, siteId: query.site, retiredAt,
      events: [
        { kind: "retired", generation: 2, siteId: query.site, recordedAt: retiredAt },
        { kind: "registered", generation: 1, siteId: "prior", recordedAt: "2023-01-01T00:00:00Z" },
      ],
    }],
  };
}

test("retired date validation accepts real Gregorian dates and rejects invalid requests before fetch", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(page(first)));
  for (const invalid of [
    ...["", " 2024-02-29", "2024-02-29\n", "2024-2-29", "2024-04-31",
      "2023-02-29", "1900-02-29", "0000-01-01", "10000-01-01"].flatMap(date => [
      { ...query, retiredFrom: date }, { ...query, retiredTo: date },
    ]),
    { ...bounds, retiredTo: "2024-02-28" },
  ]) {
    assert.equal(validRetiredDates(invalid), false);
    assert.equal(validRetiredPage(page(first), invalid), false);
    assert.deepEqual(await inventory.listRetired!(invalid, request),
      { ok: false, error: { status: 400, code: "invalid-query" } });
  }
  assert.equal(fetch.mock.callCount(), 0);
  for (const date of ["0001-01-01", "0096-02-29", "2000-02-29", day, "9999-12-31"]) {
    assert.equal(validRetiredDates({ retiredFrom: date, retiredTo: date }), true);
  }
});

test("retired pages enforce both inclusive KST boundaries and retain earlier history", async t => {
  let body = page(first);
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string) => Response.json(body));
  for (const retiredAt of [first, last]) {
    body = page(retiredAt);
    assert.deepEqual(await inventory.listRetired!(bounds, request), { ok: true, data: body });
  }
  for (const retiredAt of ["2024-02-28T14:59:59.999Z", "2024-02-29T15:00:00.000Z"]) {
    body = page(retiredAt);
    assert.deepEqual(await inventory.listRetired!(bounds, request),
      { ok: false, error: { status: 503, code: "unavailable" } });
  }
  assert.equal(fetch.mock.calls[0].arguments[0],
    "/api/management/retired?q=PC&site=site+1&retiredFrom=2024-02-29&retiredTo=2024-02-29");
});

test("retired requests send only the supplied date bound", async t => {
  let body = page("2024-02-29T15:00:00.000Z");
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string) => Response.json(body));
  assert.equal((await inventory.listRetired!({ ...query, retiredFrom: day }, request)).ok, true);
  body = page("2024-02-28T14:59:59.999Z");
  assert.equal((await inventory.listRetired!({ ...query, retiredTo: day }, request)).ok, true);
  assert.deepEqual(fetch.mock.calls.map(call => call.arguments[0]), [
    "/api/management/retired?q=PC&site=site+1&retiredFrom=2024-02-29",
    "/api/management/retired?q=PC&site=site+1&retiredTo=2024-02-29",
  ]);
});

test("retired response validation uses the same snapshot as the sent URL", async t => {
  const mutableQuery = { ...bounds };
  const body = page(first);
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string) => {
    await Promise.resolve();
    mutableQuery.q = "different";
    mutableQuery.retiredFrom = "2024-03-01";
    return Response.json(body);
  });
  assert.deepEqual(await inventory.listRetired!(mutableQuery, request), { ok: true, data: body });
  assert.equal(fetch.mock.calls[0].arguments[0],
    "/api/management/retired?q=PC&site=site+1&retiredFrom=2024-02-29&retiredTo=2024-02-29");
});
