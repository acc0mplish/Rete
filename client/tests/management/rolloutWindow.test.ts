import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssetReadRow } from "../../src/components/management/assetBatchRead.ts";
import type { AssetRecord } from "../../src/components/management/contracts.ts";
import { parseRolloutStart, rolloutResult } from "../../src/components/management/rolloutWindow.ts";

const startUtc = "2026-12-28T00:00:00.000Z";
const endUtc = "2026-12-28T00:30:00.000Z";
const start = Date.parse(startUtc);
const receipt = { generation: 3, sequence: 1, receivedAt: endUtc };
const registered = {
  kind: "active", siteId: "site", name: "asset", generation: 3, event: "registered",
  recordedAt: startUtc, lastReportAt: endUtc,
  suspended: false, collectionOutage: false,
} satisfies AssetRecord;
const active = { ...registered, firstReceipt: receipt };
const row: AssetReadRow = {
  id: "asset", record: active, expected: 3, asOf: "2026-12-28T01:00:00.000Z",
};

test("parses only canonical UTC rollout starts after trimming", () => {
  assert.equal(parseRolloutStart(`  ${startUtc}  `), start);
  for (const value of [
    "", "2026-12-28", "2026-12-28T00:00:00Z", "2026-12-28T00:00:00.000+00:00",
    "2026-02-30T00:00:00.000Z", "2026-12-28T24:00:00.000Z",
  ]) {
    assert.equal(parseRolloutStart(value), null, value);
  }
});

test("includes both endpoints and separates late receipt and early registration", () => {
  const late = "2026-12-28T00:30:00.001Z";
  assert.equal(rolloutResult(row, start), "within");
  assert.equal(rolloutResult({
    ...row, record: { ...active, firstReceipt: { ...receipt, receivedAt: startUtc } },
  }, start), "within");
  assert.equal(rolloutResult({
    ...row, record: { ...active, firstReceipt: { ...receipt, receivedAt: late }, lastReportAt: late },
  }, start), "late");
  assert.equal(rolloutResult({
    ...row, record: { ...active, recordedAt: "2026-12-27T23:59:59.999Z" },
  }, start), "before");
});

test("requires ordered timestamps and a representable window", () => {
  for (const invalid of [
    { ...row, record: { ...active, recordedAt: row.asOf } },
    { ...row, record: { ...active, lastReportAt: startUtc } },
    { ...row, asOf: startUtc },
    { ...row, asOf: "invalid" },
    { ...row, record: { ...active, firstReceipt: { ...receipt, receivedAt: "invalid" } } },
  ]) {
    assert.equal(rolloutResult(invalid, start), "unknown");
  }
  for (const invalid of [NaN, Infinity, 8_640_000_000_000_000]) {
    assert.equal(rolloutResult(row, invalid), "unknown");
  }
});

test("requires matching positive safe generations and a valid first receipt sequence", () => {
  for (const expected of [null, 4, 0, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(rolloutResult({ ...row, expected }, start), "unknown");
  }
  for (const record of [
    { ...active, generation: 4 },
    { ...active, firstReceipt: { ...receipt, generation: 4 } },
    ...[0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1].map(sequence => ({
      ...active, firstReceipt: { ...receipt, sequence },
    })),
  ]) {
    assert.equal(rolloutResult({ ...row, record }, start), "unknown");
  }
  for (const generation of [0, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(rolloutResult({
      ...row, expected: generation,
      record: { ...active, generation, firstReceipt: { ...receipt, generation } },
    }, start), "unknown");
  }
});

test("requires a registered asset with registration and report evidence", () => {
  const records: readonly (AssetRecord | null)[] = [
    null,
    { kind: "planned", siteId: active.siteId, name: active.name },
    { ...active, event: "replaced" },
    { ...active, event: "moved" },
    registered,
    { ...active, firstReceipt: null },
    { ...active, lastReportAt: null },
  ];
  for (const record of records) {
    assert.equal(rolloutResult({ ...row, record }, start), "unknown");
  }
});

test("preserves input and ignores current suspension and collection outage", () => {
  const record = Object.freeze({
    ...active, firstReceipt: Object.freeze({ ...receipt }), suspended: true, collectionOutage: true,
  });
  assert.equal(rolloutResult(Object.freeze({ ...row, record }), start), "within");
});
