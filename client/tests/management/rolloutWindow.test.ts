import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssetReadRow } from "../../src/components/management/assetBatchRead.ts";
import type { AssetRecord } from "../../src/components/management/contracts.ts";
import {
  matchesRollout, parseRolloutStart, rolloutAssessment, rolloutResult,
  type RolloutFilter, type RolloutResult,
} from "../../src/components/management/rolloutWindow.ts";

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
  const input = Object.freeze({ ...row, record });
  assert.equal(rolloutResult(input, start), "within");
  assert.deepEqual(rolloutAssessment(input, start), { result: "within", reason: null });
  assert.deepEqual(input, { ...row, record: { ...active, suspended: true, collectionOutage: true } });
});

test("distinguishes registration and receipt deadlines and accepts registration at the deadline", () => {
  const late = "2026-12-28T00:30:00.001Z";
  assert.deepEqual(rolloutAssessment({ ...row, record: { ...active, recordedAt: endUtc } }, start),
    { result: "within", reason: null });
  assert.deepEqual(rolloutAssessment({
    ...row, record: { ...active, recordedAt: late, lastReportAt: late, firstReceipt: { ...receipt, receivedAt: late } },
  }, start), { result: "late", reason: "등록 기한 초과" });
  assert.deepEqual(rolloutAssessment({
    ...row, record: { ...active, recordedAt: endUtc, lastReportAt: late, firstReceipt: { ...receipt, receivedAt: late } },
  }, start), { result: "late", reason: "첫 수신 기한 초과" });
  assert.deepEqual(rolloutAssessment({
    ...row, record: { ...active, recordedAt: "2026-12-27T23:59:59.999Z" },
  }, start), { result: "before", reason: "작업 시작 전 등록" });
});

test("allows the last representable deadline and rejects one millisecond beyond it", () => {
  const lastStart = "9999-12-31T23:29:59.999Z";
  const lastInstant = "9999-12-31T23:59:59.999Z";
  assert.equal(parseRolloutStart(lastStart), Date.parse(lastStart));
  assert.equal(parseRolloutStart("9999-12-31T23:30:00.000Z"), null);
  const boundary = {
    ...row, asOf: lastInstant,
    record: { ...active, recordedAt: lastStart, lastReportAt: lastInstant, firstReceipt: { ...receipt, receivedAt: lastInstant } },
  };
  assert.deepEqual(rolloutAssessment(boundary, Date.parse(lastStart)), { result: "within", reason: null });
  assert.equal(rolloutAssessment(boundary, Date.parse(lastStart) + 1).result, "unknown");
});

test("explains unknown assessments without including asset identifiers", () => {
  const id = "private-rollout-asset-id";
  const name = "private-rollout-asset-name";
  const record = { ...active, name };
  const cases: readonly [label: string, input: Partial<AssetReadRow>, meaning: RegExp][] = [
    ["missing", { record: null }, /기록.*(?:없|미확인)/],
    ["planned", { record: { kind: "planned", siteId: active.siteId, name } }, /설치.*예정/],
    ["retired", { record: { kind: "retired", siteId: active.siteId, generation: 3, retiredAt: endUtc } }, /퇴역/],
    ["non-registration event", { record: { ...record, event: "reactivated" } }, /최초.*등록/],
    ["missing expected generation", { expected: null }, /기대.*세대.*(?:없|미입력|입력|누락)/],
    ["unexpected generation", { expected: 4 }, /기대.*세대.*(?:불일치|다르|않)/],
    ["awaiting first report", { record: { ...record, firstReceipt: null, lastReportAt: null } }, /첫.*(?:보고|수신).*대기/],
    ["missing receipt evidence", { record: { ...record, firstReceipt: null } }, /(?:첫.*(?:보고|수신)|근거).*(?:없|누락|부족|미확인)/],
    ["receipt generation", { record: { ...record, firstReceipt: { ...receipt, generation: 4 } } }, /첫.*수신.*세대/],
    ["receipt sequence", { record: { ...record, firstReceipt: { ...receipt, sequence: 0 } } }, /첫.*수신.*(?:순번|순서)/],
    ["invalid timestamp", { asOf: "invalid" }, /시각/],
    ["receipt before registration", { record: { ...record, recordedAt: row.asOf } }, /시각.*(?:순서|역전|오류)|(?:순서|역전).*시각/],
    ["report before receipt", { record: { ...record, lastReportAt: startUtc } }, /시각/],
    ["report after lookup", { asOf: startUtc }, /시각/],
  ];
  for (const [label, input, meaning] of cases) {
    const { result, reason } = rolloutAssessment({ ...row, id, record, ...input }, start);
    assert.equal(result, "unknown", label);
    assert.ok(reason, label);
    assert.match(reason, meaning, label);
    assert.ok(!reason.includes(id) && !reason.includes(name), label);
  }
});

test("matches review and individual filters and passes rows without a time comparison", () => {
  const results: readonly RolloutResult[] = ["within", "late", "before", "unknown"];
  const filters: readonly RolloutFilter[] = ["all", "review", ...results];
  const expected: Readonly<Record<RolloutFilter, readonly RolloutResult[]>> = {
    all: results,
    review: ["late", "before", "unknown"],
    within: ["within"],
    late: ["late"],
    before: ["before"],
    unknown: ["unknown"],
  };
  for (const filter of filters) {
    assert.equal(matchesRollout(null, filter), true, filter);
    assert.deepEqual(results.filter(result => matchesRollout(result, filter)), expected[filter], filter);
  }
});
