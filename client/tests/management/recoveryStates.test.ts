import test from "node:test";
import assert from "node:assert/strict";
import { recoveryStates } from "../../src/components/management/recoveryStates.ts";

test("recoveryStates maps each recovery status to its Korean label", () => {
  assert.deepEqual(recoveryStates, {
    none: "회수 기록 없음",
    pending: "현장 회수 대기",
    confirmed: "실물 회수 확인",
  });
});
