import test from "node:test";
import assert from "node:assert/strict";
import { groupPolicyLabels } from "../../src/components/management/groupPolicyLabels.ts";

test("groupPolicyLabels exposes the exact Korean status labels", () => {
  assert.deepEqual(groupPolicyLabels, {
    same: "일치",
    different: "차이",
    unknown: "미확인",
  });
});
