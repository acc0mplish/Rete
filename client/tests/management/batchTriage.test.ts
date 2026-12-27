import assert from "node:assert/strict";
import { test } from "node:test";
import type { BatchWatchItem } from "../../src/components/management/contracts.ts";
import { filterWatchItems, watchAdvice, watchGroup } from "../../src/components/management/batchTriage.ts";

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
