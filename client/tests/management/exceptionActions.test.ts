import test from "node:test";
import assert from "node:assert/strict";
import { exceptionActions } from "../../src/components/management/exceptionActions.ts";

test("exceptionActions exposes the expected Korean labels", () => {
  assert.deepEqual(exceptionActions, {
    save: "저장",
    takeover: "담당 인수",
    clear: "해제",
    invalidate: "자동 무효화",
  });
});
