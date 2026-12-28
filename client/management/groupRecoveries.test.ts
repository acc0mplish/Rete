import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  GroupRecoveriesPage, GroupRecoveriesQuery, GroupRecoveryItem,
} from "../src/components/management/contracts.ts";
import { groupChangesPath } from "./groupChanges.ts";
import { groupHealthPath } from "./groupHealth.ts";
import { groupRecoveriesPath, validGroupRecoveriesPage } from "./groupRecoveries.ts";
import { inventory } from "./inventory.ts";

const query: GroupRecoveriesQuery = { siteId: " 서울 본사 ", groupId: null, phase: null, device: null };
const asOf = "2026-12-28T12:00:00.000Z";
const from = "2026-12-27T12:00:00.000Z";
const firstAt = "2026-12-28T11:57:00.000Z";
const observing: GroupRecoveryItem = {
  id: "device-a", generation: 1, lastReportAt: firstAt,
  recovery: { phase: "observing", previousAt: "2026-12-27T11:00:00.000Z", firstAt, confirmedAt: null },
};
const confirmed: GroupRecoveryItem = {
  ...observing, id: "device-b", lastReportAt: asOf,
  recovery: { ...observing.recovery, phase: "confirmed", confirmedAt: firstAt },
};
const page: GroupRecoveriesPage = {
  ...query, scopeRevision: "scope", asOf, from,
  counts: { observing: 1, confirmed: 1 }, items: [observing, confirmed],
};

test("group reads share Unicode site validation and preserve site IDs", () => {
  const paths = (siteId: string) => [
    groupHealthPath({ ...query, siteId }),
    groupChangesPath({ ...query, siteId, field: null }),
    groupRecoveriesPath({ ...query, siteId }),
  ];
  for (const siteId of [query.siteId, "𐐀".repeat(64), "e\u0301 1_가-"]) {
    for (const path of paths(siteId)) {
      assert.ok(path);
      assert.equal(new URLSearchParams(path.split("?")[1]).get("site"), siteId);
    }
  }
  for (const siteId of ["", "  ", "a\nb", "a/b", "𐐀".repeat(65)]) {
    assert.deepEqual(paths(siteId), [null, null, null]);
  }
  for (const filters of [{ device: "한글" }, { phase: "" }, { groupId: "A".repeat(64) }]) {
    assert.equal(groupRecoveriesPath({ ...query, ...filters } as GroupRecoveriesQuery), null);
  }
});

test("group recoveries checks time boundaries and retains the original confirmation", () => {
  assert.equal(validGroupRecoveriesPage(page, query), true);
  assert.equal(validGroupRecoveriesPage({
    ...page, items: [observing, { ...confirmed, recovery: { ...confirmed.recovery, confirmedAt: asOf } }],
  }, query), true);
  for (const row of [
    { ...observing, lastReportAt: asOf },
    { ...observing, lastReportAt: "2026-12-28T12:00:00.001Z" },
    { ...observing, recovery: { ...observing.recovery, previousAt: "2026-12-28T11:54:00.000Z" } },
    { ...observing, lastReportAt: "2026-12-28T11:56:59.999Z",
      recovery: { ...observing.recovery, firstAt: "2026-12-28T11:56:59.999Z" } },
    { ...confirmed, recovery: { ...confirmed.recovery, firstAt: from, confirmedAt: from } },
    { ...confirmed, recovery: { ...confirmed.recovery, confirmedAt: "2026-12-28T11:56:59.999Z" } },
    { ...confirmed, lastReportAt: firstAt, recovery: { ...confirmed.recovery, confirmedAt: asOf } },
    { ...confirmed, recovery: { ...confirmed.recovery, confirmedAt: "2026-12-28T12:00:00Z" } },
  ]) {
    const items = row.id === observing.id ? [row, confirmed] : [observing, row];
    assert.equal(validGroupRecoveriesPage({ ...page, items }, query), false, JSON.stringify(row));
  }
});

