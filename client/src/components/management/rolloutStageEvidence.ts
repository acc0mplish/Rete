import type { FollowupRow } from "./rolloutFollowup.ts";

export function stageKey(row: FollowupRow): string {
  return JSON.stringify([row.os, row.arch, row.target, row.stage]);
}

export function stageEvidence(rows: readonly FollowupRow[]): {
  total: number;
  met: number;
  required: number;
  shortfall: number;
  unresolved: number;
} | null {
  const first = rows[0];
  if (!first || !Number.isInteger(first.stage) || first.stage < 0 || first.stage > 3) return null;

  const { os, arch, target, stage } = first;
  const ids = new Set<string>();
  let met = 0;
  let unresolved = 0;

  for (const row of rows) {
    if (row.os !== os || row.arch !== arch || row.target !== target || row.stage !== stage || ids.has(row.id)) {
      return null;
    }
    ids.add(row.id);
    if (row.outcome === "met") met++;
    if (row.outcome === "waiting" || row.outcome === "unverified" || row.outcome === "changed") unresolved++;
  }

  const total = rows.length;
  const required = stage === 0 ? total : Math.floor(95 * total / 100) + 1;
  return { total, met, required, shortfall: Math.max(0, required - met), unresolved };
}
