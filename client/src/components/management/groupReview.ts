import type { GroupImpactPage } from "./contracts";

const reviewKeys = [
  "inventoryDown", "inventoryUp",
  "policyDown", "policyUp",
  "watchesDown", "watchesUp",
  "equal", "unchanged", "shares",
] as const;

export type GroupReviewKey = (typeof reviewKeys)[number];

export type GroupReviewBucket = {
  readonly key: GroupReviewKey;
  readonly ids: readonly string[];
};

export function groupReview(page: GroupImpactPage, includeTeamShares: boolean): readonly GroupReviewBucket[] {
  const buckets: Record<GroupReviewKey, Set<string>> = {
    inventoryDown: new Set(),
    inventoryUp: new Set(),
    policyDown: new Set(),
    policyUp: new Set(),
    watchesDown: new Set(),
    watchesUp: new Set(),
    equal: new Set(),
    unchanged: new Set(),
    shares: new Set(),
  };

  const { after } = page;
  for (const { id, before, changed, teamShares } of page.items) {
    if (!changed) {
      buckets.unchanged.add(id);
      continue;
    }

    if (after.inventory < before.inventory) buckets.inventoryDown.add(id);
    if (after.inventory > before.inventory) buckets.inventoryUp.add(id);
    if (after.policy < before.policy) buckets.policyDown.add(id);
    if (after.policy > before.policy) buckets.policyUp.add(id);
    if (after.watches < before.watches) buckets.watchesDown.add(id);
    if (after.watches > before.watches) buckets.watchesUp.add(id);

    if (after.inventory === before.inventory && after.policy === before.policy &&
        after.watches === before.watches) {
      buckets.equal.add(id);
    }
    if (includeTeamShares && (teamShares ?? 0) > 0) buckets.shares.add(id);
  }

  return reviewKeys
    .filter(key => includeTeamShares || key !== "shares")
    .map(key => ({ key, ids: [...buckets[key]] }));
}
