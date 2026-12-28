import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  GroupChangesQuery, GroupHealth, GroupHealthQuery, GroupPolicyCounts, GroupPreflightQuery, GroupRecoveriesQuery,
} from "../src/components/management/contracts.ts";
import { inventory } from "./inventory.ts";

const getGroupHealth = inventory.getGroupHealth!;
const site = { siteId: "synthetic site", groupId: null };
const sitePolicy = { ...site, includePolicy: true } satisfies GroupHealthQuery;
const groupId = "a".repeat(64);
const groupPolicy = { ...sitePolicy, groupId };
const compare = { ...site, includeBreakdown: true } satisfies GroupHealthQuery;
const comparePolicy = { ...compare, includePolicy: true } satisfies GroupHealthQuery;
const request = { scopeRevision: "synthetic-revision", signal: new AbortController().signal };
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };
const invalidQuery = { ok: false, error: { status: 400, code: "invalid-query" } };

const zeroReports = { suspended: 0, outage: 0, pending: 0, never: 0, delayed: 0, longUnreported: 0, normal: 0 };
const zeroVersions = { below: 0, met: 0, unknown: 0, unconfigured: 0 };
const zeroReportStates = { normal: 0, delayed: 0, "long-unreported": 0, "never-reported": 0, pending: 0 };
const features = {
  available: 0, "not-included": 0, "policy-blocked": 0, "permission-required": 0,
  "not-applicable": 0, unknown: 0,
};

function featureCounts(total: number) {
  const counts = { ...features, unknown: total };
  return { terminal: counts, "clipboard.text-image": counts, "core.host": counts };
}

const group = {
  groupId, total: 2, reports: { ...zeroReports, pending: 1, normal: 1 },
  versions: { ...zeroVersions, met: 1 },
};
const assignedCounts = {
  terminal: { same: 1, different: 0, unknown: 1 },
  clipboard: { same: 0, different: 1, unknown: 1 },
} satisfies GroupPolicyCounts;
const unassigned = {
  groupId: null, total: 1, reports: { ...zeroReports, normal: 1 },
  versions: { ...zeroVersions, unconfigured: 1 },
};
const unassignedCounts = {
  terminal: { same: 0, different: 1, unknown: 0 },
  clipboard: { same: 0, different: 0, unknown: 1 },
} satisfies GroupPolicyCounts;
const siteCounts = {
  terminal: { same: 1, different: 1, unknown: 1 },
  clipboard: { same: 0, different: 1, unknown: 2 },
} satisfies GroupPolicyCounts;
const legacy = {
  ...site, scopeRevision: request.scopeRevision, asOf: "2026-12-28T12:00:00.000Z", total: 3, unassigned: 1,
  reports: { ...zeroReports, pending: 1, normal: 2 },
  versions: { ...zeroVersions, met: 1, unconfigured: 1 },
} satisfies GroupHealth;
const extended = {
  ...legacy, featureCounts: featureCounts(3), reportStates: { ...zeroReportStates, normal: 2, pending: 1 },
};
const sitePage = { ...extended, policyCounts: siteCounts };
const groupPage = {
  ...extended, ...group, unassigned: 0, featureCounts: featureCounts(2),
  reportStates: { ...zeroReportStates, normal: 1, pending: 1 }, policyCounts: assignedCounts,
};
const assignedRow = { ...group, policyCounts: assignedCounts };
const unassignedRow = { ...unassigned, policyCounts: unassignedCounts };
const comparison = { ...sitePage, breakdown: [assignedRow, unassignedRow] };
const plainComparison = { ...extended, breakdown: [group, unassigned] };

