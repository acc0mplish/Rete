import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  ClientFilters, ClientPage, DeviceRow, Inventory, InventoryResult, LiveInventoryRequest,
} from "../../src/components/management/contracts.ts";
import { collectSelection, selectionFailureAction, toggleSelection } from "../../src/components/management/querySelection.ts";

const revision = "r1";
const filters = {
  q: "device", site: null, group: null, os: null, status: null,
  sort: { by: "name", direction: "asc" },
} satisfies ClientFilters;
const request = { scopeRevision: revision };
const invalid = { ok: false, error: { status: 400, code: "invalid-query" } };

function row(id: string, editVersion = "v1"): DeviceRow {
  return {
    id, editVersion, name: id, alias: null, site: { id: "site", label: "Site" },
    group: null, owner: null, os: "linux", version: "1", lastReportAt: null, reportState: "never-reported",
  };
}

function page(items: readonly DeviceRow[], total: number, nextCursor: string | null): ClientPage {
  return {
    items, total, nextCursor, scopeRevision: revision, asOf: "2026-12-27T00:00:00Z",
    collection: [], planned: 0,
    counts: { normal: 0, delayed: 0, "long-unreported": 0, "never-reported": total, pending: 0 },
  };
}

function inventory(listClients: Inventory<LiveInventoryRequest>["listClients"]): Inventory<LiveInventoryRequest> {
  return {
    listClients,
    async getSession() { assert.fail("Unexpected getSession"); },
    async getDevice() { assert.fail("Unexpected getDevice"); },
  };
}

const ok = (data: ClientPage): InventoryResult<ClientPage> => ({ ok: true, data });

test("collects exactly 2000 rows using one filter snapshot and the supplied signal", async () => {
  const active = { ...filters, sort: { ...filters.sort } };
  const signal = new AbortController().signal;
  const rows = Array.from({ length: 2000 }, (_, index) => row(String(index)));
  let calls = 0;
  const result = await collectSelection(inventory(async (query, current) => {
    assert.deepEqual(query, { ...filters, limit: 100, cursor: calls === 0 ? null : String(calls) });
    assert.equal(current.signal, signal);
    assert.equal(current.scopeRevision, revision);
    const offset = calls++ * 100;
    active.q = "changed";
    Object.assign(active.sort, { direction: "desc" });
    return ok(page(rows.slice(offset, offset + 100), rows.length, calls === 20 ? null : String(calls)));
  }), active, { ...request, signal });
  assert.equal(calls, 20);
  assert.deepEqual(result, { ok: true, data: rows });
});

const first = page([row("a")], 2, "next");
const last = page([row("b")], 2, null);

test("report mode must agree with counts and rows on every selection page", async () => {
  const active = { ...filters, reportMode: "suspended", status: "never-reported" } as const;
  const suspended = (value: ClientPage): ClientPage => ({
    ...value, reportModeCounts: { accepting: 0, suspended: 3 },
    items: value.items.map(item => ({ ...item, reportSuspended: true })),
  });
  const firstSuspended = suspended(first);
  const lastSuspended = suspended(last);
  const collect = (response: ClientPage) => collectSelection(inventory(async query => {
    assert.equal(query.reportMode, "suspended");
    return ok(query.cursor === null ? firstSuspended : response);
  }), active, request);
  assert.deepEqual(await collect(lastSuspended), { ok: true, data: [...firstSuspended.items, ...lastSuspended.items] });
  for (const response of [
    { ...lastSuspended, reportModeCounts: undefined },
    { ...lastSuspended, items: last.items },
    { ...lastSuspended, reportModeCounts: { accepting: 5, suspended: 1 } },
    { ...lastSuspended, reportModeCounts: { accepting: -1, suspended: 3 } },
  ]) {
    assert.deepEqual(await collect(response), { ok: false, error: { status: 503, code: "unavailable" } });
  }
});

test("accepting selection requires absent suspension flags and an exact total without later filters", async () => {
  const active = { ...filters, reportMode: "accepting", feature: "terminal" } as const;
  const response: ClientPage = {
    ...page([row("accepting")], 1, null), reportModeCounts: { accepting: 2, suspended: 0 },
  };
  for (const candidate of [
    response,
    { ...response, reportModeCounts: { accepting: 1, suspended: 0 },
      items: [{ ...row("suspended"), reportSuspended: true as const }] },
  ]) {
    assert.deepEqual(await collectSelection(inventory(async () => ok(candidate)), active, request),
      { ok: false, error: { status: 503, code: "unavailable" } });
  }
});

