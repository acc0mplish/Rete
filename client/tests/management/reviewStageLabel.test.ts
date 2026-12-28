import { test } from "node:test";
import assert from "node:assert/strict";
import { reviewStageLabel } from "../../src/components/management/reviewStageLabel.ts";

test("reviewStageLabel maps observedAt to the observation-start label", () => {
  assert.equal(reviewStageLabel("observedAt"), "관측 시작");
});

test("reviewStageLabel maps reviewAt to the review-recommended label", () => {
  assert.equal(reviewStageLabel("reviewAt"), "점검 권장");
});

test("reviewStageLabel maps priorityAt to the priority-review label", () => {
  assert.equal(reviewStageLabel("priorityAt"), "우선 점검");
});
