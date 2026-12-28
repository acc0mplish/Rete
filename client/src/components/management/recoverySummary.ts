import type { GroupRecoveriesPage } from "./contracts.ts";

type RecoveryTarget = {
  status: "delayed" | "long-unreported" | "never-reported";
  count: number;
};

export function recoveryBreakdown(page: GroupRecoveriesPage) {
  const { impact, counts } = page;
  if (page.device !== null || page.collectionOutage || !impact) return null;

  const { normal } = impact;
  const { observing, confirmed } = counts;
  if (![normal, observing, confirmed].every(count => Number.isSafeInteger(count) && count >= 0)) return null;

  const evidence = observing + confirmed;
  if (evidence > normal) return null;

  return { normal, observing, confirmed, withoutEvidence: normal - evidence };
}

export function recoverySummary(page: GroupRecoveriesPage) {
  const { impact, counts, phase } = page;
  if (page.device !== null || page.collectionOutage || !impact) return null;

  const matching = phase === null ? counts.observing + counts.confirmed : counts[phase];
  const targets: RecoveryTarget[] = [
    { status: "delayed", count: impact.delayed },
    { status: "long-unreported", count: impact.longUnreported },
    { status: "never-reported", count: impact.never },
  ];

  return {
    late: impact.delayed + impact.longUnreported,
    never: impact.never,
    matching,
    hidden: matching - page.items.length,
    targets: targets.filter(target => target.count > 0),
  };
}
