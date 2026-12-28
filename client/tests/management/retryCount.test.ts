import test from "node:test";
import assert from "node:assert/strict";
import { retryCount } from "../../src/components/management/retryCount.ts";

test("retryCount formats 1 device", () => {
  assert.equal(retryCount(1), "1대 정기 보고 재확인");
});

test("retryCount formats 100 devices", () => {
  assert.equal(retryCount(100), "100대 정기 보고 재확인");
});
