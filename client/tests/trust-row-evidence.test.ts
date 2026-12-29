import assert from "node:assert/strict";
import { test } from "node:test";
import { trustKst, trustRowAction } from "../src/components/management/trustRowEvidence.ts";
import { TRUST_ROLLOUT_STATUSES } from "../src/components/management/trustRolloutTypes.ts";
import type { TrustRolloutStatus } from "../src/components/management/trustRolloutTypes.ts";

test("gives each rollout status a distinct Korean next check", () => {
  const expectedTopic: Readonly<Record<TrustRolloutStatus, RegExp>> = {
    target: /새 키 실제 사용.*독립적으로 확인/,
    previous: /새 키 배포 상태/,
    unexpected: /승인된 조직 등록 경로/,
    unreported: /보고가 전송/,
    stale: /보고 지연 원인/,
    suspended: /보고 정지 사유.*재개 조건/,
    outage: /서버 수집 장애.*복구 상태/,
  };

  const actions = TRUST_ROLLOUT_STATUSES.map(status => {
    const action = trustRowAction(status);
    assert.match(action, expectedTopic[status], status);
    assert.match(action, /확인하세요\.$/, status);
    return action;
  });
  assert.equal(new Set(actions).size, TRUST_ROLLOUT_STATUSES.length);
});

test("labels KST and rolls over the calendar year at Seoul midnight", () => {
  const before = trustKst("2026-12-31T14:59:59.000Z");
  const after = trustKst("2026-12-31T15:00:00.000Z");

  assert.match(before, / KST$/);
  assert.match(after, / KST$/);
  assert.deepEqual(before.match(/\d+/g), ["2026", "12", "31", "23", "59", "59"]);
  assert.deepEqual(after.match(/\d+/g), ["2027", "01", "01", "00", "00", "00"]);
});

test("uses a safe fallback for invalid or ambiguous timestamps", () => {
  for (const invalid of ["", "invalid", "2026-02-30T00:00:00.000Z", "2026-12-31T15:00:00.000"]) {
    assert.equal(trustKst(invalid), "시각 확인 불가");
  }
});