test("group recoveries checks exact keys, query echoes, counts, limit and ordering", () => {
  const rows = Array.from({ length: 20 }, (_, index) => ({
    ...observing, id: "device-" + String(index).padStart(2, "0"),
  }));
  const limited = { ...page, counts: { observing: 21, confirmed: 1 }, items: rows };
  assert.equal(validGroupRecoveriesPage(limited, query), true);
  const filtered = { ...query, phase: "confirmed", device: confirmed.id } as const;
  const match = { ...page, ...filtered, counts: { observing: 0, confirmed: 1 }, items: [confirmed] };
  assert.equal(validGroupRecoveriesPage(match, filtered), true);
  assert.equal(validGroupRecoveriesPage({ ...match, counts: page.counts }, filtered), false);
  assert.equal(validGroupRecoveriesPage({ ...match, items: [{ ...confirmed, id: "wrong" }] }, filtered), false);
  for (const invalid of [
    { ...page, extra: true }, { ...page, siteId: query.siteId.trim() },
    { ...page, groupId: "a".repeat(64) }, { ...page, phase: "observing" }, { ...page, device: confirmed.id },
    { ...page, from: asOf }, { ...page, counts: { ...page.counts, extra: 0 } },
    { ...page, counts: { observing: 2, confirmed: 0 } },
    { ...page, items: [confirmed, observing] },
    { ...page, items: [observing, { ...confirmed, id: observing.id }] },
    { ...page, items: [{ ...observing, generation: 0 }, confirmed] },
    { ...page, items: [observing, { ...confirmed, extra: true }] },
    { ...page, items: [observing, { ...confirmed, recovery: { ...confirmed.recovery, extra: true } }] },
    { ...limited, items: [...rows, confirmed] },
    { ...limited, items: rows.slice(1) },
    { ...limited, items: [...rows].reverse() },
    { ...limited, items: [...rows.slice(0, -1), {
      ...rows[19], lastReportAt: asOf, recovery: { ...observing.recovery, firstAt: asOf },
    }] },
  ]) {
    assert.equal(validGroupRecoveriesPage(invalid, query), false, JSON.stringify(invalid));
  }
});

test("group recoveries forwards scope revision, filters and late authorization errors", async t => {
  const getGroupRecoveries = inventory.getGroupRecoveries!;
  const filters = { ...query, groupId: "a".repeat(64), phase: "confirmed", device: confirmed.id } as const;
  const data = { ...page, ...filters, counts: { observing: 0, confirmed: 1 }, items: [confirmed] };
  let controller = new AbortController();
  let response = Response.json(data);
  let abort = false;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _options: RequestInit) => {
    if (abort) controller.abort();
    return response;
  });
  const read = () => getGroupRecoveries(filters, { scopeRevision: page.scopeRevision, signal: controller.signal });
  assert.deepEqual(await read(), { ok: true, data });
  assert.deepEqual(fetch.mock.calls[0]?.arguments, [
    "/api/management" + groupRecoveriesPath(filters),
    {
      credentials: "same-origin", cache: "no-store", redirect: "error", mode: "same-origin",
      signal: controller.signal, headers: new Headers({ Accept: "application/json", "X-Rete-Scope-Revision": "scope" }),
    },
  ]);
  response = Response.json({ ...data, scopeRevision: "other" });
  assert.deepEqual(await read(), { ok: false, error: { status: 403, code: "forbidden" } });
  response = Response.json({}, { status: 404 });
  assert.deepEqual(await read(), { ok: false, error: { status: 404, code: "not-found" } });
  abort = true;
  for (const [status, code] of [[401, "unauthenticated"], [403, "forbidden"]] as const) {
    controller = new AbortController();
    response = new Response(null, { status });
    assert.deepEqual(await read(), { ok: false, error: { status, code } });
  }
  for (const result of [Response.json(data), Response.json({}, { status: 404 })]) {
    controller = new AbortController();
    response = result;
    await assert.rejects(read(), { name: "AbortError" });
  }
});

const collectionQuery = {
  ...query, groupId: "a".repeat(64), phase: "confirmed", device: confirmed.id, includeCollection: true,
} as const satisfies GroupRecoveriesQuery;
const filteredPage: GroupRecoveriesPage = {
  ...page, groupId: collectionQuery.groupId, phase: collectionQuery.phase, device: collectionQuery.device,
  counts: { observing: 0, confirmed: 1 }, items: [confirmed],
};
const outagePage: GroupRecoveriesPage = {
  ...filteredPage, counts: { observing: 0, confirmed: 0 }, items: [],
  collectionOutage: { lastConfirmedAt: asOf },
};

test("group recoveries only serializes the true collection opt-in", () => {
  const path = groupRecoveriesPath(collectionQuery);
  assert.ok(path?.startsWith("/group-recoveries?"));
  assert.deepEqual(Object.fromEntries(new URLSearchParams(path?.split("?")[1])), {
    site: query.siteId, group: collectionQuery.groupId, phase: "confirmed", device: confirmed.id, collection: "1",
  });
  assert.equal(new URLSearchParams(groupRecoveriesPath(query)?.split("?")[1]).has("collection"), false);
  for (const flag of [false, null, 0, 1, "", "1", "true", []]) {
    assert.equal(groupRecoveriesPath({ ...query, includeCollection: flag as unknown as true }), null);
  }
});

