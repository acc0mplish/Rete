import test from "node:test";
import assert from "node:assert/strict";
import { codeSummaryLabels } from "../../src/components/management/codeSummaryLabels.ts";

test("codeSummaryLabels exposes the exact user-facing labels", () => {
  assert.deepStrictEqual(codeSummaryLabels, {
    none: "미발급",
    pending: "사용 대기",
    consumed: "사용 확인",
    elapsed: "기간 종료 · 사용 여부 미확인",
    inactive: "비활성 · 사용 여부 미확인",
    unavailable: "본인 확인 근거 없음",
  });
});
