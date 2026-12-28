import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssetReadRow } from "../../src/components/management/assetBatchRead.ts";
import { assetHealth, assetHealthCounts } from "../../src/components/management/assetHealth.ts";
import type { AssetRecord } from "../../src/components/management/contracts.ts";

const asOf = "2026-01-02T00:00:00.000Z";
const receivedAgo = (ms: number) => new Date(Date.parse(asOf) - ms).toISOString();
const active: Extract<AssetRecord, { kind: "active" }> = {
  kind: "active", siteId: "site", name: "Fixture asset", generation: 1,
  event: "registered", recordedAt: receivedAgo(1_000_000),
  lastReportAt: asOf, suspended: false, collectionOutage: false,
};

function row(record: AssetRecord | null = active, snapshot = asOf, id = "asset"): AssetReadRow {
  return { id, record, expected: 1, asOf: snapshot };
}

test("classifies exact report age boundaries and the next millisecond", () => {
  const cases = [
    [180_000, "normal"],
    [180_001, "delayed"],
    [900_000, "delayed"],
    [900_001, "long-unreported"],
  ] as const;
  for (const [age, expected] of cases) {
    assert.equal(assetHealth(row({ ...active, lastReportAt: receivedAgo(age) })), expected, `${age} ms`);
  }
});

test("gives suspension priority over collection outage and report age", () => {
  const outage = { ...active, lastReportAt: receivedAgo(900_001), collectionOutage: true };
  assert.equal(assetHealth(row(outage)), "outage");
  assert.equal(assetHealth(row({ ...outage, suspended: true })), "suspended");
});

test("distinguishes missing reports, invalid times, future receipts and inactive rows", () => {
  assert.equal(assetHealth(row({ ...active, lastReportAt: null })), "never-reported");
  assert.equal(assetHealth(row({ ...active, lastReportAt: receivedAgo(-1) })), "pending");
  assert.equal(assetHealth(row({ ...active, lastReportAt: "invalid" })), "pending");
  assert.equal(assetHealth(row(active, "invalid")), "pending");
  assert.equal(assetHealth(row(null)), "inactive");
  assert.equal(assetHealth(row({ kind: "planned", siteId: "site", name: active.name })), "inactive");
  assert.equal(assetHealth(row({ kind: "retired", siteId: "site", generation: 1, retiredAt: asOf })), "inactive");
});

test("uses each batch snapshot and counts same-name sites by exact ID", () => {
  const sites = [{ id: "site", label: "본사" }, { id: "site-east", label: "본사" }];
  const record = { ...active, lastReportAt: receivedAgo(180_000) };
  const rows = [
    row({ ...record, siteId: sites[0].id }, asOf, "first"),
    row({ ...record, siteId: sites[1].id }, receivedAgo(-1), "second"),
  ];
  assert.equal(assetHealth(rows[0]), "normal");
  assert.equal(assetHealth(rows[1]), "delayed");
  const counts = assetHealthCounts(rows, "");
  assert.equal(counts.normal, 1);
  assert.equal(counts.delayed, 1);
  assert.deepEqual(assetHealthCounts(rows, sites[0].id), { ...counts, delayed: 0 });
  assert.deepEqual(assetHealthCounts(rows, sites[1].id), { ...counts, normal: 0 });
});

test("counts nineteen normal assets and one delayed asset in a full batch", () => {
  const rows = Array.from({ length: 20 }, (_, index) =>
    row(index === 19 ? { ...active, lastReportAt: receivedAgo(180_001) } : active, asOf, `asset-${index}`),
  );
  assert.deepEqual(assetHealthCounts(rows, ""), {
    normal: 19, delayed: 1, "long-unreported": 0, "never-reported": 0,
    suspended: 0, outage: 0, pending: 0, inactive: 0,
  });
});
