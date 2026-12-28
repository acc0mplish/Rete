import assert from "node:assert/strict";
import { test } from "node:test";
import type { GroupBreakdownRow, GroupHealth, GroupHealthQuery } from "../src/components/management/contracts.ts";
import { inventory } from "./inventory.ts";

const getGroupHealth = inventory.getGroupHealth!;
const siteQuery = { siteId: "site a", groupId: null };
const compareQuery = { ...siteQuery, includeBreakdown: true } satisfies GroupHealthQuery;
const request = { scopeRevision: "test-revision", signal: new AbortController().signal };
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };
const invalidQuery = { ok: false, error: { status: 400, code: "invalid-query" } };

const zeroReports = { suspended: 0, outage: 0, pending: 0, never: 0, delayed: 0, longUnreported: 0, normal: 0 };
const zeroVersions = { below: 0, met: 0, unknown: 0, unconfigured: 0 };
const first = {
  groupId: "0".repeat(64), total: 5,
  reports: { ...zeroReports, suspended: 1, outage: 1, pending: 1, normal: 2 },
  versions: { ...zeroVersions, below: 1, met: 1 },
} satisfies GroupBreakdownRow;
const second = {
  groupId: "a".repeat(64), total: 4,
  reports: { ...zeroReports, never: 1, delayed: 1, longUnreported: 1, normal: 1 },
  versions: { ...zeroVersions, unknown: 1 },
} satisfies GroupBreakdownRow;
const unassigned = {
  groupId: null, total: 1, reports: { ...zeroReports, normal: 1 },
  versions: { ...zeroVersions, unconfigured: 1 },
} satisfies GroupBreakdownRow;
const legacy = {
  ...siteQuery, scopeRevision: request.scopeRevision, asOf: "2026-12-28T12:00:00.000Z", total: 10, unassigned: 1,
  reports: { suspended: 1, outage: 1, pending: 1, never: 1, delayed: 1, longUnreported: 1, normal: 4 },
  versions: { below: 1, met: 1, unknown: 1, unconfigured: 1 },
} satisfies GroupHealth;
const features = {
  available: 0, "not-included": 0, "policy-blocked": 0, "permission-required": 0, "not-applicable": 0, unknown: 10,
};
const extended = {
  ...legacy,
  featureCounts: { terminal: features, "clipboard.text-image": features, "core.host": features },
  reportStates: { normal: 4, delayed: 1, "long-unreported": 1, "never-reported": 1, pending: 3 },
} satisfies GroupHealth;
const comparison = { ...extended, breakdown: [first, second, unassigned] } satisfies GroupHealth;

test("inventory composes the explicit comparison, scope revision, and cancellation signal", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _options: RequestInit) => Response.json(comparison));
  assert.deepEqual(await getGroupHealth(compareQuery, request), { ok: true, data: comparison });
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(fetch.mock.calls[0].arguments, [
    "/api/management/group-health?site=site+a&breakdown=1",
    {
      credentials: "same-origin", cache: "no-store", redirect: "error", mode: "same-origin",
      signal: request.signal,
      headers: new Headers({ Accept: "application/json", "X-Rete-Scope-Revision": request.scopeRevision }),
    },
  ]);
});

test("inventory rejects invalid comparison queries before fetching", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(comparison));
  assert.deepEqual(await getGroupHealth({ ...compareQuery, groupId: first.groupId }, request), invalidQuery);
  assert.deepEqual(await getGroupHealth({ ...compareQuery, siteId: "site&breakdown=1" }, request), invalidQuery);
  for (const includeBreakdown of [false, 1, "1", null]) {
    const invalid = { ...siteQuery, includeBreakdown } as unknown as GroupHealthQuery;
    assert.deepEqual(await getGroupHealth(invalid, request), invalidQuery);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("inventory requires breakdown only in comparison mode and preserves older response shapes", async t => {
  const groupQuery = { ...siteQuery, groupId: first.groupId };
  const groupPage = {
    ...legacy, ...groupQuery, total: first.total, unassigned: 0, reports: first.reports, versions: first.versions,
  };
  let body: unknown;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string) => Response.json(body));
  for (body of [legacy, extended]) {
    assert.deepEqual(await getGroupHealth(compareQuery, request), unavailable);
    assert.deepEqual(await getGroupHealth(siteQuery, request), { ok: true, data: body });
  }
  body = groupPage;
  assert.deepEqual(await getGroupHealth(groupQuery, request), { ok: true, data: groupPage });
  assert.deepEqual(fetch.mock.calls.map(call => call.arguments[0]), [
    "/api/management/group-health?site=site+a&breakdown=1",
    "/api/management/group-health?site=site+a",
    "/api/management/group-health?site=site+a&breakdown=1",
    "/api/management/group-health?site=site+a",
    "/api/management/group-health?site=site+a&group=" + first.groupId,
  ]);
  body = comparison;
  assert.deepEqual(await getGroupHealth(siteQuery, request), unavailable);
  body = { ...legacy, breakdown: comparison.breakdown };
  assert.deepEqual(await getGroupHealth(compareQuery, request), unavailable);
  body = { ...extended, total: 0, unassigned: 0, reports: zeroReports, versions: zeroVersions, breakdown: [],
    featureCounts: Object.fromEntries(Object.keys(extended.featureCounts).map(id => [id, { ...features, unknown: 0 }])),
    reportStates: { normal: 0, delayed: 0, "long-unreported": 0, "never-reported": 0, pending: 0 },
  };
  assert.deepEqual(await getGroupHealth(compareQuery, request), { ok: true, data: body });
});

