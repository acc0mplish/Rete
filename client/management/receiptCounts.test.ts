import assert from "node:assert/strict";
import { test } from "node:test";
import type { ClientPage, ClientQuery, DeviceRow } from "../src/components/management/contracts.ts";
import { inventory } from "./inventory.ts";
import { validReportModePage } from "./reportMode.ts";

const asOf = "2026-12-28T00:00:00Z";
const query: ClientQuery = {
  q: "", site: null, group: null, os: null, status: null,
  sort: { by: "name", direction: "asc" }, cursor: null, limit: 4,
};
const waiting: DeviceRow = {
  id: "pc1", name: "PC 1", alias: null, site: { id: "site1", label: "Site" },
  group: null, owner: null, os: "macos", version: "",
  lastReportAt: null, reportState: "pending", versionSource: "unreported",
};
const suspendedEmpty: DeviceRow = { ...waiting, id: "pc2", reportSuspended: true };
const received: DeviceRow = {
  ...waiting, id: "pc3", version: "1.0.0", lastReportAt: asOf, versionSource: "desktop",
};
const suspendedReceived: DeviceRow = {
  ...received, id: "pc4", versionSource: "other", reportSuspended: true,
};
const receiptCounts = { waiting: 1, suspendedEmpty: 1, received: 1, suspendedReceived: 1 };
const legacy: ClientPage = {
  asOf, scopeRevision: "rev-1", collection: [], planned: 2,
  counts: { normal: 0, delayed: 0, "long-unreported": 0, "never-reported": 0, pending: 4 },
  reportModeCounts: { accepting: 2, suspended: 2 },
  versionSourceCounts: { desktop: 1, other: 1, unreported: 2 },
  total: 4, items: [waiting, suspendedEmpty, received, suspendedReceived], nextCursor: null,
};
const page = { ...legacy, receiptCounts } satisfies ClientPage;
const partial = { ...page, items: [waiting], nextCursor: "more" } satisfies ClientPage;

function assertRejected(candidate: unknown, description: string, filters: ClientQuery = query): void {
  // Deliberately cross the static type boundary to mimic malformed JSON.
  assert.equal(validReportModePage(candidate as ClientPage, filters), false, description);
}

test("receipt counts support legacy, empty, complete, and partial pages", () => {
  assert.equal(validReportModePage(legacy, query), true);
  const { reportModeCounts: _mode, versionSourceCounts: _source, ...older } = legacy;
  assert.equal(validReportModePage(older, query), true);
  assertRejected(older, "legacy response lacks requested mode counts", { ...query, reportMode: "accepting" });
  assert.equal(validReportModePage(page, query), true);
  assert.equal(validReportModePage(partial, { ...query, limit: 1 }), true);
  assert.equal(validReportModePage({
    ...page, items: [suspendedReceived], nextCursor: null,
  }, { ...query, cursor: "more", limit: 1 }), true);
  assert.equal(validReportModePage({
    ...page, total: 0, items: [], counts: { ...page.counts, pending: 0 },
    reportModeCounts: { accepting: 0, suspended: 0 },
    versionSourceCounts: { desktop: 0, other: 0, unreported: 0 },
    receiptCounts: { waiting: 0, suspendedEmpty: 0, received: 0, suspendedReceived: 0 },
  }, query), true);
});

test("receipt counts require exactly four safe nonnegative integers summing to total", () => {
  const invalidCounts: readonly unknown[] = [
    null, [], "counts",
    { waiting: 1, suspendedEmpty: 1, received: 2 },
    { ...receiptCounts, extra: 0 },
    ...[-1, 0.5, "1", null, Infinity, Number.MAX_SAFE_INTEGER + 1]
      .map(waiting => ({ ...receiptCounts, waiting })),
    { ...receiptCounts, waiting: Number.MAX_SAFE_INTEGER },
    { ...receiptCounts, waiting: 0 },
    { ...receiptCounts, waiting: 2 },
  ];
  for (const [index, counts] of invalidCounts.entries()) {
    assertRejected({ ...partial, receiptCounts: counts }, `invalid receipt counts case ${index}`);
  }
});

test("standalone validation rejects malformed upper counts and rows", () => {
  for (const counts of [undefined, null, [], { accepting: 4 }, { accepting: 2, suspended: "2" }]) {
    assertRejected({ ...partial, reportModeCounts: counts }, "invalid report mode counts");
  }
  for (const counts of [
    undefined, null, [], { desktop: 1, unreported: 2 },
    { ...page.versionSourceCounts, extra: 0 },
    { desktop: 1, other: 1, unreported: "2" },
    { desktop: -1, other: 3, unreported: 2 },
    { desktop: Number.MAX_SAFE_INTEGER, other: 1, unreported: 2 },
  ]) {
    assertRejected({ ...partial, versionSourceCounts: counts }, "invalid version source counts");
  }
  for (const row of [
    null, [], { ...waiting, lastReportAt: undefined }, { ...waiting, lastReportAt: 1 },
    { ...received, lastReportAt: "" }, { ...waiting, reportSuspended: false },
    { ...waiting, versionSource: "desktop" }, { ...received, versionSource: "unreported" },
  ]) {
    assertRejected({ ...partial, items: [row] }, "invalid row");
  }
});

