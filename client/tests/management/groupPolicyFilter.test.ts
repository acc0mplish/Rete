import assert from "node:assert/strict";
import {test} from "node:test";
import {groupPolicyFilter} from "../../src/components/management/groupPolicyFilter.ts";

test("groupPolicyFilter maps terminal and clipboard modules across same, different, and unknown statuses", () => {
  const cases: ReadonlyArray<{
    readonly policyModule: "terminal" | "clipboard";
    readonly status: "same" | "different" | "unknown";
    readonly expected: string;
  }> = [
    {policyModule: "terminal", status: "same", expected: "terminal:same"},
    {policyModule: "terminal", status: "different", expected: "terminal:different"},
    {policyModule: "terminal", status: "unknown", expected: "terminal:unverified"},
    {policyModule: "clipboard", status: "same", expected: "clipboard.text-image:same"},
    {policyModule: "clipboard", status: "different", expected: "clipboard.text-image:different"},
    {policyModule: "clipboard", status: "unknown", expected: "clipboard.text-image:unverified"},
  ];

  for (const {policyModule, status, expected} of cases) {
    assert.strictEqual(groupPolicyFilter(policyModule, status), expected);
  }
});

test("groupPolicyFilter maps clipboard to clipboard.text-image and unknown to unverified", () => {
  assert.strictEqual(groupPolicyFilter("terminal", "same"), "terminal:same");
  assert.strictEqual(groupPolicyFilter("terminal", "different"), "terminal:different");
  assert.strictEqual(groupPolicyFilter("terminal", "unknown"), "terminal:unverified");
  assert.strictEqual(groupPolicyFilter("clipboard", "same"), "clipboard.text-image:same");
  assert.strictEqual(groupPolicyFilter("clipboard", "different"), "clipboard.text-image:different");
  assert.strictEqual(groupPolicyFilter("clipboard", "unknown"), "clipboard.text-image:unverified");
});
