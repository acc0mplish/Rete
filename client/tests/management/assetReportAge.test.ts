import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssetReadRow } from "../../src/components/management/assetBatchRead.ts";
import {
  reportAge, reportAgeCounts, reportAgeLabels,
} from "../../src/components/management/assetHealth.ts";
import type { AssetRecord } from "../../src/components/management/contracts.ts";

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const receiptTime = Date.parse("2026-01-01T00:00:00.000Z");
const asOf = (age: number) => new Date(receiptTime + age).toISOString();
const active: Extract<AssetRecord, { kind: "active" }> = {
  kind: "active", siteId: "site", name: "Fixture asset", generation: 1,
  event: "registered", recordedAt: asOf(-day), lastReportAt: asOf(0),
  suspended: false, collectionOutage: false,
};

function row(age: number, record: AssetRecord | null = active, id = "asset"): AssetReadRow {
  return { id, record, expected: 1, asOf: asOf(age) };
}

test("classifies report age on either side of each millisecond boundary", () => {
  const cases = [
    [15 * minute - 1, null],
    [15 * minute, null],
    [15 * minute + 1, "under-hour"],
    [hour - 1, "under-hour"],
    [hour, "under-day"],
    [hour + 1, "under-day"],
    [day - 1, "under-day"],
    [day, "day-plus"],
    [day + 1, "day-plus"],
  ] as const;
  for (const [age, expected] of cases) {
    assert.equal(reportAge(row(age)), expected, `${age} ms`);
  }
  assert.deepEqual(reportAgeLabels, {
    "under-hour": "15분 초과 1시간 미만",
    "under-day": "1시간 이상 24시간 미만",
    "day-plus": "24시간 이상",
  });
});

test("excludes rows that are not active long-unreported assets", () => {
  const cases = [
    ["suspended", row(day, { ...active, suspended: true })],
    ["collection outage", row(day, { ...active, collectionOutage: true })],
    ["both suppression flags", row(day, { ...active, suspended: true, collectionOutage: true })],
    ["never reported", row(day, { ...active, lastReportAt: null })],
    ["future receipt", row(-1)],
    ["invalid receipt time", row(day, { ...active, lastReportAt: "invalid" })],
    ["missing snapshot time", { ...row(day), asOf: "" }],
    ["invalid snapshot time", { ...row(day), asOf: "invalid" }],
    ["normal", row(0)],
    ["missing record", row(day, null)],
    ["planned", row(day, { kind: "planned", siteId: "site", name: active.name })],
    ["retired", row(day, { kind: "retired", siteId: "site", generation: 1, retiredAt: asOf(day) })],
  ] as const;
  for (const [label, asset] of cases) {
    assert.equal(reportAge(asset), null, label);
  }
  assert.deepEqual(reportAgeCounts(cases.map(([, asset]) => asset), ""), {
    "under-hour": 0, "under-day": 0, "day-plus": 0,
  });
});

test("counts by each row's snapshot and exact site ID without mutating inputs", () => {
  const rows = [
    row(day, { ...active, siteId: "site-east" }, "first"),
    row(hour - 1, { ...active }, "second"),
    row(hour, { ...active }, "third"),
    row(day + 1, { ...active, collectionOutage: true }, "fourth"),
  ];
  const original = rows.map(asset => ({ ...asset, record: { ...asset.record } }));
  for (const asset of rows) {
    Object.freeze(asset.record);
    Object.freeze(asset);
  }
  Object.freeze(rows);

  assert.deepEqual(rows.map(reportAge), ["day-plus", "under-hour", "under-day", null]);
  assert.deepEqual(reportAgeCounts(rows, ""), {
    "under-hour": 1, "under-day": 1, "day-plus": 1,
  });
  assert.deepEqual(reportAgeCounts(rows, "site"), {
    "under-hour": 1, "under-day": 1, "day-plus": 0,
  });
  assert.deepEqual(reportAgeCounts(rows, "site-east"), {
    "under-hour": 0, "under-day": 0, "day-plus": 1,
  });
  assert.deepEqual(reportAgeCounts(rows, "missing-site"), {
    "under-hour": 0, "under-day": 0, "day-plus": 0,
  });
  assert.deepEqual(rows, original);
});
