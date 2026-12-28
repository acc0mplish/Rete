import test from "node:test";
import assert from "node:assert/strict";
import {assetBatchLabels} from "../../src/components/management/assetBatchLabels.ts";

test("assetBatchLabels exposes the exact label map", () => {
  assert.deepStrictEqual(assetBatchLabels, {
    match: "일치",
    mismatch: "불일치",
    unknown: "비교 불가",
    omitted: "기대 세대 미입력",
  });
});