for (const [label, response] of Object.entries({
  "snapshot change": { ...last, asOf: "2026-12-27T00:01:00Z" },
  "total change": { ...last, total: 3 },
  "duplicate ID": { ...last, items: [row("a")] },
  "missing version": { ...last, items: [{ ...row("b"), editVersion: undefined }] },
  "blank version": { ...last, items: [row("b", " ")] },
  "empty final page": { ...last, items: [] },
  "too many rows": { ...last, items: [row("b"), row("c")] },
  "extra cursor after total": { ...last, nextCursor: "extra" },
})) {
  test(`rejects ${label} without returning partial rows`, async () => {
    const result = await collectSelection(inventory(async query => ok(query.cursor === null ? first : response)),
      filters, request);
    assert.deepEqual(result, invalid);
  });
}

test("rejects oversized totals, premature termination and repeated cursors", async () => {
  for (const response of [page([], 0, null), { ...first, total: 2001 }, { ...first, nextCursor: null }]) {
    assert.deepEqual(await collectSelection(inventory(async () => ok(response)), filters, request), invalid);
  }
  const repeated = inventory(async query => ok(page([row(query.cursor ?? "a")], 3, "next")));
  assert.deepEqual(await collectSelection(repeated, filters, request), invalid);
});

test("stops after 20 requests even when the server keeps supplying new cursors", async () => {
  let calls = 0;
  const source = inventory(async () => {
    const id = String(++calls);
    return ok(page([row(id)], 21, id));
  });
  assert.deepEqual(await collectSelection(source, filters, request), invalid);
  assert.equal(calls, 20);
});

test("rejects scope changes and preserves inventory errors after a partial traversal", async () => {
  const forbidden = { ok: false, error: { status: 403, code: "forbidden" } };
  const changed = inventory(async query => ok(query.cursor === null ? first : { ...last, scopeRevision: "r2" }));
  assert.deepEqual(await collectSelection(changed, filters, request), forbidden);

  for (const error of [
    { status: 400, code: "cursor-expired" }, { status: 401, code: "unauthenticated" },
    { status: 403, code: "no-membership" }, { status: 503, code: "unavailable" },
  ] as const) {
    const failure = { ok: false, error } as const;
    const source = inventory(async query => query.cursor === null ? ok(first) : failure);
    assert.equal(await collectSelection(source, filters, request), failure);
  }
});

test("discards late success after cancellation and returns late access errors", async () => {
  const abort = new AbortController();
  const source = inventory(async () => {
    abort.abort();
    return ok(first);
  });
  await assert.rejects(collectSelection(source, filters, { ...request, signal: abort.signal }),
    { name: "AbortError" });

  const lateAbort = new AbortController();
  const failure = { ok: false, error: { status: 401, code: "unauthenticated" } } as const;
  const late = inventory(async () => {
    lateAbort.abort();
    return failure;
  });
  assert.equal(await collectSelection(late, filters, { ...request, signal: lateAbort.signal }), failure);
});

test("toggles by ID, preserves previous versions and leaves unrelated rows selected", () => {
  const old = row("a");
  const newer = row("a", "v2");
  const other = row("b");
  const added = row("c");
  const initial = Object.freeze([old, other]);
  const selected = toggleSelection(initial, [newer, added, row("c", "v2")]);
  assert.deepEqual(selected, [old, other, added]);
  assert.deepEqual(toggleSelection(selected, [newer, added]), [other]);
  assert.equal(toggleSelection(initial, []), initial);
});

test("leaves combined selection limits to the caller", () => {
  const selected = Array.from({ length: 2000 }, (_, index) => row(String(index)));
  assert.equal(toggleSelection(selected, [row("extra")]).length, 2001);
});

const versionCounts = { below: 2, met: 0, unknown: 0, unconfigured: 0 };

test("binds the version filter to every page and accepts only matching rows", async () => {
  const active: ClientFilters = { ...filters, versionState: "below" };
  const matching = [row("a"), row("b")].map(device => ({
    ...device, versionTarget: { target: "2.0.0", state: "below" },
  } as const));
  const source = inventory(async query => {
    assert.equal(query.versionState, "below");
    return query.cursor === null ? ok({ ...page([matching[0]], 2, "next"), versionCounts }) : ok({ ...page([matching[1]], 2, null), versionCounts });
  });
  assert.deepEqual(await collectSelection(source, active, request), { ok: true, data: matching });

  for (const versionTarget of [undefined, { target: "2.0.0", state: "met" }] as const) {
    const rejected = inventory(async query => query.cursor === null
      ? ok({ ...page([matching[0]], 2, "next"), versionCounts })
      : ok({ ...page([{ ...matching[1], versionTarget }], 2, null), versionCounts }));
    assert.deepEqual(await collectSelection(rejected, active, request), invalid);
  }
});

test("omits an inactive version filter from the actual query", async () => {
  for (const versionState of [null, undefined]) {
    const source = inventory(async query => {
      assert.equal(Object.hasOwn(query, "versionState"), false);
      return ok(page([row("a")], 1, null));
    });
    assert.equal((await collectSelection(source, { ...filters, versionState }, request)).ok, true);
  }
});

