import assert from "node:assert/strict";
import { test } from "node:test";
import {
  VERSION_SOURCE_UNAVAILABLE, clientQuery, matchesVersionSourcePage,
} from "../src/components/management/contracts.ts";
import type { ClientFilters, ClientPage, DeviceRow } from "../src/components/management/contracts.ts";
import { inventory } from "./inventory.ts";

const filters: ClientFilters = {
  q: "PC", site: "site1", group: null, os: "macos", status: null,
  sort: { by: "name", direction: "asc" },
};
const request = { scopeRevision: "rev-1" };
const desktop: DeviceRow = {
  id: "pc1", name: "PC", alias: null, site: { id: "site1", label: "Site" }, group: null,
  owner: null, os: "macos", version: "1.0.0", lastReportAt: "2026-12-27T00:00:00Z",
  reportState: "normal", versionSource: "desktop",
};
const counts = { desktop: 1, other: 1, unreported: 1 };
const page: ClientPage = {
  asOf: "2026-12-27T00:00:00Z", scopeRevision: request.scopeRevision, collection: [],
  counts: { normal: 1, delayed: 0, "long-unreported": 0, "never-reported": 0, pending: 0 },
  planned: 0, total: 1, items: [desktop], nextCursor: null, versionSource: "desktop",
  versionSourceCounts: counts, reportModeCounts: { accepting: 1, suspended: 0 },
};
const { versionSource: _source, versionSourceCounts: _counts, ...legacyPage } = page;
const { versionSource: _rowSource, ...legacyRow } = desktop;
const legacy = { ...legacyPage, items: [legacyRow] };

test("version source binds the echo, all counts, and reported rows", () => {
  const selected = { ...filters, versionSource: "desktop" } as const;
  assert.equal(matchesVersionSourcePage(selected, page), true);
  for (const invalid of [
    legacy, { ...page, versionSource: "other" }, { ...page, planned: 1 },
    { ...page, versionSourceCounts: { ...counts, extra: 0 } },
    { ...page, versionSourceCounts: { desktop: 1, other: 1 } },
    { ...page, versionSourceCounts: { ...counts, unreported: -1 } },
    { ...page, versionSourceCounts: { ...counts, other: 0.5 } },
    { ...page, versionSourceCounts: { ...counts, other: Number.MAX_SAFE_INTEGER } },
    { ...page, reportModeCounts: undefined },
    { ...page, reportModeCounts: { accepting: 1, suspended: 1 } },
    { ...page, total: 0 }, { ...page, total: 2 }, { ...page, items: [desktop, desktop] },
    { ...page, items: [legacyRow] }, { ...page, items: [{ ...desktop, lastReportAt: null }] },
    { ...page, items: [{ ...desktop, versionSource: "other" }] },
  ]) {
    assert.equal(matchesVersionSourcePage(selected, invalid as ClientPage), false, JSON.stringify(invalid));
  }

  const { versionSource: _echo, ...unfiltered } = page;
  const all: ClientPage = {
    ...unfiltered, total: 3, planned: 2, reportModeCounts: { accepting: 2, suspended: 1 },
    items: [desktop, { ...desktop, id: "pc2", versionSource: "other", reportSuspended: true },
      { ...desktop, id: "pc3", versionSource: "unreported", lastReportAt: null }],
  };
  assert.equal(matchesVersionSourcePage(filters, all), true);
  assert.equal(matchesVersionSourcePage(filters, { ...all, items: [desktop, desktop] }), false);
  assert.equal(matchesVersionSourcePage(filters, {
    ...all, items: [{ ...desktop, versionSource: "unreported" }],
  }), false);
  assert.equal(matchesVersionSourcePage({ ...selected, versionState: "below" }, {
    ...page, total: 0, items: [],
  }), true);
});

test("inventory sends versionSource and rejects partial and unsolicited source metadata", async t => {
  let payload: unknown = page;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string) => Response.json(payload));
  const query = clientQuery({ ...filters, versionSource: "desktop" }, "cursor+/=", 20);
  assert.deepEqual(await inventory.listClients(query, request), { ok: true, data: page });
  const url = new URL(fetch.mock.calls[0].arguments[0], "https://rete.invalid");
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    q: "PC", sort: "name", direction: "asc", limit: "20", site: "site1", os: "macos",
    cursor: "cursor+/=", versionSource: "desktop",
  });

  payload = legacy;
  assert.deepEqual(await inventory.listClients(query, request), VERSION_SOURCE_UNAVAILABLE);
  const reset = clientQuery({ ...filters, versionSource: null }, null, 20);
  assert.equal(Object.hasOwn(reset, "versionSource"), false);
  assert.deepEqual(await inventory.listClients(reset, request), { ok: true, data: legacy });
  assert.equal(new URL(fetch.mock.calls.at(-1)!.arguments[0], "https://rete.invalid")
    .searchParams.has("versionSource"), false);

  for (payload of [page, { ...legacy, items: [desktop] }, { ...legacy, versionSourceCounts: null }]) {
    assert.deepEqual(await inventory.listClients(reset, request), VERSION_SOURCE_UNAVAILABLE);
  }
  payload = { ...page, scopeRevision: "other" };
  assert.deepEqual(await inventory.listClients(query, request), { ok: false, error: { status: 403, code: "forbidden" } });
});
