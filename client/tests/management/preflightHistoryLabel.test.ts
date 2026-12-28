import test from "node:test";
import assert from "node:assert/strict";
import { preflightHistoryLabel } from "../../src/components/management/preflightHistoryLabel.ts";

test("preflightHistoryLabel returns 0-count label", () => {
  assert.equal(preflightHistoryLabel(0), "플랫폼 점검 이력 0건");
});

test("preflightHistoryLabel returns 20-count label", () => {
  assert.equal(preflightHistoryLabel(20), "플랫폼 점검 이력 20건");
});