test("inventory opts into policy counts for site, group and breakdown scopes", async t => {
  let body: unknown;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _options: RequestInit) => Response.json(body));
  const cases = [
    [sitePolicy, sitePage, { policy: "1" }],
    [groupPolicy, groupPage, { group: groupId, policy: "1" }],
    [comparePolicy, comparison, { breakdown: "1", policy: "1" }],
    [site, legacy, {}],
    [compare, plainComparison, { breakdown: "1" }],
  ] as const;
  for (const [query, page, params] of cases) {
    body = page;
    assert.deepEqual(await getGroupHealth(query, request), { ok: true, data: page });
  }
  assert.equal(fetch.mock.callCount(), cases.length);
  for (const [index, { arguments: [url, options] }] of fetch.mock.calls.entries()) {
    assert.ok(typeof url === "string");
    const path = new URL(url, "https://synthetic.invalid");
    assert.equal(path.pathname, "/api/management/group-health");
    const expected = { site: site.siteId, ...cases[index][2] };
    assert.equal(path.searchParams.size, Object.keys(expected).length);
    assert.deepEqual(Object.fromEntries(path.searchParams), expected);
    assert.deepEqual(options, {
      credentials: "same-origin", cache: "no-store", redirect: "error", mode: "same-origin",
      signal: request.signal,
      headers: new Headers({ Accept: "application/json", "X-Rete-Scope-Revision": request.scopeRevision }),
    });
  }
});

test("inventory rejects invalid policy flags and conflicting scope before fetching", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(comparison));
  for (const includePolicy of [false, 0, 1, "", "1", null, []]) {
    const query = { ...site, includePolicy } as unknown as GroupHealthQuery;
    assert.deepEqual(await getGroupHealth(query, request), invalidQuery);
  }
  assert.deepEqual(await getGroupHealth({ ...comparePolicy, groupId }, request), invalidQuery);
  assert.deepEqual(await getGroupHealth({ ...sitePolicy, siteId: "site&policy=1" }, request), invalidQuery);
  assert.equal(fetch.mock.callCount(), 0);
});

test("inventory keeps health flags out of change, recovery and preflight requests", async t => {
  const noHealthFlags: Record<Extract<
    keyof GroupChangesQuery | keyof GroupRecoveriesQuery | keyof GroupPreflightQuery,
    "includePolicy" | "includeBreakdown"
  >, never> = {};
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string) => Response.json({}, { status: 404 }));
  const scope = { ...noHealthFlags, ...comparePolicy, field: null, phase: null, reason: null, device: null };
  await inventory.getGroupChanges!(scope, request);
  await inventory.getGroupRecoveries!(scope, request);
  await inventory.getGroupPreflight!(scope, request);
  assert.equal(fetch.mock.callCount(), 3);
  for (const { arguments: [url] } of fetch.mock.calls) {
    assert.ok(typeof url === "string");
    const params = new URL(url, "https://synthetic.invalid").searchParams;
    assert.equal(params.get("site"), site.siteId);
    assert.equal(params.has("policy"), false);
    assert.equal(params.has("breakdown"), false);
  }
});

test("inventory rejects missing and unsolicited policy data in every response mode", async t => {
  let body: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  for (const [query, page] of [
    [sitePolicy, legacy], [sitePolicy, extended], [sitePolicy, { ...legacy, policyCounts: siteCounts }],
    [sitePolicy, groupPage], [groupPolicy, sitePage], [sitePolicy, { ...sitePage, siteId: "other site" }],
    [sitePolicy, comparison], [comparePolicy, sitePage], [comparePolicy, plainComparison],
    [comparePolicy, { ...plainComparison, policyCounts: siteCounts }],
    [comparePolicy, { ...comparison, breakdown: [assignedRow, unassigned] }],
    [comparePolicy, { ...plainComparison, breakdown: comparison.breakdown }],
    [site, sitePage], [{ ...site, groupId }, groupPage], [compare, comparison],
    [compare, { ...plainComparison, breakdown: [group, unassignedRow] }],
  ] as const) {
    body = page;
    assert.deepEqual(await getGroupHealth(query, request), unavailable, JSON.stringify({ query, page }));
  }
});