test("partial pages enforce observed buckets and both upper count dimensions", () => {
  const filteredQuery = { ...query, status: "pending" } as const;
  for (const row of page.items) {
    assertRejected({
      ...partial, items: [row, { ...row, id: "pc5" }], counts: { ...page.counts, pending: 6 },
      versionSourceCounts: { desktop: 2, other: 2, unreported: 2 },
      reportModeCounts: { accepting: 3, suspended: 3 },
    }, `observed receipt bucket exceeds count for ${row.id}`, filteredQuery);
  }
  for (const counts of [
    { waiting: 2, suspendedEmpty: 0, received: 1, suspendedReceived: 1 },
    { waiting: 1, suspendedEmpty: 1, received: 0, suspendedReceived: 2 },
    { waiting: 1, suspendedEmpty: 2, received: 1, suspendedReceived: 0 },
    { waiting: 1, suspendedEmpty: 0, received: 1, suspendedReceived: 2 },
  ]) {
    assertRejected({ ...partial, receiptCounts: counts }, "receipt counts exceed mode or source bound");
  }
});

test("selected report modes and version sources constrain the whole result", () => {
  const suspendedQuery = { ...query, reportMode: "suspended" } as const;
  const suspended = {
    ...page, total: 2, items: [suspendedEmpty], nextCursor: "more",
    counts: { ...page.counts, pending: 2 },
    receiptCounts: { waiting: 0, suspendedEmpty: 1, received: 0, suspendedReceived: 1 },
  };
  assert.equal(validReportModePage(suspended, suspendedQuery), true);
  assertRejected({
    ...suspended, receiptCounts: { ...suspended.receiptCounts, received: 1, suspendedReceived: 0 },
  }, "hidden accepting row under suspended mode", suspendedQuery);

  const unreportedQuery = { ...query, versionSource: "unreported" } as const;
  const unreported = {
    ...page, versionSource: "unreported", planned: 0, total: 2, items: [waiting], nextCursor: "more",
    counts: { ...page.counts, pending: 2 }, reportModeCounts: { accepting: 1, suspended: 1 },
    receiptCounts: { waiting: 1, suspendedEmpty: 1, received: 0, suspendedReceived: 0 },
  } satisfies ClientPage;
  assert.equal(validReportModePage(unreported, unreportedQuery), true);
  assertRejected({
    ...unreported, receiptCounts: { ...unreported.receiptCounts, suspendedEmpty: 0, suspendedReceived: 1 },
  }, "hidden received row under unreported source", unreportedQuery);
});

test("status constrains hidden receipt buckets while pending permits both", () => {
  for (const status of ["never-reported", "normal", "delayed", "long-unreported"] as const) {
    const never = status === "never-reported";
    const first = { ...(never ? waiting : received), reportState: status };
    const filteredQuery = { ...query, status, limit: 1 };
    const filtered = {
      ...page, total: 2, items: [first], nextCursor: "more",
      counts: { ...page.counts, pending: 0, [status]: 2 },
      receiptCounts: {
        waiting: never ? 1 : 0, suspendedEmpty: never ? 1 : 0,
        received: never ? 0 : 1, suspendedReceived: never ? 0 : 1,
      },
    };
    assert.equal(validReportModePage(filtered, filteredQuery), true, status);
    assertRejected({
      ...filtered,
      receiptCounts: {
        ...filtered.receiptCounts, suspendedEmpty: never ? 0 : 1, suspendedReceived: never ? 1 : 0,
      },
    }, `hidden receipt contradicts status ${status}`, filteredQuery);
  }
  assert.equal(validReportModePage(partial, { ...query, status: "pending", limit: 1 }), true);
});

test("inventory preserves authentication and authorization errors before count validation", async t => {
  let status = 401;
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ ...page, scopeRevision: "rev-2", receiptCounts: null }, { status }));
  assert.deepEqual(await inventory.listClients(query, { scopeRevision: page.scopeRevision }), {
    ok: false, error: { status: 401, code: "unauthenticated" },
  });
  status = 403;
  assert.deepEqual(await inventory.listClients(query, { scopeRevision: page.scopeRevision }), {
    ok: false, error: { status: 403, code: "forbidden" },
  });
  status = 200;
  assert.deepEqual(await inventory.listClients(query, { scopeRevision: page.scopeRevision }), {
    ok: false, error: { status: 403, code: "forbidden" },
  });
});
