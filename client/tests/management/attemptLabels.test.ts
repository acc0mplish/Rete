import test from "node:test";
import assert from "node:assert/strict";
import {attemptLabels} from "../../src/components/management/attemptLabels.ts";

test("attemptLabels maps every attempt status to its Korean label", () => {
  assert.deepStrictEqual(attemptLabels, {
    excluded: "개별 확인 제외",
    none: "시도 없음",
    leased: "점유됨",
    started: "시작 응답 발급",
    expired: "점유 만료",
    closed: "점유 종료",
    checking: "결과 미확인",
    received: "동일 순번 수락",
  });
});