test("inventory validates exact policy keys, safe counts, totals and normal-report bounds at both levels", async t => {
  let body: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));

  for (const module of ["terminal", "clipboard"] as const) {
    for (const field of ["same", "different", "unknown"] as const) {
      for (const value of [undefined, null, -1, 0.5, "1", Number.MAX_SAFE_INTEGER + 1]) {
        const sitePolicyCounts = { ...siteCounts, [module]: { ...siteCounts[module], [field]: value } };
        const rowPolicyCounts = { ...assignedCounts, [module]: { ...assignedCounts[module], [field]: value } };
        body = { ...sitePage, policyCounts: sitePolicyCounts };
        assert.deepEqual(await getGroupHealth(sitePolicy, request), unavailable, `${module}.${field}=${value}`);
        body = { ...comparison, breakdown: [{ ...group, policyCounts: rowPolicyCounts }, unassignedRow] };
        assert.deepEqual(await getGroupHealth(comparePolicy, request), unavailable, `row ${module}.${field}=${value}`);
      }
    }
  }

  for (const [query, page, counts] of [
    [sitePolicy, sitePage, siteCounts],
    [comparePolicy, assignedRow, assignedCounts],
  ] as const) {
    for (const policyCounts of [
      null, [], { terminal: counts.terminal },
      { ...counts, microphone: counts.terminal },
      { ...counts, terminal: { ...counts.terminal, local: "enabled" } },
      { ...counts, clipboard: { ...counts.clipboard, unknown: counts.clipboard.unknown + 1 } },
      { ...counts, clipboard: { same: 1, different: page.reports.normal, unknown: 0 } },
    ]) {
      const invalid = { ...page, policyCounts };
      body = query === sitePolicy ? invalid : { ...comparison, breakdown: [invalid, unassignedRow] };
      assert.deepEqual(await getGroupHealth(query, request), unavailable, JSON.stringify(invalid));
    }
  }
});

test("inventory reconciles each policy column across rows and accepts an empty comparison", async t => {
  let body: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  for (const policyCounts of [
    { ...assignedCounts, terminal: { same: 0, different: 1, unknown: 1 } },
    { ...assignedCounts, clipboard: { same: 0, different: 0, unknown: 2 } },
  ]) {
    body = { ...comparison, breakdown: [{ ...group, policyCounts }, unassignedRow] };
    assert.deepEqual(await getGroupHealth(comparePolicy, request), unavailable, JSON.stringify(policyCounts));
  }
  const zero = { same: 0, different: 0, unknown: 0 };
  body = {
    ...sitePage, total: 0, unassigned: 0, reports: zeroReports, versions: zeroVersions,
    featureCounts: featureCounts(0), reportStates: zeroReportStates,
    policyCounts: { terminal: zero, clipboard: zero }, breakdown: [],
  };
  assert.deepEqual(await getGroupHealth(comparePolicy, request), { ok: true, data: body });
});

test("inventory preserves policy access errors and rejects stale revisions and unreadable responses", async t => {
  let response = Response.json({ ...comparison, scopeRevision: "stale-revision" });
  t.mock.method(globalThis, "fetch", async () => response);
  assert.deepEqual(await getGroupHealth(comparePolicy, request), { ok: false, error: { status: 403, code: "forbidden" } });
  for (const [status, code] of [
    [400, "invalid-query"], [401, "unauthenticated"], [403, "forbidden"], [404, "not-found"], [503, "unavailable"],
  ] as const) {
    response = Response.json({ code }, { status });
    assert.deepEqual(await getGroupHealth(comparePolicy, request), { ok: false, error: { status, code } });
  }
  response = new Response("{", { headers: { "Content-Type": "application/json" } });
  assert.deepEqual(await getGroupHealth(comparePolicy, request), unavailable);
});

test("inventory cancels stale policy results while preserving late authorization errors", async t => {
  let controller = new AbortController();
  let response: Response;
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    controller.abort();
    return response;
  });
  const read = () => getGroupHealth(comparePolicy, { ...request, signal: controller.signal });
  controller.abort();
  await assert.rejects(read(), { name: "AbortError" });
  assert.equal(fetch.mock.callCount(), 0);

  for (const result of [Response.json(comparison), Response.json({ code: "not-found" }, { status: 404 })]) {
    controller = new AbortController();
    response = result;
    await assert.rejects(read(), { name: "AbortError" });
  }
  for (const [status, code] of [[401, "unauthenticated"], [403, "forbidden"]] as const) {
    controller = new AbortController();
    let canceled = false;
    response = new Response(new ReadableStream({ cancel() { canceled = true; } }), { status });
    assert.deepEqual(await read(), { ok: false, error: { status, code } });
    assert.equal(canceled, true);
  }
});