test("inventory rejects malformed rows and independently reconciles row and site totals", async t => {
  let body: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  const invalid = {
    absentRows: [],
    nonArray: null,
    reversedGroups: [second, first, unassigned],
    repeatedGroup: [first, { ...second, groupId: first.groupId }, unassigned],
    unassignedOutOfOrder: [first, unassigned, second],
    repeatedUnassigned: [first, second, unassigned, unassigned],
    wrongUnassignedCount: [first, { ...unassigned, groupId: "b".repeat(64) }, { ...second, groupId: null }],
    absentUnassigned: [first, second, { ...unassigned, groupId: "b".repeat(64) }],
    uppercaseId: [first, { ...second, groupId: "A".repeat(64) }, unassigned],
    shortId: [first, { ...second, groupId: "a".repeat(63) }, unassigned],
    missingId: [first, { ...second, groupId: undefined }, unassigned],
    extraField: [{ ...first, groupName: "synthetic" }, second, unassigned],
    extraReport: [{ ...first, reports: { ...first.reports, extra: 0 } }, second, unassigned],
    missingVersion: [{ ...first, versions: { ...first.versions, unknown: undefined } }, second, unassigned],
    zeroRow: [...comparison.breakdown.slice(0, 2),
      { groupId: "b".repeat(64), total: 0, reports: zeroReports, versions: zeroVersions }, unassigned],
    rowTotal: [{ ...first, total: 6 }, second, unassigned],
    rowNormalTotal: [{ ...first, versions: { ...first.versions, met: 0 } },
      { ...second, versions: { ...second.versions, met: 1 } }, unassigned],
    siteTotal: [first, unassigned],
    reportColumn: [{ ...first, reports: { ...first.reports, suspended: 2, outage: 0 } }, second, unassigned],
    versionColumn: [{ ...first, versions: { ...first.versions, below: 2, met: 0 } }, second, unassigned],
  };
  for (const [name, breakdown] of Object.entries(invalid)) {
    body = { ...comparison, breakdown };
    assert.deepEqual(await getGroupHealth(compareQuery, request), unavailable, name);
  }
  for (const count of [-1, 0.5, "1", Number.MAX_SAFE_INTEGER + 1]) {
    for (const row of [
      { ...first, total: count },
      { ...first, reports: { ...first.reports, suspended: count } },
      { ...first, versions: { ...first.versions, below: count } },
    ]) {
      body = { ...comparison, breakdown: [row, second, unassigned] };
      assert.deepEqual(await getGroupHealth(compareQuery, request), unavailable, JSON.stringify(row));
    }
  }
});

test("inventory preserves comparison access errors and rejects stale scope revisions", async t => {
  let response = Response.json({ ...comparison, scopeRevision: "other-revision" });
  t.mock.method(globalThis, "fetch", async () => response);
  assert.deepEqual(await getGroupHealth(compareQuery, request), { ok: false, error: { status: 403, code: "forbidden" } });
  for (const [status, code] of [[401, "unauthenticated"], [403, "forbidden"], [404, "not-found"]] as const) {
    response = Response.json({ code }, { status });
    assert.deepEqual(await getGroupHealth(compareQuery, request), { ok: false, error: { status, code } });
  }
});

test("inventory cancels stale comparison results while preserving late authorization failures", async t => {
  let controller = new AbortController();
  let response: Response;
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    controller.abort();
    return response;
  });
  controller.abort();
  await assert.rejects(getGroupHealth(compareQuery, { ...request, signal: controller.signal }), { name: "AbortError" });
  assert.equal(fetch.mock.callCount(), 0);
  for (const result of [Response.json(comparison), Response.json({ code: "not-found" }, { status: 404 })]) {
    controller = new AbortController();
    response = result;
    await assert.rejects(getGroupHealth(compareQuery, { ...request, signal: controller.signal }), { name: "AbortError" });
  }
  for (const [status, code] of [[401, "unauthenticated"], [403, "forbidden"]] as const) {
    controller = new AbortController();
    let canceled = false;
    response = new Response(new ReadableStream({ cancel() { canceled = true; } }), { status });
    assert.deepEqual(await getGroupHealth(compareQuery, { ...request, signal: controller.signal }), {
      ok: false, error: { status, code },
    });
    assert.equal(canceled, true);
  }
});