test("resets only active version filters on invalid query or a legacy page after partial collection", async () => {
  const active = { ...filters, versionState: "below" } as const;
  const matching = (id: string) => ({ ...row(id), versionTarget: { target: "2", state: "below" } } as const);
  for (const response of [
    { ok: false, error: { status: 400, code: "invalid-query" } } as const,
    ok(page([matching("b")], 2, null)),
  ]) {
    const result = await collectSelection(inventory(async query => query.cursor === null
      ? ok({ ...page([matching("a")], 2, "next"), versionCounts }) : response), active, request);
    assert.deepEqual(result, invalid);
    if (result.ok) assert.fail("Expected a rejected selection");
    assert.equal(selectionFailureAction(active, result.error), "reset-version");
    assert.equal(selectionFailureAction(filters, result.error), "retry");
    assert.equal(selectionFailureAction({ ...filters, versionState: null }, result.error), "retry");
  }
});

test("keeps expiry distinct and ignores canceled version failures except access errors", async () => {
  const active = { ...filters, versionState: "below" } as const;
  const expired = { status: 400, code: "cursor-expired" } as const;
  assert.equal(selectionFailureAction(active, expired), "clear-expired");
  assert.equal(selectionFailureAction(filters, expired), "retry");
  assert.equal(selectionFailureAction(active, { status: 503, code: "unavailable" }), "retry");
  for (const error of [
    { status: 400, code: "invalid-query" }, { status: 401, code: "unauthenticated" },
    { status: 403, code: "forbidden" },
  ] as const) {
    const controller = new AbortController();
    const failure = { ok: false, error } as const;
    const result = collectSelection(inventory(async () => {
      controller.abort();
      return failure;
    }), active, { ...request, signal: controller.signal });
    if (error.status === 400) await assert.rejects(result, { name: "AbortError" });
    else assert.equal(await result, failure);
  }
});

const featureCounts = {
  available: 2, "not-included": 0, "policy-blocked": 0,
  "permission-required": 0, "not-applicable": 0, unknown: 1,
};
const featureRow = (id: string) => ({
  ...row(id), featureReport: { id: "terminal", status: "available" },
} as const);
const featureFirst = {
  ...page([featureRow("a")], 2, "next"), featureFilters: true, featureCounts,
} as const;
const featureLast = { ...featureFirst, items: [featureRow("b")], nextCursor: null };

test("uses the original feature and status on every page", async () => {
  const active = { ...filters, feature: "terminal", featureStatus: "available" } satisfies ClientFilters;
  const result = await collectSelection(inventory(async query => {
    assert.equal(query.feature, "terminal");
    assert.equal(query.featureStatus, "available");
    Object.assign(active, { feature: "core.host", featureStatus: "unknown" });
    return ok(query.cursor === null ? featureFirst : featureLast);
  }), active, request);
  assert.deepEqual(result, { ok: true, data: [featureRow("a"), featureRow("b")] });
});

test("feature-only selection includes rows projected as unknown", async () => {
  const unknown = { ...featureRow("b"), featureReport: { id: "terminal", status: "unknown" } } as const;
  const result = await collectSelection(inventory(async query => {
    assert.equal(query.feature, "terminal");
    assert.equal(Object.hasOwn(query, "featureStatus"), false);
    return ok(query.cursor === null ? featureFirst : { ...featureLast, items: [unknown] });
  }), { ...filters, feature: "terminal", featureStatus: null }, request);
  assert.deepEqual(result, { ok: true, data: [featureRow("a"), unknown] });
});

test("rejects missing or mismatched feature projection after a valid page", async () => {
  const active = { ...filters, feature: "terminal", featureStatus: "available" } as const;
  const { unknown: _unknown, ...incompleteCounts } = featureCounts;
  const malformed: readonly ClientPage[] = [
    { ...featureLast, featureFilters: undefined },
    { ...featureLast, featureCounts: undefined },
    { ...featureLast, featureCounts: incompleteCounts as typeof featureCounts },
    { ...featureLast, featureCounts: { ...featureCounts, unknown: -1 } },
    { ...featureLast, items: [row("b")] },
    { ...featureLast, items: [{ ...featureRow("b"), featureReport: { id: "core.host", status: "available" } }] },
    { ...featureLast, items: [{ ...featureRow("b"), featureReport: { id: "terminal", status: "unknown" } }] },
  ];
  for (const response of malformed) {
    let calls = 0;
    const result = await collectSelection(inventory(async query => {
      calls++;
      assert.equal(query.feature, active.feature);
      assert.equal(query.featureStatus, active.featureStatus);
      return ok(query.cursor === null ? featureFirst : response);
    }), active, request);
    assert.deepEqual(result, { ok: false, error: { status: 503, code: "unavailable" } });
    assert.equal(calls, 2);
  }
});
