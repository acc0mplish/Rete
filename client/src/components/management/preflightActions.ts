import type { BulkPreflightItem } from "./contracts.ts";
import { checkReasons } from "./preflightTriage.ts";

export type PreflightAction = "evidence" | "space" | "platform" | "unknown" | "none";

const unavailableStatuses = ["suspended", "outage", "never", "stale", "missing"];

export function preflightAction(item: BulkPreflightItem): PreflightAction {
  if (item.preflight === null || unavailableStatuses.includes(item.status)) return "evidence";

  const reasons = checkReasons(item);
  if (reasons.includes("space")) return "space";
  if (reasons.includes("windows") || reasons.includes("macos") || reasons.includes("linux")) return "platform";
  if (reasons.includes("unknown")) return "unknown";
  return "none";
}

export function actionCounts(items: readonly BulkPreflightItem[]): Record<PreflightAction, number> {
  const counts = { evidence: 0, space: 0, platform: 0, unknown: 0, none: 0 };
  for (const item of items) {
    counts[preflightAction(item)] += 1;
  }
  return counts;
}
