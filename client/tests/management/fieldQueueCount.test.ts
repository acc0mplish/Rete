import test from "node:test";
import assert from "node:assert/strict";
import { fieldQueueCount } from "../../src/components/management/fieldQueueCount.ts";

test("fieldQueueCount formats zero suspended installations", () => {
  assert.equal(fieldQueueCount(0), "관리 보고 정지 0대");
});

test("fieldQueueCount formats twenty suspended installations", () => {
  assert.equal(fieldQueueCount(20), "관리 보고 정지 20대");
});
