import assert from "node:assert/strict";
import { test } from "node:test";
import { batchBuildRelation } from "../../src/components/management/batchBuildRelation.ts";
import type { BatchWatchItem } from "../../src/components/management/contracts.ts";

const received: BatchWatchItem = {
  id: "device-1", generation: 1, watchId: "d837fafd-7638-4893-a141-28a57b518276",
  state: "received", finishedAt: "2026-12-27T00:00:01.000Z", sequence: 2,
};

test("only a higher latest sequence indicates a follow-up report", () => {
  assert.equal(batchBuildRelation(received, 3), "후속 보고");
  assert.equal(batchBuildRelation(received, 2), "원작업과 동일 순번");
  assert.equal(batchBuildRelation(received, 1), "비교 불가");
});

test("missing latest report takes precedence over missing original receipt", () => {
  const waiting: BatchWatchItem = { ...received, state: "waiting", finishedAt: null, sequence: null };
  assert.equal(batchBuildRelation(received, null), "미보고");
  assert.equal(batchBuildRelation(waiting, null), "미보고");
  assert.equal(batchBuildRelation(waiting, 3), "원작업 수신 없음");
  assert.equal(batchBuildRelation({ ...received, sequence: null }, 3), "원작업 수신 없음");
  assert.equal(batchBuildRelation({ ...waiting, sequence: 2 }, 3), "원작업 수신 없음");
});

test("invalid sequences cannot establish a match or follow-up", () => {
  for (const sequence of [0, -1, 2.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    const invalid = { ...received, sequence };
    assert.equal(batchBuildRelation(invalid, 3), "비교 불가");
    assert.equal(batchBuildRelation(received, sequence), "비교 불가");
    assert.equal(batchBuildRelation(invalid, sequence), "비교 불가");
  }
});
