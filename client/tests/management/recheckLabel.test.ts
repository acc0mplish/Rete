import { test } from "node:test";
import assert from "node:assert/strict";
import { recheckLabel } from "../../src/components/management/recheckLabel.ts";

test("recheckLabel returns 근거 변경 when evidence changed", () => {
  assert.equal(recheckLabel(true), "근거 변경");
});

test("recheckLabel returns 근거 동일 when evidence is unchanged", () => {
  assert.equal(recheckLabel(false), "근거 동일");
});
