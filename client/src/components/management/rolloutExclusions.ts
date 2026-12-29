import type { BulkPreflightPage } from "./contracts.ts";
import { rolloutReason, type RolloutReason } from "./rolloutCandidates.ts";
import { rolloutFollowup } from "./rolloutFollowup.ts";
import { rolloutPlan } from "./rolloutPlan.ts";

export type ExclusionRow = {
  id: string;
  generation: number;
  before: RolloutReason;
  after: RolloutReason | null;
  kind: "candidate" | "same" | "different" | "generation";
};

export function rolloutExclusions(original: BulkPreflightPage, current: BulkPreflightPage): ExclusionRow[] | null {
  if (!rolloutFollowup(original, current)) return null;
  const baseline = rolloutPlan(original);
  if (!baseline) return null;

  return baseline.excluded.map(({ id, generation, reason: before, index }): ExclusionRow => {
    const item = current.items[index];
    if (item.generation !== generation) {
      return { id, generation, before, after: null, kind: "generation" };
    }

    const after = rolloutReason(item);
    if (after === null) return { id, generation, before, after, kind: "candidate" };
    return { id, generation, before, after, kind: after === before ? "same" : "different" };
  });
}
