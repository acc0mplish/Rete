import type { FollowupRow } from "./rolloutFollowup.ts";

export type PilotImpact = {
  gaps: ReadonlySet<string>;
  affected: ReadonlySet<string>;
  groups: number;
};

export function pilotImpact(rows: readonly FollowupRow[]): PilotImpact | null {
  if (rows.length === 0) return null;

  const seen = new Set<string>();
  const gaps = new Set<string>();
  const affected = new Set<string>();
  const byGroup = new Map<string, { pilots: number; hasGap: boolean; followups: string[] }>();
  for (const { id, os, arch, target, stage, outcome } of rows) {
    if (seen.has(id) || !Number.isInteger(stage) || stage < 0 || stage > 3) return null;
    seen.add(id);

    const key = JSON.stringify([os, arch, target]);
    let group = byGroup.get(key);
    if (!group) {
      group = { pilots: 0, hasGap: false, followups: [] };
      byGroup.set(key, group);
    }
    if (stage === 0) {
      if (++group.pilots > 5) return null;
      if (outcome !== "met") {
        gaps.add(id);
        group.hasGap = true;
      }
    } else {
      group.followups.push(id);
    }
  }

  let groups = 0;
  for (const group of byGroup.values()) {
    if (group.pilots === 0) return null;
    if (!group.hasGap) continue;
    groups += 1;
    for (const id of group.followups) affected.add(id);
  }
  return { gaps, affected, groups };
}
