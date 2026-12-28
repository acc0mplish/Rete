import test from "node:test";
import assert from "node:assert/strict";
import {
  exceptionReasons,
  exceptionRetries,
} from "../../src/components/management/exceptionLabels.ts";

test("exceptionReasons maps each reason to its Korean label", () => {
  assert.deepEqual(exceptionReasons, {
    identity: "기기 식별",
    approval: "승인 대기",
    network: "네트워크",
    installation: "설치",
    other: "기타",
  });
});

test("exceptionRetries maps each retry state to its Korean label", () => {
  assert.deepEqual(exceptionRetries, {
    blocked: "조치 필요",
    ready: "재시도 가능",
    scheduled: "재시도 예정",
  });
});
