import assert from "node:assert/strict";
import { test } from "node:test";
import { VERSION_SOURCE_UNAVAILABLE } from "../../src/components/management/contracts.ts";
import type {
  ClientFilters, ClientPage, DeviceRow, Inventory, LiveInventoryRequest,
} from "../../src/components/management/contracts.ts";
import { collectSelection, shouldClearVersionSourceSelection } from "../../src/components/management/querySelection.ts";

const filters: ClientFilters = {
  q: "", site: null, group: null, os: null, status: null, sort: { by: "name", direction: "asc" },
};
const scopeRevision = "rev-1";
const asOf = "2026-12-27T00:00:00Z";
const desktop: DeviceRow = {
  id: "pc", name: "PC", alias: null, editVersion: "v1", site: { id: "site1", label: "Site" },
  group: null, owner: null, os: "macos", version: "1.0.0", lastReportAt: asOf,
  reportState: "normal", versionSource: "desktop",
};
const first: ClientPage = {
  asOf, scopeRevision, collection: [],
  counts: { normal: 21, delayed: 0, "long-unreported": 0, "never-reported": 0, pending: 0 },
  planned: 0, total: 21, nextCursor: "next",
  items: Array.from({ length: 20 }, (_, i) => ({ ...desktop, id: `pc-${i}` })),
  versionSourceCounts: { desktop: 20, other: 1, unreported: 0 },
  reportModeCounts: { accepting: 21, suspended: 0 },
};
const other: DeviceRow = { ...desktop, versionSource: "other" };
const second: ClientPage = {
  ...first, items: [other], nextCursor: null, versionSourceCounts: { unreported: 0, other: 1, desktop: 20 },
};

function legacy({ versionSourceCounts: _counts, items, ...page }: ClientPage): ClientPage {
  return { ...page, items: items.map(({ versionSource: _source, ...row }) => row) };
}

async function select(initial: ClientPage, next: ClientPage, applied = filters) {
  const cursors: (string | null)[] = [];
  const inventory: Inventory<LiveInventoryRequest> = {
    async listClients(query) {
      assert.equal(query.versionSource, applied.versionSource);
      cursors.push(query.cursor);
      return { ok: true, data: query.cursor === null ? initial : next };
    },
    async getSession() { assert.fail("Unexpected getSession"); },
    async getDevice() { assert.fail("Unexpected getDevice"); },
  };
  const result = await collectSelection(inventory, applied, { scopeRevision });
  assert.deepEqual(cursors, [null, "next"]);
  return result;
}

test("select all validates consistent source counts and cumulative buckets across 20+1 rows", async () => {
  assert.deepEqual(await select(first, second), { ok: true, data: [...first.items, other] });
  for (const [initial, next] of [
    [first, { ...second, versionSourceCounts: { desktop: 19, other: 2, unreported: 0 } }],
    [first, { ...second, items: [desktop] }],
    [first, legacy(second)],
    [legacy(first), second],
  ] as const) {
    assert.deepEqual(await select(initial, next), VERSION_SOURCE_UNAVAILABLE);
  }
  const oldFirst = legacy(first);
  const oldSecond = legacy(second);
  assert.deepEqual(await select(oldFirst, oldSecond), { ok: true, data: [...oldFirst.items, ...oldSecond.items] });
});

test("select all binds the source filter and all buckets even outside the selected source", async () => {
  const selected = { ...filters, versionSource: "desktop" } as const;
  const filtered = { ...first, versionSource: "desktop", versionSourceCounts: { desktop: 21, other: 7, unreported: 0 } } as const;
  const next = { ...filtered, items: [desktop], nextCursor: null };
  assert.deepEqual(await select(filtered, next, selected), { ok: true, data: [...first.items, desktop] });
  assert.deepEqual(await select(filtered, { ...next, versionSource: undefined }, selected), VERSION_SOURCE_UNAVAILABLE);
  assert.deepEqual(await select(filtered, {
    ...next, versionSourceCounts: { desktop: 21, other: 8, unreported: 0 },
  }, selected), VERSION_SOURCE_UNAVAILABLE);

  const outage = { status: 503, code: "unavailable" } as const;
  assert.equal(shouldClearVersionSourceSelection(filters, VERSION_SOURCE_UNAVAILABLE.error), true);
  assert.equal(shouldClearVersionSourceSelection(selected, outage), true);
  assert.equal(shouldClearVersionSourceSelection(filters, outage), false);
});
