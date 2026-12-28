import test from "node:test";
import assert from "node:assert/strict";
import { exceptionCount } from "../../src/components/management/exceptionCount.ts";

test("exceptionCount formats 0 devices", () => {
  assert.equal(exceptionCount(0), "등록 예외 0대");
});

test("exceptionCount formats 100 devices", () => {
  assert.equal(exceptionCount(100), "등록 예외 100대");
});
