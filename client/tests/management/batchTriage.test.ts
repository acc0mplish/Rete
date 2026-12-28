import assert from "node:assert/strict";
import { test } from "node:test";
import type { BatchWatchItem, BatchWatchPage, ReportWatchAttempt } from "../../src/components/management/contracts.ts";
import { filterWatchItems, manualAttemptIds, watchAdvice, watchGroup } from "../../src/components/management/batchTriage.ts";

const expected = {
  busy: ["excluded", /진행 중인 확인 작업/],
  suspended: ["excluded", /정지된 사유/],
  waiting: ["waiting", /기존 확인 작업을 다시 조회/],
  received: ["received", /정기 보고 수신/],
  expired: ["unfinished", /최근 보고와 연결 상태/],
  interrupted: ["unfinished", /등록 세대와 관리 보고 정지 여부/],
  cancelled: ["unfinished", /취소 이력/],
} as const satisfies Record<BatchWatchItem["state"], readonly [string, RegExp]>;

function item(id: string, state: BatchWatchItem["state"], watchId: string | null): BatchWatchItem {
  return Object.freeze({ id, state, watchId, generation: 1, finishedAt: null, sequence: null });
}

test("모든 상태의 분류와 안내를 제공한다", () => {
  for (const state of Object.keys(expected) as (keyof typeof expected)[]) {
    const [group, advice] = expected[state];
    assert.equal(watchGroup(state), group);
    assert.match(watchAdvice(state), advice);
  }
});

test("후속 점검에는 제외 및 미완료 상태만 원래 순서로 남는다", () => {
  const items = Object.freeze((Object.keys(expected) as (keyof typeof expected)[])
    .map(state => item(state, state, null)));
  assert.deepEqual(filterWatchItems(items, "all", "  ", true).map(row => row.state), [
    "busy", "suspended", "expired", "interrupted", "cancelled",
  ]);
  assert.deepEqual(filterWatchItems(items, "all", "", false), items);
});

test("상태, 후속 점검, ID 검색을 함께 적용하고 입력을 보존한다", () => {
  const byDevice = item("Device-AbC-1", "expired", null);
  const byWatch = item("Device-2", "expired", "Watch-AbC-2");
  const wrongState = item("Device-AbC-3", "busy", null);
  const noMatch = item("Device-4", "expired", null);
  const waiting = item("Device-5", "waiting", "Watch-AbC-5");
  const original = [byDevice, byWatch, wrongState, noMatch, waiting];
  const items = Object.freeze([...original]);

  assert.deepEqual(filterWatchItems(items, "expired", "  aBc  ", true), [byDevice, byWatch]);
  assert.deepEqual(filterWatchItems(items, "waiting", "abc", true), []);
  assert.deepEqual(filterWatchItems(items, "waiting", "abc", false), [waiting]);
  assert.deepEqual(filterWatchItems(items, "all", "null", false), []);
  assert.deepEqual(items, original);
});

function attemptHistory(count: number, latestState: ReportWatchAttempt["state"] = "expired"): ReportWatchAttempt[] {
  const start = Date.parse("2026-12-28T01:00:00.000Z");
  return Array.from({ length: count }, (_, index) => {
    const claimedAt = start + index * 60_000;
    const state = index === count - 1 ? latestState : "expired";
    return {
      attempt: index + 1,
      state,
      sequence: 42,
      claimedAt: new Date(claimedAt).toISOString(),
      startedAt: state === "expired" ? null : new Date(claimedAt + 1_000).toISOString(),
      expiresAt: new Date(claimedAt + 60_000).toISOString(),
    };
  });
}

test("최신 설치본 시도에서 결과 미확인과 3회 점유 만료만 수동 대조에 포함한다", () => {
  const rows = [
    { id: "checking", watchId: "10000000-0000-4000-8000-000000000001", attempts: attemptHistory(1, "checking") },
    { id: "expired-3", watchId: "10000000-0000-4000-8000-000000000002", attempts: attemptHistory(3) },
    { id: "expired-1", watchId: "10000000-0000-4000-8000-000000000003", attempts: attemptHistory(1) },
    { id: "expired-2", watchId: "10000000-0000-4000-8000-000000000004", attempts: attemptHistory(2) },
    { id: "malformed", watchId: "watch-invalid", attempts: attemptHistory(1, "checking") },
    { id: "excluded", watchId: null, attempts: attemptHistory(1, "checking") },
    { id: "started", watchId: "10000000-0000-4000-8000-000000000005", attempts: attemptHistory(3, "started") },
    { id: "received", watchId: "10000000-0000-4000-8000-000000000006", attempts: attemptHistory(3, "received") },
    { id: "none", watchId: "10000000-0000-4000-8000-000000000007", attempts: [] },
  ] satisfies NonNullable<BatchWatchPage["attempts"]>;

  assert.deepEqual(manualAttemptIds(rows), new Set(["checking", "expired-3"]));
});

test("수동 대조와 기존 후속 점검을 합치고 상태와 검색을 함께 적용한다", () => {
  const checking = item("device-1", "received", "12abcdef-0000-4000-8000-000000000008");
  const expired = item("device-2", "waiting", "10000000-0000-4000-8000-000000000009");
  const existing = item("device-3", "expired", "10000000-0000-4000-8000-000000000010");
  const other = item("device-4", "waiting", "10000000-0000-4000-8000-000000000011");
  const items = Object.freeze([checking, expired, existing, other]);
  const manual = manualAttemptIds([
    { id: checking.id, watchId: checking.watchId, attempts: attemptHistory(1, "checking") },
    { id: expired.id, watchId: expired.watchId, attempts: attemptHistory(3) },
  ]);

  assert.deepEqual(filterWatchItems(items, "all", "", true, undefined, manual), [checking, expired, existing]);
  assert.deepEqual(filterWatchItems(items, "received", "  ABCDEF  ", true, undefined, manual), [checking]);
  assert.deepEqual(filterWatchItems(items, "waiting", "device-", true, undefined, manual), [expired]);
  assert.deepEqual(filterWatchItems(items, "waiting", "ABCDEF", true, undefined, manual), []);
  assert.deepEqual(filterWatchItems(items, "all", "", true), [existing]);
});