test("group recoveries enforces exact collection response keys, timestamps and empty outage results", () => {
  for (const valid of [
    { ...filteredPage, collectionOutage: null },
    outagePage,
    { ...outagePage, collectionOutage: { lastConfirmedAt: null } },
    { ...outagePage, collectionOutage: { lastConfirmedAt: "2026-12-26T09:00:00.000Z" } },
  ]) {
    assert.equal(validGroupRecoveriesPage(valid, collectionQuery), true);
  }
  const legacyQuery = { ...query, groupId: collectionQuery.groupId, phase: collectionQuery.phase, device: confirmed.id };
  assert.equal(validGroupRecoveriesPage(filteredPage, legacyQuery), true);
  for (const unexpected of [null, outagePage.collectionOutage]) {
    assert.equal(validGroupRecoveriesPage({ ...filteredPage, collectionOutage: unexpected }, legacyQuery), false);
  }
  for (const invalid of [
    filteredPage,
    { ...outagePage, includeCollection: true },
    { ...outagePage, collectionOutage: undefined },
    { ...outagePage, collectionOutage: false },
    { ...outagePage, collectionOutage: [] },
    { ...outagePage, collectionOutage: {} },
    { ...outagePage, collectionOutage: { lastConfirmedAt: asOf, reason: "synthetic" } },
    ...[0, "", "2026-12-28T12:00:00Z", "2026-02-30T12:00:00.000Z", "2026-12-28T12:00:00.001Z"].map(
      lastConfirmedAt => ({ ...outagePage, collectionOutage: { lastConfirmedAt } }),
    ),
    { ...outagePage, counts: { observing: 1, confirmed: 0 } },
    { ...outagePage, counts: { observing: 0, confirmed: 1 } },
    { ...outagePage, items: [confirmed] },
    { ...filteredPage, collectionOutage: { lastConfirmedAt: asOf } },
  ]) {
    assert.equal(validGroupRecoveriesPage(invalid, collectionQuery), false, JSON.stringify(invalid));
  }
});

test("group recovery adapter forwards collection opt-in and rejects invalid queries and responses without retry", async t => {
  const getGroupRecoveries = inventory.getGroupRecoveries!;
  const options = { scopeRevision: page.scopeRevision, signal: new AbortController().signal };
  let payload: unknown = outagePage;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _options: RequestInit) => Response.json(payload));

  assert.deepEqual(await getGroupRecoveries({ ...query, includeCollection: false as unknown as true }, options),
    { ok: false, error: { status: 400, code: "invalid-query" } });
  assert.equal(fetch.mock.callCount(), 0);

  assert.deepEqual(await getGroupRecoveries(collectionQuery, options), { ok: true, data: outagePage });
  assert.equal(fetch.mock.callCount(), 1);
  const [url, init] = fetch.mock.calls[0]!.arguments;
  assert.ok(typeof url === "string");
  const request = new URL(url, "https://example.invalid");
  assert.equal(request.pathname, "/api/management/group-recoveries");
  assert.deepEqual(request.searchParams.getAll("collection"), ["1"]);
  assert.ok(init !== undefined);
  assert.equal(new Headers(init.headers).get("X-Rete-Scope-Revision"), page.scopeRevision);

  const rejected = [
    { query: collectionQuery, payload: filteredPage },
    { query: collectionQuery, payload: { ...outagePage, includeCollection: true } },
    { query: collectionQuery, payload: { ...filteredPage, collectionOutage: { lastConfirmedAt: asOf } } },
    { query, payload: { ...page, collectionOutage: null } },
  ];
  for (const entry of rejected) {
    payload = entry.payload;
    const before = fetch.mock.callCount();
    assert.deepEqual(await getGroupRecoveries(entry.query, options),
      { ok: false, error: { status: 503, code: "unavailable" } });
    assert.equal(fetch.mock.callCount(), before + 1);
  }
});

const impactQuery = {
  ...query, groupId: collectionQuery.groupId, phase: "confirmed", includeCollection: true, includeImpact: true,
} as const satisfies GroupRecoveriesQuery;
const { includeImpact: _includeImpact, ...collectionOnlyQuery } = impactQuery;
const impact = { total: 20, normal: 19, delayed: 1, longUnreported: 0, never: 0, suspended: 0, pending: 0 };
const impactPage: GroupRecoveriesPage = {
  ...page, groupId: impactQuery.groupId, phase: impactQuery.phase,
  items: [confirmed], collectionOutage: null, impact,
};
const blockedImpactPage: GroupRecoveriesPage = {
  ...impactPage, counts: { observing: 0, confirmed: 0 }, items: [],
  collectionOutage: { lastConfirmedAt: asOf }, impact: null,
};

