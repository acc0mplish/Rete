import assert from "node:assert/strict";
import { test } from "node:test";
import type { FollowupRow } from "../../src/components/management/rolloutFollowup.ts";
import { stageEvidence, stageKey } from "../../src/components/management/rolloutStageEvidence.ts";

const candidate: FollowupRow = {
  id: "synthetic-1", generation: 1, os: "macos", arch: "arm64", target: "2.0.0",
  stage: 0, before: "1.0.0", after: "2.0.0", receivedAt: "2026-01-01T00:00:00Z", outcome: "met",
};

function rowFor(stage: number, index: number, outcome: FollowupRow["outcome"]): FollowupRow {
  const after = outcome === "met" ? candidate.target : outcome === "below" ? candidate.before : null;
  return {
    ...candidate, id: `synthetic-${index + 1}`, stage, outcome, after,
    receivedAt: after === null ? null : candidate.receivedAt,
  };
}

function rowsFor(stage: number, total: number, met: number, remaining: FollowupRow["outcome"]): FollowupRow[] {
  return Array.from({ length: total }, (_, index) => rowFor(stage, index, index < met ? "met" : remaining));
}

test("stage 0 requires every candidate even when more than 95% have met the target", () => {
  assert.deepEqual(stageEvidence(rowsFor(0, 40, 39, "below")), {
    total: 40, met: 39, required: 40, shortfall: 1, unresolved: 0,
  });
  assert.deepEqual(stageEvidence(rowsFor(0, 1, 1, "below")), {
    total: 1, met: 1, required: 1, shortfall: 0, unresolved: 0,
  });
});

test("stages 1 through 3 require strictly more than 95% of candidates", () => {
  for (const stage of [1, 2, 3]) {
    assert.deepEqual(stageEvidence(rowsFor(stage, 19, 18, "below")), {
      total: 19, met: 18, required: 19, shortfall: 1, unresolved: 0,
    }, `stage ${stage}, below 95%`);
    assert.deepEqual(stageEvidence(rowsFor(stage, 20, 19, "below")), {
      total: 20, met: 19, required: 20, shortfall: 1, unresolved: 0,
    }, `stage ${stage}, exactly 95%`);
    assert.deepEqual(stageEvidence(rowsFor(stage, 40, 39, "unverified")), {
      total: 40, met: 39, required: 39, shortfall: 0, unresolved: 1,
    }, `stage ${stage}, above 95% with one unverified candidate`);
    assert.deepEqual(stageEvidence(rowsFor(stage, 40, 40, "below")), {
      total: 40, met: 40, required: 39, shortfall: 0, unresolved: 0,
    }, `stage ${stage}, no negative shortfall`);
  }
});

test("waiting, unverified, and changed each need additional review while below does not", () => {
  for (const outcome of ["waiting", "unverified", "changed"] as const) {
    assert.deepEqual(stageEvidence(rowsFor(1, 2, 0, outcome)), {
      total: 2, met: 0, required: 2, shortfall: 2, unresolved: 2,
    }, outcome);
  }
  const rows = (["waiting", "below", "met", "changed", "unverified"] as const)
    .map((outcome, index) => rowFor(1, index, outcome));
  assert.deepEqual(stageEvidence(Object.freeze(rows)), {
    total: 5, met: 1, required: 5, shortfall: 4, unresolved: 3,
  });
});

const differentStages: FollowupRow[] = [
  { ...candidate, os: "windows" },
  { ...candidate, arch: "x86_64" },
  { ...candidate, target: "3.0.0" },
  { ...candidate, stage: 1 },
];

test("stage key identifies the OS, architecture, target, and stage tuple", () => {
  const key = stageKey(candidate);
  assert.equal(key, JSON.stringify(["macos", "arm64", "2.0.0", 0]));
  assert.equal(stageKey({ ...candidate, id: "synthetic-2", generation: 2, outcome: "below" }), key);
  for (const row of differentStages) assert.notEqual(stageKey(row), key);
});

test("rejects empty evidence, mixed groups or stages, and duplicate device IDs", () => {
  assert.equal(stageEvidence([]), null);
  for (const row of differentStages) {
    assert.equal(stageEvidence([candidate, { ...row, id: "synthetic-2" }]), null, stageKey(row));
  }
  const [first, second, third] = rowsFor(2, 3, 2, "waiting");
  assert.equal(stageEvidence([first, second, { ...third, id: first.id, generation: 2 }]), null);
});

test("rejects every tested stage outside the integer range 0 through 3", () => {
  for (const stage of [-1, 0.5, 2.5, 4, NaN, Infinity, -Infinity]) {
    assert.equal(stageEvidence(rowsFor(stage, 2, 2, "below")), null, String(stage));
  }
});
