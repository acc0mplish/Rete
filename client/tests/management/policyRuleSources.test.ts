import assert from "node:assert/strict";
import { test } from "node:test";
import type { PolicyAction, PolicyPreviewItem } from "../../src/components/management/contracts.ts";
import {
  localDenialGap, localProjection, matchesRuleSource, policyImpact, ruleSources,
  type RuleSource, type SourceFilter,
} from "../../src/components/management/policyRuleSources.ts";

const priorities = ["deny", "approval_required", "allow"] as const satisfies readonly PolicyAction[];
const optionalRules = [...priorities, null];
const sourceOrder = ["organization", "group", "device"] as const satisfies readonly RuleSource[];
const observation = { version: 1, receivedAt: "2026-01-01T00:00:00Z" };

const base: PolicyPreviewItem = {
  id: "installation-a",
  generation: 1,
  groupId: "group-a",
  organization: "allow",
  group: null,
  device: null,
  proposed: "allow",
  conflict: false,
  local: "unknown",
  effective: "unknown",
};

test("compares every projected and reported restriction level without mutating the item", () => {
  const expected = [
    ["unchanged", "stricter", "stricter"],
    ["looser", "unchanged", "stricter"],
    ["looser", "looser", "unchanged"],
  ] as const;
  const report = Object.freeze({ ...observation });
  for (const [projectedIndex, proposed] of priorities.entries()) {
    for (const [effectiveIndex, effective] of priorities.entries()) {
      const item = Object.freeze({
        ...base, organization: proposed, proposed, local: "allow", effective, observation: report,
      } as const);
      assert.equal(policyImpact(item), expected[projectedIndex][effectiveIndex], `${proposed} vs ${effective}`);
    }
  }
});

test("preserves local denial and marks missing or unknown reports as unverified", () => {
  const localDeny = { ...base, observation, local: "deny", effective: "deny" } as const;
  assert.equal(policyImpact(localDeny), "unchanged");
  assert.equal(policyImpact({ ...localDeny, effective: "approval_required" }), "stricter");
  assert.equal(policyImpact({ ...base, local: "deny", effective: "allow" }), "unverified");
  assert.equal(policyImpact({ ...localDeny, effective: "unknown" }), "unverified");
  assert.equal(policyImpact({ ...localDeny, local: "unknown" }), "unverified");
});

test("returns every winning source in organization, group, device order across all rule combinations", () => {
  for (const organization of priorities) {
    for (const group of optionalRules) {
      for (const device of optionalRules) {
        const rules = { organization, group, device };
        const actions = [organization, group, device];
        const proposed = priorities.find(action => actions.includes(action)) ?? organization;
        const conflict = actions.some(action => action !== null && action !== proposed);
        const item = { ...base, ...rules, proposed, conflict };
        const expected = sourceOrder.filter(source => rules[source] === proposed);
        const context = JSON.stringify({ ...rules, proposed, conflict });

        assert.deepEqual(ruleSources(item), expected, context);
        assert.equal(matchesRuleSource(item, "all"), true, context);
        for (const source of sourceOrder) {
          assert.equal(matchesRuleSource(item, source), expected.includes(source), `${source}: ${context}`);
        }
        assert.equal(matchesRuleSource(item, "multiple"), expected.length >= 2, context);

        assert.deepEqual(localProjection({ ...item, observation, local: "allow", effective: "allow" }), {
          action: proposed,
          sources: proposed === "allow" ? [...expected, "local"] : expected,
        }, context);
        assert.deepEqual(localProjection({ ...item, observation, local: "deny", effective: "deny" }), {
          action: "deny",
          sources: [...sourceOrder.filter(source => rules[source] === "deny"), "local"],
        }, context);
      }
    }
  }
});

test("local projection requires known report values and does not use the historical effective action", () => {
  assert.equal(localProjection(base), null);
  assert.equal(localProjection({ ...base, local: "deny", effective: "deny" }), null);
  assert.equal(localProjection({ ...base, observation, effective: "deny" }), null);
  assert.equal(localProjection({ ...base, observation, local: "deny" }), null);
  assert.deepEqual(localProjection({
    ...base, observation, local: "allow", effective: "deny",
  }), { action: "allow", sources: ["organization", "local"] });
});

test("local denial gap requires a reported local deny and a permissive draft, regardless of effective action", () => {
  const cases: readonly [string, Partial<PolicyPreviewItem>, boolean][] = [
    ["unreported", {}, false],
    ["no observation with local deny", { local: "deny", effective: "deny" }, false],
    ["reported local allow with effective deny", { observation, local: "allow", effective: "deny" }, false],
    ["reported unknown local with effective deny", { observation, effective: "deny" }, false],
    ["draft denies too", { observation, local: "deny", effective: "deny", organization: "deny", proposed: "deny" }, false],
    ["draft allows with effective deny", { observation, local: "deny", effective: "deny" }, true],
    ["draft allows with effective allow", { observation, local: "deny", effective: "allow" }, true],
    ["draft requires approval with effective approval and rule conflict", {
      observation, local: "deny", effective: "approval_required",
      group: "approval_required", proposed: "approval_required", conflict: true,
    }, true],
  ];
  const filter: SourceFilter = "localDeny";
  for (const [name, overrides, expected] of cases) {
    const item = { ...base, ...overrides };
    assert.equal(localDenialGap(item), expected, name);
    assert.equal(matchesRuleSource(item, filter), expected, name);
  }
});