test("impact opt-in is last and requires collection without a device", () => {
  const path = groupRecoveriesPath(impactQuery);
  assert.ok(path);
  assert.deepEqual([...new URLSearchParams(path.split("?")[1])], [
    ["site", query.siteId], ["group", impactQuery.groupId], ["phase", "confirmed"], ["collection", "1"], ["impact", "1"],
  ]);
  assert.ok(groupRecoveriesPath(impactQuery)?.endsWith("&impact=1"));
  assert.equal(new URLSearchParams(groupRecoveriesPath(collectionOnlyQuery)?.split("?")[1]).has("impact"), false);
  assert.equal(new URLSearchParams(groupRecoveriesPath(query)?.split("?")[1]).has("impact"), false);

  for (const flag of [undefined, null, false, 1, "1", []]) {
    assert.equal(groupRecoveriesPath({ ...impactQuery, includeImpact: flag as unknown as true }), null);
  }
  assert.equal(groupRecoveriesPath({ ...query, includeImpact: true }), null);
  assert.equal(groupRecoveriesPath({ ...collectionQuery, includeImpact: true }), null);
});

test("impact response requires exact keys, safe counts and consistency with recovery and collection", () => {
  const { impact: _impact, ...collectionOnlyPage } = impactPage;
  assert.equal(validGroupRecoveriesPage(collectionOnlyPage, collectionOnlyQuery), true);
  assert.equal(validGroupRecoveriesPage(impactPage, impactQuery), true);
  assert.equal(validGroupRecoveriesPage(blockedImpactPage, impactQuery), true);
  assert.equal(validGroupRecoveriesPage(impactPage, collectionOnlyQuery), false);
  assert.equal(validGroupRecoveriesPage({ ...page, impact }, query), false);
  assert.equal(validGroupRecoveriesPage(collectionOnlyPage, impactQuery), false);
  assert.equal(validGroupRecoveriesPage({ ...impactPage, includeImpact: true }, impactQuery), false);

  const { pending: _pending, ...missingBucket } = impact;
  for (const invalid of [
    undefined, null, [], { ...impact, extra: 0 }, missingBucket,
    { ...impact, total: 21 },
    { ...impact, normal: 1, delayed: 19 },
    ...[-1, 0.5, "1", NaN, Infinity, Number.MAX_SAFE_INTEGER + 1].map(delayed => ({ ...impact, delayed })),
  ]) {
    assert.equal(validGroupRecoveriesPage({ ...impactPage, impact: invalid }, impactQuery), false);
  }
  assert.equal(validGroupRecoveriesPage({ ...blockedImpactPage, impact }, impactQuery), false);
  assert.equal(validGroupRecoveriesPage({ ...blockedImpactPage, impact: undefined }, impactQuery), false);
});

test("impact adapter rejects invalid opt-in locally and preserves server errors without retry", async t => {
  const getGroupRecoveries = inventory.getGroupRecoveries!;
  const options = { scopeRevision: page.scopeRevision, signal: new AbortController().signal };
  let response = Response.json(impactPage);
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _options: RequestInit) => response);
  assert.deepEqual(await getGroupRecoveries({ ...collectionQuery, includeImpact: true }, options),
    { ok: false, error: { status: 400, code: "invalid-query" } });
  assert.equal(fetch.mock.callCount(), 0);

  const read = () => getGroupRecoveries(impactQuery, options);
  assert.deepEqual(await read(), { ok: true, data: impactPage });
  assert.equal(fetch.mock.calls[0]?.arguments[0], "/api/management" + groupRecoveriesPath(impactQuery));
  response = Response.json({ ...impactPage, impact: { ...impact, total: 21 } });
  assert.deepEqual(await read(), { ok: false, error: { status: 503, code: "unavailable" } });
  assert.equal(fetch.mock.callCount(), 2);

  for (const [status, code] of [[401, "unauthenticated"], [403, "forbidden"], [503, "unavailable"]] as const) {
    response = new Response(null, { status });
    const before = fetch.mock.callCount();
    assert.deepEqual(await read(), { ok: false, error: { status, code } });
    assert.equal(fetch.mock.callCount(), before + 1);
  }
});
