import type { FollowupRow } from "./rolloutFollowup.ts";
import { stageEvidence } from "./rolloutStageEvidence.ts";

export type SequenceImpact = {
  groups: number;
  gaps: ReadonlySet<string>;
  affected: ReadonlySet<string>;
};

const outcomes = new Set<FollowupRow["outcome"]>(["met", "below", "waiting", "unverified", "changed"]);
const stageLimits = [5, 20, 40, 55];

export function rolloutSequence(rows: readonly FollowupRow[]): SequenceImpact | null {
  if (rows.length === 0 || rows.length > 120) return null;

  const seen = new Set<string>();
  const grouped = new Map<string, FollowupRow[][]>();
  for (const row of rows) {
    const { id, os, arch, target, stage, outcome } = row;
    if (seen.has(id) || !outcomes.has(outcome) || !Number.isInteger(stage) || stage < 0 || stage > 3) {
      return null;
    }
    seen.add(id);

    const key = JSON.stringify([os, arch, target]);
    let stages = grouped.get(key);
    if (!stages) {
      stages = [[], [], [], []];
      grouped.set(key, stages);
    }
    stages[stage].push(row);
  }

  const gaps = new Set<string>();
  const affected = new Set<string>();
  let groups = 0;
  for (const stages of grouped.values()) {
    let remaining = stages.reduce((total, stage) => total + stage.length, 0);
    let foundGap = false;
    for (const [index, stage] of stages.entries()) {
      if (stage.length !== Math.min(remaining, stageLimits[index])) return null;
      remaining -= stage.length;
      if (stage.length === 0) continue;

      if (foundGap) {
        for (const { id } of stage) affected.add(id);
        continue;
      }

      const evidence = stageEvidence(stage);
      if (!evidence) return null;
      if (evidence.shortfall === 0 && evidence.unresolved === 0) continue;

      groups++;
      foundGap = true;
      for (const { id, outcome } of stage) {
        if (outcome !== "met") gaps.add(id);
      }
    }
  }
  return { groups, gaps, affected };
}
