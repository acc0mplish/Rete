import assert from "node:assert/strict";
import { test } from "node:test";
import { projectMacPermissionRecheck } from "../src/lib/macPermissionReport.ts";

const sample = (time: number, screen: boolean, input: boolean) => ({
  permissions: { screen, input },
  checkedAt: new Date(time),
});

test("recheck compares screen and input independently", () => {
  const previous = sample(1000, true, false);
  const current = sample(2000, false, true);
  assert.deepEqual(projectMacPermissionRecheck(previous, current), {
    ...current,
    delta: { screen: "unknown", input: "passed" },
  });
  assert.deepEqual(projectMacPermissionRecheck(current, sample(3000, true, false)).delta,
    { screen: "passed", input: "unknown" });
});

test("first, equal-time, backward, and invalid checks supply no comparison", () => {
  const current = sample(2000, false, true);
  for (const previous of [null, sample(2000, true, false), sample(3000, true, false), sample(NaN, true, false)]) {
    assert.equal(projectMacPermissionRecheck(previous, current).delta, null);
  }
  assert.equal(projectMacPermissionRecheck(current, sample(NaN, true, false)).delta, null);
});
