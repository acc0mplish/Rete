import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createSyntheticSupportDispatch, type SyntheticSupportCheck,
} from "../../management/supportCheckpoint.ts";

const baseline: SyntheticSupportCheck = {
  organization: "org", device: "device", generation: 1, context: {}, report: "receipt-1", policyRevision: "policy-1",
  evidence: {
    permission: "allowed", report: "fresh", platform: "supported", installation: "supported",
    session: "active", lock: "unlocked", policy: "allow", approval: "not-required",
  },
};

test("a committed update invalidates a pending dispatch even after the old state returns", async () => {
  const cases = [
    [null, "invalidated"],
    [{ ...baseline, context: {} }, "invalidated"],
    [{ ...baseline, report: "receipt-2" }, "changed"],
    [{ ...baseline, policyRevision: "policy-2" }, "changed"],
    [{ ...baseline, evidence: { ...baseline.evidence, approval: "approved" } }, "changed"],
    [{ ...baseline, evidence: { ...baseline.evidence, report: "stale" } }, "blocked"],
    [{ ...baseline, evidence: { ...baseline.evidence, permission: "denied" } }, "blocked"],
  ] as const;
  for (const [intermediate, expected] of cases) {
    let finish!: (check: SyntheticSupportCheck) => void;
    const read = new Promise<SyntheticSupportCheck>(resolve => { finish = resolve; });
    const checkpoint = createSyntheticSupportDispatch(baseline, () => read, () => baseline.context);
    const pending = checkpoint(() => assert.fail("invalidated checkpoint dispatched"));
    checkpoint.observe(intermediate);
    checkpoint.observe(baseline);
    finish(baseline);
    assert.equal(await pending, expected);
  }
});

test("dispatch requires all affirmative final evidence and complete identifiers", async () => {
  const dispatch = () => assert.fail("incomplete checkpoint dispatched");
  for (const field of Object.keys(baseline.evidence)) {
    const newest = { ...baseline, evidence: { ...baseline.evidence, [field]: "unknown" } };
    const run = createSyntheticSupportDispatch(baseline, async () => newest, () => baseline.context);
    assert.equal(await run(dispatch), "blocked", field);
  }
  for (const incomplete of [{ report: "" }, { policyRevision: " " }, { generation: 0 }]) {
    const run = createSyntheticSupportDispatch({ ...baseline, ...incomplete }, async () => {
      assert.fail("incomplete initial checkpoint read inventory");
    }, () => baseline.context);
    assert.equal(await run(dispatch), "blocked");
  }
});
