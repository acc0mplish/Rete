import assert from "node:assert/strict";
import { test } from "node:test";
import { reviewInstallation } from "../../management/installationReview.ts";
import type { AssetRecord } from "../../src/components/management/contracts.ts";

const asOf = "2026-12-30T00:00:00.000Z";
const after = "2026-12-30T00:01:00.000Z";
const active = {
  kind: "active", siteId: "fixture-site", name: "Fixture", generation: 2, event: "replaced",
  recordedAt: asOf, lastReportAt: null, suspended: false, collectionOutage: false,
} satisfies AssetRecord;

test("compares only generations actually present in registry records", () => {
  const planned = { kind: "planned", siteId: active.siteId, name: active.name } satisfies AssetRecord;
  const retired = { kind: "retired", siteId: active.siteId, generation: 2, retiredAt: asOf } satisfies AssetRecord;
  for (const [record, label] of [[null, "확인 가능한 기록 없음"], [planned, "설치 예정"]] as const) {
    const result = reviewInstallation(record, asOf, 2);
    assert.equal(result.installation, label);
    assert.equal(result.generation, null);
    assert.equal(result.comparison, "비교 불가");
    assert.deepEqual(result.warnings, []);
    assert.equal(result.actions.length, 1);
  }
  assert.equal(reviewInstallation(retired, asOf, 2).comparison, "일치");
  assert.equal(reviewInstallation(retired, asOf, null).installation, "퇴역");
  assert.equal(reviewInstallation(active, asOf, null).comparison, null);
});

test("preserves simultaneous evidence and gives a follow-up for each issue", () => {
  const result = reviewInstallation({
    ...active, suspended: true, collectionOutage: true, lastReportAt: after,
  }, asOf, 1);
  assert.equal(result.installation, "활성 등록");
  assert.equal(result.comparison, "불일치");
  assert.deepEqual(result.warnings, ["보고 정지", "사업장 보고 수집 장애"]);
  assert.equal(result.actions.length, 4);
  for (const keyword of ["작업을 보류", "재개 절차", "수집 복구", "시각을 확인"]) {
    assert.ok(result.actions.some(action => action.includes(keyword)), keyword);
  }
});

test("separates absent reports, observed receipts, and reporting suspension", () => {
  assert.match(reviewInstallation(active, asOf, 2).actions.join(), /첫 수신 이후/);
  assert.doesNotMatch(
    reviewInstallation({ ...active, suspended: true }, asOf, 2).actions.join(), /첫 수신 이후/,
  );
  assert.deepEqual(reviewInstallation({ ...active, lastReportAt: asOf }, asOf, 2).warnings, []);
  assert.match(reviewInstallation({ ...active, lastReportAt: asOf }, asOf, 2).actions.join(), /작업 허용 여부/);
});
