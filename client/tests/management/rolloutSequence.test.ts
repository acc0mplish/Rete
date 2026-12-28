import assert from "node:assert/strict";
import { test } from "node:test";
import type { FollowupRow } from "../../src/components/management/rolloutFollowup.ts";
import { rolloutSequence } from "../../src/components/management/rolloutSequence.ts";

function candidates(
  total: number,
  group: Partial<Pick<FollowupRow, "os" | "arch" | "target">> = {},
  prefix = "device",
): FollowupRow[] {
  return Array.from({ length: total }, (_, index) => ({
    id: `${prefix}-${index + 1}`,
    generation: 1,
    os: "macos",
    arch: "arm64",
    target: "2.0.0",
    ...group,
    stage: index < 5 ? 0 : index < 25 ? 1 : index < 65 ? 2 : 3,
    before: "1.0.0",
    after: group.target ?? "2.0.0",
    receivedAt: "2026-01-01T00:00:00Z",
    outcome: "met",
  }));
}

function withOutcome(row: FollowupRow, outcome: "below" | "waiting"): FollowupRow {
  return {
    ...row,
    outcome,
    after: outcome === "below" ? row.before : null,
    receivedAt: outcome === "below" ? row.receivedAt : null,
  };
}

function ids(rows: readonly FollowupRow[]): Set<string> {
  return new Set(rows.map(row => row.id));
}

test("112 candidates: first shortfall at 4/5 or 19/20 affects only subsequent stages", () => {
  for (const [gap, laterStart, affectedCount] of [[4, 5, 107], [24, 25, 87]]) {
    const rows = candidates(112);
    rows[gap] = withOutcome(rows[gap], "below");
    rows[25] = withOutcome(rows[25], "waiting");

    const impact = rolloutSequence(rows);
    assert.deepEqual(impact, {
      groups: 1,
      gaps: ids([rows[gap]]),
      affected: ids(rows.slice(laterStart)),
    });
    assert.equal(impact?.affected.size, affectedCount);
  }
});

test("39/40 met has no numeric shortfall but a waiting report still needs confirmation", () => {
  const rows = candidates(112);
  rows[64] = withOutcome(rows[64], "below");
  assert.deepEqual(rolloutSequence(rows), { groups: 0, gaps: new Set(), affected: new Set() });

  rows[64] = withOutcome(rows[64], "waiting");
  assert.deepEqual(rolloutSequence(rows), {
    groups: 1, gaps: ids([rows[64]]), affected: ids(rows.slice(65)),
  });
});

test("OS, architecture and target groups are independent, even with shuffled frozen rows", () => {
  const first = candidates(6, {}, "first");
  const second = candidates(26, { os: "windows" }, "second");
  const third = candidates(6, { arch: "x86_64" }, "third");
  const fourth = candidates(6, { target: "3.0.0" }, "fourth");
  first[0] = withOutcome(first[0], "below");
  second[5] = withOutcome(second[5], "waiting");
  const expected = {
    groups: 2, gaps: ids([first[0], second[5]]), affected: ids([first[5], second[25]]),
  };
  const rows = [...first, ...second, ...third, ...fourth];
  assert.deepEqual(rolloutSequence(rows), expected);
  const shuffled = rows.slice().reverse().map(row => Object.freeze({ ...row }));
  assert.deepEqual(rolloutSequence(Object.freeze(shuffled)), expected);
});

test("a final-stage gap counts without any later candidates, including at the cap", () => {
  for (const total of [66, 120]) {
    const rows = candidates(total);
    rows[total - 1] = withOutcome(rows[total - 1], "waiting");
    assert.deepEqual(rolloutSequence(rows), {
      groups: 1, gaps: ids([rows[total - 1]]), affected: new Set(),
    });
  }
});

test("rejects duplicate IDs within and across groups", () => {
  const rows = candidates(6);
  assert.equal(rolloutSequence([...rows.slice(0, 5), { ...rows[5], id: rows[0].id }]), null);
  assert.equal(rolloutSequence([...rows, ...candidates(1, { os: "windows" })]), null);
});

test("rejects empty input, unknown outcomes, invalid stages and malformed partitions", () => {
  const rows = candidates(66);
  assert.equal(rolloutSequence([]), null);
  assert.equal(rolloutSequence([{ ...rows[0], outcome: "unknown" as FollowupRow["outcome"] }]), null);
  for (const stage of [-1, 0.5, 4, NaN]) {
    assert.equal(rolloutSequence([{ ...rows[0], stage }]), null);
  }
  for (const stage of [0, 1, 2]) {
    assert.equal(rolloutSequence(rows.filter(row => row.stage !== stage)), null, `missing stage ${stage}`);
    const missing = rows.find(row => row.stage === stage);
    assert.equal(rolloutSequence(rows.filter(row => row !== missing)), null, `short stage ${stage}`);
  }
  assert.equal(rolloutSequence([...candidates(5), { ...rows[5], stage: 0 }]), null);
});

test("rejects more than 120 candidates even when each group has a valid partition", () => {
  assert.equal(rolloutSequence(candidates(121)), null);
  assert.equal(rolloutSequence([
    ...candidates(120), ...candidates(1, { os: "windows" }, "other"),
  ]), null);
});
